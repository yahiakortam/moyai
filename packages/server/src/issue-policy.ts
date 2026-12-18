import { createHash, randomUUID } from "node:crypto"
import { IssuePolicySchema, type IssuePolicy, type IssueReview } from "@moyai/shared"
import type { Store } from "./db/store.js"
import type { ReviewRow } from "./db/github-issues.js"
import type { IssueSnapshot } from "./github-issues.js"

function key(repositoryId: number) {
  return `github:issue-policy:${repositoryId}`
}

// Installing the app never starts monitoring. A repository is monitored only after an admin saves a policy.
function parsePolicy(setting: { value: Record<string, unknown> } | null | undefined): IssuePolicy {
  return setting ? IssuePolicySchema.parse(setting.value) : {
    enabled: false, autoApprove: false, labels: [], waitMinutes: 0, maxConcurrency: 1, revision: "default",
  }
}

export async function issuePolicy(store: Store, repositoryId: number): Promise<IssuePolicy> {
  return parsePolicy(await store.getSetting(key(repositoryId)))
}

/** Which of these repositories have monitoring turned on, in one query. */
export async function monitoredRepositoryIds(store: Store, repositoryIds: number[]): Promise<Set<number>> {
  const settings = await store.getSettings(repositoryIds.map(key))
  return new Set(repositoryIds.filter(id => parsePolicy(settings.get(key(id))).enabled))
}

export function savePolicy(store: Store, repositoryId: number, input: IssuePolicy) {
  return store.withDirectoryLock(async tx => {
    const current = await issuePolicy(tx, repositoryId)
    if (current.revision !== input.revision) return null
    const policy = { ...input, revision: randomUUID() }
    await tx.putSetting(key(repositoryId), policy)
    return policy
  })
}

const excludedLabels = new Set(["duplicate", "invalid", "wontfix", "security"])
export function labelExclusion(labels: string[], policy: IssuePolicy) {
  const names = labels.map(label => label.trim().toLowerCase())
  if (names.some(label => excludedLabels.has(label))) return "excluded_label"
  if (policy.labels.length && !names.some(label => policy.labels.includes(label))) return "label_mismatch"
  return null
}

export function ineligible(issue: IssueSnapshot, policy: IssuePolicy) {
  if (!policy.enabled) return "paused"
  if (issue.state === "closed") return "closed"
  if (issue.assigned) return "assigned"
  if (issue.openPullRequests.length) return "open_pull_request"
  return labelExclusion(issue.labels, policy)
}

// GitHub can deliver two edits within one timestamp. Compare the report too,
// without retaining its body in the database or returning it to the browser.
export function reportDigest(issue: Pick<IssueSnapshot, "title" | "body">) {
  return createHash("sha256").update(JSON.stringify([
    issue.title, issue.body,
  ])).digest("hex")
}

export function review(row: ReviewRow): IssueReview {
  const { assessment, decision } = row
  const status = decision?.status ?? (row.waiting ? "waiting" :
    assessment?.status === "candidate" ? "pending" : assessment?.status ?? "failed")
  return {
    number: row.ref.number, revision: row.revision, title: assessment?.title ?? "",
    status, reason: assessment?.reason ?? status, openPullRequests: assessment?.openPullRequests ?? [],
    updatedAt: assessment?.updatedAt ?? row.updated.toISOString(),
    decidedBy: decision?.by ?? null, decidedAt: decision?.at ?? null,
  }
}
