import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { IssueActionSchema, IssuePolicySchema } from "@moyai/shared"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { reviewPageSize, type IssueDecision } from "../db/github-issues.js"
import type { Store } from "../db/store.js"
import type { GitHubAccess } from "../github.js"
import { ineligible, issuePolicy, reportDigest, review, savePolicy } from "../issue-policy.js"

const Page = z.object({ offset: z.coerce.number().int().min(0).max(2_147_483_647).default(0) })
const IssueNumber = z.coerce.number().int().positive().max(2_147_483_647)
const missing = { error: "Monitored repository not found." }
const conflict = { error: "The issue or monitoring settings changed. Refresh before deciding." }

export function registerIssueRoutes(app: FastifyInstance, config: AppConfig, store: Store, github: GitHubAccess) {
  const repositories = config.githubIssueRepositories.map(entry => {
    const [name, id] = entry.split("@")
    return { name, id: Number(id) }
  })
  const find = (id: string) => repositories.find(repository => String(repository.id) === id)

  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can review GitHub issues." })
    })

    routes.get("/api/admin/github-issues", async () => ({ repositories }))

    routes.get<{ Params: { id: string } }>("/api/admin/github-issues/:id", async (request, reply) => {
      const repo = find(request.params.id)
      if (!repo) return reply.code(404).send(missing)
      const { offset } = Page.parse(request.query)
      const [policy, rows] = await Promise.all([
        issuePolicy(store, repo.id), store.githubIssues.reviews(repo.id, offset),
      ])
      return { policy, issues: rows.slice(0, reviewPageSize).map(review), hasMore: rows.length > reviewPageSize }
    })

    routes.put<{ Params: { id: string } }>("/api/admin/github-issues/:id", async (request, reply) => {
      const repo = find(request.params.id)
      if (!repo) return reply.code(404).send(missing)
      const policy = await savePolicy(store, repo.id, IssuePolicySchema.parse(request.body))
      if (!policy) return reply.code(409).send({ error: "Monitoring settings changed. Refresh before saving." })
      return { policy }
    })

    routes.post<{ Params: { id: string; number: string } }>("/api/admin/github-issues/:id/:number", async (request, reply) => {
      const repo = find(request.params.id)
      if (!repo) return reply.code(404).send(missing)
      const number = IssueNumber.parse(request.params.number)
      const { action, revision } = IssueActionSchema.parse(request.body)
      const [row] = await store.githubIssues.reviews(repo.id, 0, number)
      if (!row) return reply.code(404).send({ error: "Issue not found." })
      const { status } = review(row)
      const allowed = action === "cancel" ? status === "waiting" || status === "approved" : status === "pending"
      if (!allowed || row.revision !== revision) return reply.code(409).send(conflict)

      const decision: IssueDecision = {
        status: action === "approve" ? "approved" : action === "reject" ? "rejected" : "cancelled",
        by: getRequestUser(request, config)!.id, at: new Date().toISOString(),
      }
      if (action === "approve") {
        const policy = await issuePolicy(store, repo.id)
        if (!policy.enabled) return reply.code(409).send(conflict)
        // Keep the network call outside the lock. Both the policy and the
        // assessment must still match when the decision is committed.
        let issue
        try {
          // The stored name is from the last event. Read under the name the operator lists now.
          issue = await github.readMonitoredIssue({ ...row.ref, repository: repo.name })
        } catch {
          return reply.code(503).send({ error: "Could not verify the issue on GitHub. Try again." })
        }
        if (!issue || !row.assessment || ineligible(issue, policy) ||
            Date.parse(issue.updatedAt) < Math.max(row.updated.getTime(), Date.parse(row.assessment.updatedAt)) ||
            reportDigest(issue) !== row.assessment.digest) {
          return reply.code(409).send({ error: "GitHub could not confirm the assessed report is still eligible." })
        }
        const saved = await store.withDirectoryLock(async tx =>
          (await issuePolicy(tx, repo.id)).revision === policy.revision &&
          tx.githubIssues.decide(repo.id, number, revision, decision))
        if (!saved) return reply.code(409).send(conflict)
      } else if (!await store.githubIssues.decide(repo.id, number, revision, decision)) {
        return reply.code(409).send(conflict)
      }
      return { ok: true }
    })
  })
}
