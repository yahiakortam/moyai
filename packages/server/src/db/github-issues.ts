import { randomUUID } from "node:crypto"
import type pg from "pg"
import { sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import type { IssuePolicy } from "@moyai/shared"
import type { IssueAssessment, IssueRef } from "../github-issues.js"

export interface IssueJob extends IssueRef {
  claim: string
  attempts: number
  sourceUpdatedAt: string
  policyRevision: string | null
  /** Digest of the title and body in the webhook. Null for work queued before it was recorded. */
  reportDigest: string | null
}

export interface IssueDecision {
  status: "approved" | "rejected" | "cancelled"
  by: string
  at: string
}

export interface ReviewRow {
  ref: IssueRef
  updated: Date
  revision: string
  assessment: IssueAssessment | null
  decision: IssueDecision | null
  waiting: boolean
}

export interface GitHubIssueStore {
  enqueue(ref: IssueRef, deliveryKey: string, fingerprint: string, updatedAt: string, policy?: IssuePolicy, reportDigest?: string): Promise<boolean>
  claim(): Promise<IssueJob | undefined>
  finish(job: IssueJob, assessment: IssueAssessment, decision?: IssueDecision): Promise<boolean>
  retry(job: IssueJob): Promise<void>
  get(repositoryId: number, number: number): Promise<{ status: string; assessment: IssueAssessment | null } | undefined>
  reviews(repositoryId: number, offset: number, number?: number): Promise<ReviewRow[]>
  decide(repositoryId: number, number: number, revision: string, decision: IssueDecision): Promise<boolean>
}

export const reviewPageSize = 25
const leaseMs = 120_000

function retryDelay(attempts: number) {
  return attempts >= 5 ? null : 2 ** (attempts - 1) * 1000 + Math.floor(Math.random() * 1000)
}

// A policy change while queued can make a previously eligible label set
// ineligible. Allow the next event to restore eligibility even if it hashes
// to the original "eligible" value. Delivery IDs still suppress replays.
function invalidateFingerprint(job: IssueJob, assessment: IssueAssessment | null) {
  return assessment?.status === "skipped" && (assessment.reason === "paused" ||
    (assessment.reason === "label_mismatch" && job.policyRevision !== assessment.policyRevision))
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
  constructor(private pool: pg.Pool, private db: NodePgDatabase<Record<string, unknown>>) {}

  async enqueue(ref: IssueRef, deliveryKey: string, fingerprint: string, updatedAt: string, policy?: IssuePolicy, reportDigest?: string) {
    // A receipt and its work commit together. Advance the source watermark even on a
    // no-op. A changed snapshot resets attempts but preserves an in-flight lease,
    // so its owner can release the row without publishing a stale assessment.
    const { rows: [row] } = await this.pool.query<{ queued: boolean }>(`
      WITH receipt AS (
        INSERT INTO webhook_deliveries (delivery_id, provider) VALUES ($1, 'github')
        ON CONFLICT DO NOTHING RETURNING delivery_id
      )
      INSERT INTO github_issues AS i (repository_id, issue_number, ref, fingerprint, source_updated_at, queued_by,
        policy_revision, review_after, available_at, report_digest)
      SELECT $2, $3, $4, $5, $6, delivery_id, $7, now() + $8 * interval '1 minute', now() + $8 * interval '1 minute', $9::text FROM receipt
      ON CONFLICT (repository_id, issue_number) DO UPDATE SET
        ref = excluded.ref, fingerprint = excluded.fingerprint, source_updated_at = excluded.source_updated_at,
        queued_by = CASE WHEN i.fingerprint <> excluded.fingerprint THEN excluded.queued_by ELSE i.queued_by END,
        attempts = CASE WHEN i.fingerprint <> excluded.fingerprint THEN 0 ELSE i.attempts END,
        assessment = CASE WHEN i.fingerprint <> excluded.fingerprint THEN NULL ELSE i.assessment END,
        decision = CASE WHEN i.fingerprint <> excluded.fingerprint THEN NULL ELSE i.decision END,
        policy_revision = CASE WHEN i.fingerprint <> excluded.fingerprint THEN excluded.policy_revision ELSE i.policy_revision END,
        review_revision = CASE WHEN i.fingerprint <> excluded.fingerprint THEN excluded.review_revision ELSE i.review_revision END,
        review_after = CASE WHEN i.fingerprint <> excluded.fingerprint THEN excluded.review_after ELSE i.review_after END,
        report_digest = CASE WHEN i.fingerprint <> excluded.fingerprint THEN excluded.report_digest ELSE i.report_digest END,
        available_at = CASE WHEN i.fingerprint <> excluded.fingerprint AND i.claim IS NULL THEN excluded.available_at ELSE i.available_at END
      WHERE excluded.source_updated_at >= i.source_updated_at
      RETURNING queued_by = $1 AS queued`, [deliveryKey, ref.repositoryId, ref.number, reference(ref), fingerprint, updatedAt,
      policy?.revision ?? null, policy?.waitMinutes ?? 0, reportDigest ?? null])
    return row?.queued ?? false
  }

  async claim() {
    const claim = randomUUID()
    const { rows: [row] } = await this.pool.query<{
      ref: IssueRef; attempts: number; source_updated_at: Date; policy_revision: string | null; report_digest: string | null
    }>(`
      UPDATE github_issues SET claim = $1, attempts = attempts + 1, available_at = now() + $2 * interval '1 ms'
      WHERE (repository_id, issue_number) = (
        SELECT repository_id, issue_number FROM github_issues WHERE available_at <= now() AND (review_after IS NULL OR review_after <= now())
        ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED
      ) RETURNING ref, attempts, source_updated_at, policy_revision, report_digest`, [claim, leaseMs])
    if (row) {
      return {
        ...row.ref, attempts: row.attempts, claim, sourceUpdatedAt: row.source_updated_at.toISOString(),
        policyRevision: row.policy_revision, reportDigest: row.report_digest,
      }
    }
  }

  private async release(job: IssueJob, assessment: IssueAssessment | null, delay: number | null, decision?: IssueDecision) {
    // Use the caller's transaction when committing an automatic approval under the settings lock.
    const { rows: [row] } = await this.db.execute<{ saved: boolean }>(sql`
      UPDATE github_issues SET claim = NULL,
        fingerprint = CASE WHEN attempts > 0 AND ${invalidateFingerprint(job, assessment)} THEN '' ELSE fingerprint END,
        assessment = CASE WHEN attempts > 0 THEN ${assessment}::jsonb END,
        decision = CASE WHEN attempts > 0 THEN ${decision ?? null}::jsonb END,
        review_revision = CASE WHEN attempts > 0 AND ${delay === null} THEN gen_random_uuid() ELSE review_revision END,
        available_at = CASE WHEN attempts = 0 THEN review_after ELSE now() + ${delay} * interval '1 ms' END
      WHERE repository_id = ${job.repositoryId} AND issue_number = ${job.number} AND claim = ${job.claim}
      RETURNING assessment IS NOT NULL AS saved`)
    return row?.saved ?? false
  }

  finish(job: IssueJob, assessment: IssueAssessment, decision?: IssueDecision) {
    return this.release(job, assessment, null, decision)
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

  // The numeric repository ID is permanent. Rows keep the name from their last event, so
  // matching it here would hide records after a rename.
  async reviews(repositoryId: number, offset: number, number?: number) {
    const result = await this.pool.query<ReviewRow>(`
      SELECT ref, source_updated_at AS updated, review_revision AS revision, assessment, decision,
        available_at IS NOT NULL AS waiting FROM github_issues
      WHERE repository_id = $1 AND ($2::int IS NULL OR issue_number = $2)
      ORDER BY source_updated_at DESC, issue_number DESC LIMIT $3 OFFSET $4`,
    [repositoryId, number, reviewPageSize + 1, offset])
    return result.rows
  }

  async decide(repositoryId: number, number: number, revision: string, decision: IssueDecision) {
    const result = await this.db.execute(sql`
      UPDATE github_issues SET decision = ${decision}::jsonb, review_revision = gen_random_uuid(),
        available_at = NULL, claim = NULL
      WHERE repository_id = ${repositoryId} AND issue_number = ${number} AND review_revision = ${revision}`)
    return result.rowCount === 1
  }
}

interface MemoryIssue extends State {
  ref: IssueRef
  fingerprint: string
  updated: number
  available_at: number | null
  reviewAfter: number
  policyRevision: string | null
  reportDigest: string | null
  revision: string
  decision: IssueDecision | null
}

export class MemoryGitHubIssues implements GitHubIssueStore {
  private rows = new Map<string, MemoryIssue>()
  constructor(private deliveries: Set<string>) {}

  async enqueue(ref: IssueRef, deliveryKey: string, fingerprint: string, updatedAt: string, policy?: IssuePolicy, reportDigest?: string) {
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
    const reviewAfter = Date.now() + (policy?.waitMinutes ?? 0) * 60_000
    this.rows.set(key, {
      ref: reference(ref), fingerprint, updated, attempts: 0, assessment: null,
      claim: row?.claim ?? null, available_at: row?.claim ? row.available_at : reviewAfter,
      reviewAfter, policyRevision: policy?.revision ?? null, reportDigest: reportDigest ?? null, revision: randomUUID(), decision: null,
    })
    return true
  }

  async claim() {
    const now = Date.now()
    let next: MemoryIssue | undefined
    for (const row of this.rows.values()) {
      if (row.reviewAfter <= now && row.available_at !== null && row.available_at <= now && row.available_at < (next?.available_at ?? Infinity)) next = row
    }
    if (!next) return
    next.available_at = now + leaseMs
    next.claim = randomUUID()
    return {
      ...next.ref, attempts: ++next.attempts, claim: next.claim, sourceUpdatedAt: new Date(next.updated).toISOString(),
      policyRevision: next.policyRevision, reportDigest: next.reportDigest,
    }
  }

  private release(job: IssueJob, assessment: IssueAssessment | null, delay: number | null, decision?: IssueDecision) {
    const row = this.rows.get(`${job.repositoryId}:${job.number}`)
    if (row?.claim !== job.claim) return false
    row.claim = null
    if (row.attempts && invalidateFingerprint(job, assessment)) row.fingerprint = ""
    row.assessment = row.attempts ? assessment : null
    row.decision = row.attempts && decision ? decision : null
    if (row.attempts && delay === null) row.revision = randomUUID()
    row.available_at = !row.attempts ? row.reviewAfter : delay === null ? null : Date.now() + delay
    return !!row.assessment
  }

  async finish(job: IssueJob, assessment: IssueAssessment, decision?: IssueDecision) {
    return this.release(job, assessment, null, decision)
  }

  async retry(job: IssueJob) {
    this.release(job, null, retryDelay(job.attempts))
  }

  async get(repositoryId: number, number: number) {
    const row = this.rows.get(`${repositoryId}:${number}`)
    if (row) return summary(row)
  }

  async reviews(repositoryId: number, offset: number, number?: number) {
    return [...this.rows.values()]
      .filter(({ ref }) => ref.repositoryId === repositoryId && (!number || ref.number === number))
      .sort((a, b) => b.updated - a.updated || b.ref.number - a.ref.number)
      .slice(offset, offset + reviewPageSize + 1)
      .map(({ ref, updated, revision, assessment, decision, available_at }) =>
        ({ ref, updated: new Date(updated), revision, assessment, decision, waiting: available_at !== null }))
  }

  async decide(repositoryId: number, number: number, revision: string, decision: IssueDecision) {
    const row = this.rows.get(`${repositoryId}:${number}`)
    if (!row || row.revision !== revision) return false
    row.decision = decision
    row.revision = randomUUID()
    row.available_at = null
    row.claim = null
    return true
  }
}
