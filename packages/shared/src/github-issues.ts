import { z } from "zod"

export const IssuePolicySchema = z.object({
  enabled: z.boolean(),
  autoApprove: z.boolean(),
  labels: z.array(z.string().trim().min(1).max(50).toLowerCase()).max(30).transform(labels => [...new Set(labels)].sort()),
  waitMinutes: z.number().int().min(0).max(10080),
  maxConcurrency: z.number().int().min(1).max(10),
  revision: z.string().min(1).max(64),
}).strict()
export type IssuePolicy = z.infer<typeof IssuePolicySchema>

export const IssueActionSchema = z.object({
  action: z.enum(["approve", "reject", "cancel"]),
  revision: z.string().uuid(),
}).strict()

export interface IssueReview {
  number: number
  title: string
  status: "waiting" | "pending" | "needs_info" | "skipped" | "failed" | "approved" | "rejected" | "cancelled"
  reason: string
  openPullRequests: number[]
  updatedAt: string
  revision: string
  decidedBy: string | null
  decidedAt: string | null
}

export interface IssueRepository {
  id: number
  name: string
  /** An admin has turned monitoring on for this repository. */
  monitored: boolean
}

export interface IssueRepositories {
  /** False until the deployment has a webhook secret, because no events can arrive without one. */
  available: boolean
  repositories: IssueRepository[]
}

export interface IssuePage {
  policy: IssuePolicy
  issues: IssueReview[]
  hasMore: boolean
}
