import { createHash } from "node:crypto"
import { GitHubRepoName } from "@moyai/shared"
import { z } from "zod"
import type { GitHubIssueStore, IssueJob } from "./db/github-issues.js"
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

const actions = new Set(["opened", "reopened", "edited", "closed", "assigned", "unassigned", "labeled", "unlabeled", "deleted", "transferred"])
const excludedLabels = new Set(["duplicate", "invalid", "wontfix", "security"])
const excluded = (label: string) => excludedLabels.has(label.trim().toLowerCase())

export class GitHubIssues {
  private draining?: Promise<void>
  private timer?: NodeJS.Timeout

  constructor(
    private readonly repositories: readonly string[],
    private readonly store: GitHubIssueStore,
    private readonly github: Pick<GitHubAccess, "readMonitoredIssue">,
    private readonly classify: IssueClassifier,
  ) {}

  private monitors(ref: IssueRef) {
    return this.repositories.includes(`${ref.repository.toLowerCase()}@${ref.repositoryId}`)
  }

  async receive(body: Record<string, unknown>, deliveryKey: string) {
    if (typeof body.action !== "string" || !actions.has(body.action)) return { handled: false }
    const { repository, installation, issue } = issueEvent.parse(body)
    const ref = {
      repository: repository.full_name.toLowerCase(), repositoryId: repository.id,
      installationId: installation.id, issueId: issue.id, number: issue.number,
    }
    if (!this.monitors(ref)) return { handled: false }

    // Several actions can describe a single edit. Only eligibility and report
    // changes need another assessment. A removal must invalidate a prior result.
    const fingerprint = createHash("sha256").update(JSON.stringify([
      ref, issue.state, issue.title, issue.body ?? "",
      issue.assignees.length > 0, issue.labels.some(label => excluded(label.name)),
      body.action === "deleted" || body.action === "transferred",
    ])).digest("hex")
    const queued = await this.store.enqueue(ref, deliveryKey, fingerprint, issue.updated_at)
    if (queued) this.wake()
    return { handled: true, deduplicated: !queued }
  }

  private async assess(ref: IssueJob): Promise<IssueAssessment> {
    // Recheck after queueing: an administrator may have removed access in the meantime.
    const issue = this.monitors(ref) ? await this.github.readMonitoredIssue(ref) : null
    if (!issue) {
      return { status: "skipped", reason: "unavailable", title: "", openPullRequests: [], updatedAt: ref.sourceUpdatedAt }
    }
    const { title, body, updatedAt, openPullRequests } = issue
    if (Date.parse(updatedAt) < Date.parse(ref.sourceUpdatedAt)) throw new Error("GitHub issue data is behind its webhook")
    const result = { title, updatedAt, openPullRequests }
    if (issue.state === "closed") return { ...result, status: "skipped", reason: "closed" }
    if (issue.assigned) return { ...result, status: "skipped", reason: "assigned" }
    if (openPullRequests.length) return { ...result, status: "skipped", reason: "open_pull_request" }
    if (issue.labels.some(excluded)) {
      return { ...result, status: "skipped", reason: "excluded_label" }
    }
    // Only untrusted report text goes to the classifier, never credentials or tools.
    const { status, reason } = await this.classify({ title, body })
    return { ...result, status, reason }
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
      const job = await this.store.claim()
      if (!job) return
      try {
        await this.store.finish(job, await this.assess(job))
      } catch {
        await this.store.retry(job)
      }
    }
  }
}
