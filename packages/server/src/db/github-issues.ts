import { randomUUID } from "node:crypto"
import type pg from "pg"
import type { IssueAssessment, IssueRef } from "../github-issues.js"

export interface IssueJob extends IssueRef {
  claim: string
  attempts: number
  sourceUpdatedAt: string
}

export interface GitHubIssueStore {
  enqueue(ref: IssueRef, deliveryKey: string, fingerprint: string, updatedAt: string): Promise<boolean>
  claim(): Promise<IssueJob | undefined>
  finish(job: IssueJob, assessment: IssueAssessment): Promise<boolean>
  retry(job: IssueJob): Promise<void>
  get(repositoryId: number, number: number): Promise<{ status: string; assessment: IssueAssessment | null } | undefined>
}

const leaseMs = 120_000

function retryDelay(attempts: number) {
  return attempts >= 5 ? null : 2 ** (attempts - 1) * 1000 + Math.floor(Math.random() * 1000)
}

// Only persist identifiers from the webhook. The worker fetches the current issue with its own credentials.
function reference({ repository, repositoryId, installationId, number, issueId }: IssueRef): IssueRef {
  return { repository, repositoryId, installationId, number, issueId }
}

interface State {
  claim: string | null
  attempts: number
  assessment: IssueAssessment | null
  available_at: number | Date | null
}

function summary(row: State) {
  const status = row.assessment?.status ?? (row.available_at === null ? "failed" : row.claim && row.attempts ? "processing" : "pending")
  return { status, assessment: row.assessment }
}

export class PostgresGitHubIssues implements GitHubIssueStore {
  constructor(private pool: pg.Pool) {}

  async enqueue(ref: IssueRef, deliveryKey: string, fingerprint: string, updatedAt: string) {
    // A receipt and its work commit together. Advance the source watermark even on a
    // no-op. A changed snapshot resets attempts but preserves an in-flight lease,
    // so its owner can release the row without publishing a stale assessment.
    const { rows: [row] } = await this.pool.query<{ queued: boolean }>(`
      WITH receipt AS (
        INSERT INTO webhook_deliveries (delivery_id, provider) VALUES ($1, 'github')
        ON CONFLICT DO NOTHING RETURNING delivery_id
      )
      INSERT INTO github_issues AS i (repository_id, issue_number, ref, fingerprint, source_updated_at, queued_by)
      SELECT $2, $3, $4, $5, $6, delivery_id FROM receipt
      ON CONFLICT (repository_id, issue_number) DO UPDATE SET
        ref = excluded.ref, fingerprint = excluded.fingerprint, source_updated_at = excluded.source_updated_at,
        queued_by = CASE WHEN i.fingerprint <> excluded.fingerprint THEN excluded.queued_by ELSE i.queued_by END,
        attempts = CASE WHEN i.fingerprint <> excluded.fingerprint THEN 0 ELSE i.attempts END,
        assessment = CASE WHEN i.fingerprint <> excluded.fingerprint THEN NULL ELSE i.assessment END,
        available_at = CASE WHEN i.fingerprint <> excluded.fingerprint AND i.claim IS NULL THEN now() ELSE i.available_at END
      WHERE excluded.source_updated_at >= i.source_updated_at
      RETURNING queued_by = $1 AS queued`, [deliveryKey, ref.repositoryId, ref.number, reference(ref), fingerprint, updatedAt])
    return row?.queued ?? false
  }

  async claim() {
    const claim = randomUUID()
    const { rows: [row] } = await this.pool.query<{ ref: IssueRef; attempts: number; source_updated_at: Date }>(`
      UPDATE github_issues SET claim = $1, attempts = attempts + 1, available_at = now() + $2 * interval '1 ms'
      WHERE (repository_id, issue_number) = (
        SELECT repository_id, issue_number FROM github_issues WHERE available_at <= now()
        ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED
      ) RETURNING ref, attempts, source_updated_at`, [claim, leaseMs])
    if (row) return { ...row.ref, attempts: row.attempts, claim, sourceUpdatedAt: row.source_updated_at.toISOString() }
  }

  private async release(job: IssueJob, assessment: IssueAssessment | null, delay: number | null) {
    const { rows: [row] } = await this.pool.query<{ saved: boolean }>(`
      UPDATE github_issues SET claim = NULL,
        assessment = CASE WHEN attempts > 0 THEN $4::jsonb END,
        available_at = CASE WHEN attempts = 0 THEN now() ELSE now() + $5 * interval '1 ms' END
      WHERE repository_id = $1 AND issue_number = $2 AND claim = $3
      RETURNING assessment IS NOT NULL AS saved`, [job.repositoryId, job.number, job.claim, assessment, delay])
    return row?.saved ?? false
  }

  finish(job: IssueJob, assessment: IssueAssessment) {
    return this.release(job, assessment, null)
  }

  async retry(job: IssueJob) {
    await this.release(job, null, retryDelay(job.attempts))
  }

  async get(repositoryId: number, number: number) {
    const { rows: [row] } = await this.pool.query<State>(
      "SELECT claim, attempts, assessment, available_at FROM github_issues WHERE repository_id = $1 AND issue_number = $2",
      [repositoryId, number])
    if (row) return summary(row)
  }
}

interface MemoryIssue extends State {
  ref: IssueRef
  fingerprint: string
  updated: number
  available_at: number | null
}

export class MemoryGitHubIssues implements GitHubIssueStore {
  private rows = new Map<string, MemoryIssue>()
  constructor(private deliveries: Set<string>) {}

  async enqueue(ref: IssueRef, deliveryKey: string, fingerprint: string, updatedAt: string) {
    if (this.deliveries.has(deliveryKey)) return false
    this.deliveries.add(deliveryKey)
    const key = `${ref.repositoryId}:${ref.number}`
    const row = this.rows.get(key)
    const updated = Date.parse(updatedAt)
    if (row && row.updated > updated) return false
    if (row?.fingerprint === fingerprint) {
      row.updated = updated
      return false
    }
    this.rows.set(key, {
      ref: reference(ref), fingerprint, updated, attempts: 0, assessment: null,
      claim: row?.claim ?? null, available_at: row?.claim ? row.available_at : Date.now(),
    })
    return true
  }

  async claim() {
    const now = Date.now()
    let next: MemoryIssue | undefined
    for (const row of this.rows.values()) {
      if (row.available_at !== null && row.available_at <= now && row.available_at < (next?.available_at ?? Infinity)) next = row
    }
    if (!next) return
    next.available_at = now + leaseMs
    next.claim = randomUUID()
    return { ...next.ref, attempts: ++next.attempts, claim: next.claim, sourceUpdatedAt: new Date(next.updated).toISOString() }
  }

  private release(job: IssueJob, assessment: IssueAssessment | null, delay: number | null) {
    const row = this.rows.get(`${job.repositoryId}:${job.number}`)
    if (row?.claim !== job.claim) return false
    row.claim = null
    row.assessment = row.attempts ? assessment : null
    row.available_at = !row.attempts ? Date.now() : delay === null ? null : Date.now() + delay
    return !!row.assessment
  }

  async finish(job: IssueJob, assessment: IssueAssessment) {
    return this.release(job, assessment, null)
  }

  async retry(job: IssueJob) {
    this.release(job, null, retryDelay(job.attempts))
  }

  async get(repositoryId: number, number: number) {
    const row = this.rows.get(`${repositoryId}:${number}`)
    if (row) return summary(row)
  }
}
