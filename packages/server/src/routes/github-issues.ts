import type { FastifyInstance, FastifyReply } from "fastify"
import { z } from "zod"
import { IssueActionSchema, IssuePolicySchema, type IssueRepositories } from "@moyai/shared"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { reviewPageSize, type IssueDecision } from "../db/github-issues.js"
import type { Store } from "../db/store.js"
import { monitoringAvailable } from "../github-issues.js"
import type { GitHubAccess } from "../github.js"
import { ineligible, issuePolicy, monitoredRepositoryIds, reportDigest, review, savePolicy } from "../issue-policy.js"

const Page = z.object({ offset: z.coerce.number().int().min(0).max(2_147_483_647).default(0) })
const IssueNumber = z.coerce.number().int().positive().max(2_147_483_647)
const missing = { error: "Repository not found. Check that the GitHub App can read its issues and pull requests." }
const unavailable = { error: "Could not load repositories from GitHub. Try again." }
const needsSecret = { error: "Set a GitHub webhook secret before turning monitoring on." }
const conflict = { error: "The issue or monitoring settings changed. Refresh before deciding." }

export function registerIssueRoutes(app: FastifyInstance, config: AppConfig, store: Store, github: GitHubAccess) {
  // Admins act only on repositories the connected app can reach today. Saving settings needs a
  // live answer. Other requests accept a recent one, which also supplies the current name.
  async function find(reply: FastifyReply, id: string, fresh = false) {
    let repositories
    try { repositories = await github.monitorableRepositories({ fresh }) }
    catch { return void reply.code(503).send(unavailable) }
    const repo = repositories.find(item => String(item.id) === id)
    if (!repo) void reply.code(404).send(missing)
    return repo
  }

  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can review GitHub issues." })
    })

    routes.get("/api/admin/github-issues", async (_request, reply): Promise<IssueRepositories | FastifyReply> => {
      if (!monitoringAvailable(config)) return { available: false, repositories: [] }
      let catalog
      try { catalog = await github.monitorableRepositories({ fresh: true }) }
      catch { return reply.code(503).send(unavailable) }
      const monitored = await monitoredRepositoryIds(store, catalog.map(repo => repo.id))
      return { available: true, repositories: catalog.map(({ id, name }) => ({ id, name, monitored: monitored.has(id) })) }
    })

    routes.get<{ Params: { id: string } }>("/api/admin/github-issues/:id", async (request, reply) => {
      const repo = await find(reply, request.params.id)
      if (!repo) return reply
      const { offset } = Page.parse(request.query)
      const [policy, rows] = await Promise.all([
        issuePolicy(store, repo.id), store.githubIssues.reviews(repo.id, offset),
      ])
      return { policy, issues: rows.slice(0, reviewPageSize).map(review), hasMore: rows.length > reviewPageSize }
    })

    routes.put<{ Params: { id: string } }>("/api/admin/github-issues/:id", async (request, reply) => {
      const repo = await find(reply, request.params.id, true)
      if (!repo) return reply
      const input = IssuePolicySchema.parse(request.body)
      if (input.enabled && !monitoringAvailable(config)) return reply.code(400).send(needsSecret)
      const policy = await savePolicy(store, repo.id, input)
      if (!policy) return reply.code(409).send({ error: "Monitoring settings changed. Refresh before saving." })
      return { policy }
    })

    routes.post<{ Params: { id: string; number: string } }>("/api/admin/github-issues/:id/:number", async (request, reply) => {
      const repo = await find(reply, request.params.id)
      if (!repo) return reply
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
          // The row keeps the name and installation from its last event. Read under what the app reaches today.
          issue = await github.readMonitoredIssue({ ...row.ref, repository: repo.name, installationId: repo.installationId })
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
