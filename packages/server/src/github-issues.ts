import { createHash } from "node:crypto"
import { GitHubRepoName } from "@moyai/shared"
import { z } from "zod"
import type { AppConfig } from "./config.js"
import type { IssueJob } from "./db/github-issues.js"
import type { Store } from "./db/store.js"
import { ineligible, issuePolicy, labelExclusion, reportDigest } from "./issue-policy.js"
import type { GitHubAccess } from "./github.js"
import type { IssueClassifier } from "./issue-classifier.js"

export interface IssueRef {
  repository: string
  repositoryId: number
  installationId: number
  number: number
  issueId: number
}

export interface IssueSnapshot {
  title: string
  body: string
  state: "open" | "closed"
  assigned: boolean
  labels: string[]
  openPullRequests: number[]
  updatedAt: string
}

export interface IssueAssessment {
  digest?: string
  policyRevision?: string
  status: "candidate" | "needs_info" | "skipped"
  reason: string
  openPullRequests: number[]
  title: string
  updatedAt: string
}

const id = z.number().int().positive().safe()
const issueEvent = z.object({
  repository: z.object({ id, full_name: GitHubRepoName }),
  installation: z.object({ id }),
  issue: z.object({
    id, number: id.max(2_147_483_647), title: z.string(), body: z.string().nullable(),
    state: z.enum(["open", "closed"]), updated_at: z.string().datetime(),
    pull_request: z.undefined(),
    assignees: z.array(z.object({ id })),
    labels: z.array(z.object({ name: z.string() })),
  }),
})

/** Events only arrive signed, so monitoring needs the webhook secret before an admin can turn it on. */
export function monitoringAvailable(config: Pick<AppConfig, "githubWebhookSecret">) {
  return Boolean(config.githubWebhookSecret)
}

const actions = new Set(["opened", "reopened", "edited", "closed", "assigned", "unassigned", "labeled", "unlabeled", "deleted", "transferred"])

export class GitHubIssues {
  private draining?: Promise<void>
  private timer?: NodeJS.Timeout

  constructor(
    private readonly store: Store,
    private readonly github: Pick<GitHubAccess, "readMonitoredIssue" | "monitorableRepositories">,
    private readonly classify: IssueClassifier,
  ) {}

  async receive(body: Record<string, unknown>, deliveryKey: string) {
    if (typeof body.action !== "string" || !actions.has(body.action)) return { handled: false }
    const { repository, installation, issue } = issueEvent.parse(body)
    const ref = {
      repository: repository.full_name.toLowerCase(), repositoryId: repository.id,
      installationId: installation.id, issueId: issue.id, number: issue.number,
    }
    // An admin turning monitoring on for the repository is the only gate here. The worker checks
    // GitHub again before anything is read, so a stale policy cannot expose a repository.
    const policy = await issuePolicy(this.store, ref.repositoryId)
    if (!policy.enabled) return { handled: false }

    // Several actions can describe a single edit. Only eligibility and report
    // changes need another assessment. A removal must invalidate a prior result.
    const exclusion = labelExclusion(issue.labels.map(label => label.name), policy)
    const fingerprint = createHash("sha256").update(JSON.stringify([
      ref, issue.state, issue.title, issue.body ?? "",
      issue.assignees.length > 0, exclusion === "label_mismatch" ? exclusion : !!exclusion,
      body.action === "deleted" || body.action === "transferred",
    ])).digest("hex")
    // GitHub timestamps have one-second precision. Remember which text this event described.
    const digest = reportDigest({ title: issue.title, body: issue.body ?? "" })
    const queued = await this.store.githubIssues.enqueue(ref, deliveryKey, fingerprint, issue.updated_at, policy, digest)
    if (queued) this.wake()
    return { handled: true, deduplicated: !queued }
  }

  private async assess(ref: IssueJob): Promise<IssueAssessment> {
    // Recheck after queueing: an administrator may have removed access in the meantime.
    const policy = await issuePolicy(this.store, ref.repositoryId)
    if (!policy.enabled) {
      return { status: "skipped", reason: "paused", title: "", openPullRequests: [], updatedAt: ref.sourceUpdatedAt, policyRevision: policy.revision }
    }
    // The numeric ID is the identity. Queued work can carry a name or installation from an
    // older event, so read it under what the app can reach today. GitHub errors retry.
    const repository = (await this.github.monitorableRepositories()).find(item => item.id === ref.repositoryId)
    const issue = repository
      ? await this.github.readMonitoredIssue({ ...ref, repository: repository.name, installationId: repository.installationId })
      : null
    if (!issue) {
      return { status: "skipped", reason: "unavailable", title: "", openPullRequests: [], updatedAt: ref.sourceUpdatedAt }
    }
    const { title, body, updatedAt, openPullRequests } = issue
    const webhookTime = Date.parse(ref.sourceUpdatedAt)
    if (Date.parse(updatedAt) < webhookTime) throw new Error("GitHub issue data is behind its webhook")
    // At the same second the live text may still be the version before this edit. Wait for it to
    // catch up rather than approving older text under a fingerprint that describes newer text.
    if (Date.parse(updatedAt) === webhookTime && ref.reportDigest && ref.reportDigest !== reportDigest(issue)) {
      throw new Error("GitHub issue text is behind its webhook")
    }
    const result = { title, updatedAt, openPullRequests }
    const skip = ineligible(issue, policy)
    if (skip) return { ...result, status: "skipped", reason: skip, policyRevision: policy.revision }
    // Only untrusted report text goes to the classifier, never credentials or tools.
    const { status, reason } = await this.classify({ title, body })
    return { ...result, status, reason, digest: status === "candidate" ? reportDigest(issue) : undefined }
  }

  // The database queue survives crashes. Polling also covers retries and work
  // accepted by another replica. Only one lookup runs at a time per process.
  start() {
    this.timer = setInterval(() => this.wake(), 5000)
    this.timer.unref()
    this.wake()
  }

  async stop() {
    clearInterval(this.timer)
    this.timer = undefined
    await this.draining
  }

  private wake() {
    if (!this.timer || this.draining) return
    this.draining = this.drain().catch(() => {
      console.warn("Moyai will retry pending GitHub issue assessments")
    }).finally(() => { this.draining = undefined })
  }

  private async drain() {
    while (this.timer) {
      const job = await this.store.githubIssues.claim()
      if (!job) return
      try {
        const assessment = await this.assess(job)
        if (assessment.status !== "candidate" || !job.policyRevision || job.policyRevision === "default") {
          await this.store.githubIssues.finish(job, assessment)
          continue
        }
        // Changing settings while a report waits must never retroactively approve it.
        await this.store.withDirectoryLock(async tx => {
          const policy = await issuePolicy(tx, job.repositoryId)
          const automatic = policy.enabled && policy.autoApprove && policy.revision === job.policyRevision
          return tx.githubIssues.finish(job, assessment, automatic
            ? { status: "approved", by: "automatic", at: new Date().toISOString() }
            : undefined)
        })
      } catch {
        await this.store.githubIssues.retry(job)
      }
    }
  }
}
