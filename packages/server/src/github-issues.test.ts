import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { IssuePage, IssuePolicy } from "@moyai/shared"
import { signSessionToken } from "./auth/auth.js"
import { loadConfig } from "./config.js"
import { GitHubAccess, type MonitorableRepository } from "./github.js"
import type { IssueRef, IssueSnapshot } from "./github-issues.js"
import { createServer } from "./index.js"
import type { IssueClassifier } from "./issue-classifier.js"

const secret = "test-github-issue-secret"
const timestamp = "2026-12-17T10:00:00Z"
// Live data is a second newer than the delivery unless a test says otherwise. At the same
// second GitHub's text must match the delivery, which separate tests cover.
const liveTimestamp = "2026-12-17T10:00:01Z"
const admin = "/api/admin/github-issues"
const repository = `${admin}/91`
const event = {
  action: "opened",
  repository: { id: 91, full_name: "Example/Project" },
  installation: { id: 17 },
  issue: {
    id: 5900000001, number: 3, title: "Export broken", body: "Original report",
    state: "open", updated_at: timestamp, assignees: [], labels: [{ name: "bug" }, { name: "csv" }],
  },
}

interface FixtureOptions {
  env?: NodeJS.ProcessEnv
  /** Turn monitoring on for the repository through the admin API, as an admin would. */
  monitor?: boolean
}

async function fixture(t: TestContext, { env = {}, monitor = true }: FixtureOptions = {}) {
  const config = loadConfig({
    MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local",
    GITHUB_WEBHOOK_SECRET: secret, ...env,
  })
  const github = new GitHubAccess(config)
  // What the connected app can reach today. Tests change it to simulate renames and revoked access.
  const catalog: MonitorableRepository[] = [{ id: 91, name: "example/project", installationId: 17 }]
  const repositories = t.mock.method(github, "monitorableRepositories", async (_options?: { fresh?: boolean }) => catalog)
  const current: IssueSnapshot = {
    state: "open", title: "CSV failure", body: "Latest private report", updatedAt: liveTimestamp,
    assigned: false, labels: ["bug"], openPullRequests: [],
  }
  const lookup = t.mock.method(github, "readMonitoredIssue", async (_ref: IssueRef) => current)
  const classify = t.mock.fn<IssueClassifier>(async () => ({
    status: "candidate", reason: "test_assessment",
  }))
  const server = await createServer({ config, github, issueClassifier: classify })
  t.after(() => server.close())
  const inbox = server.store.githubIssues
  async function deliver(id: string, data: unknown = event, key = secret) {
    const payload = JSON.stringify(data)
    return server.app.inject({
      method: "POST", url: "/hooks/github", payload,
      headers: {
        "content-type": "application/json", "x-github-event": "issues",
        ...(id && { "x-github-delivery": id }),
        "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(payload).digest("hex"),
      },
    })
  }
  async function result(number = 3) {
    for (let i = 0; i < 200; i++) {
      const row = await inbox.get(91, number)
      if (row?.assessment) return row.assessment
      await delay(10)
    }
    assert.fail(`No assessment saved for #${number}`)
  }
  const { app } = server
  async function page(): Promise<IssuePage> {
    const response = await app.inject(`${repository}?offset=0`)
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  async function configure(changes: Partial<IssuePolicy>): Promise<IssuePolicy> {
    const payload = { ...(await page()).policy, ...changes }
    const response = await app.inject({ method: "PUT", url: repository, payload })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().policy
  }
  function decide(action: string, revision: string) {
    return app.inject({ method: "POST", url: `${repository}/3`, payload: { action, revision } })
  }
  if (monitor) await configure({ enabled: true })
  return { app, deliver, result, page, configure, decide, inbox, current, lookup, classify, catalog, repositories, store: server.store }
}

describe("GitHub issue intake", () => {
  it("starts off for every repository until an admin turns it on", async t => {
    const { deliver, lookup, inbox, page, configure } = await fixture(t, { monitor: false })
    assert.equal((await page()).policy.enabled, false)
    assert.equal((await deliver("disabled")).json().handled, false)
    assert.equal(lookup.mock.callCount(), 0)
    assert.equal(await inbox.get(91, 3), undefined)
    await configure({ enabled: true })
    assert.equal((await deliver("enabled")).json().handled, true)
  })

  it("cannot be turned on without a webhook secret, and never accepts unsigned events", async t => {
    const { app, deliver, inbox, lookup, repositories, page } = await fixture(t, { env: { GITHUB_WEBHOOK_SECRET: undefined }, monitor: false })
    assert.deepEqual((await app.inject(admin)).json(), { available: false, repositories: [] })
    assert.equal(repositories.mock.callCount(), 0)
    const { policy } = await page()
    const enable = await app.inject({ method: "PUT", url: repository, payload: { ...policy, enabled: true } })
    assert.equal(enable.statusCode, 400)
    assert.match(enable.json().error, /webhook secret/)
    assert.equal((await page()).policy.enabled, false)
    assert.equal((await deliver("unsigned")).json().handled, false)
    assert.equal(await inbox.get(91, 3), undefined)
    assert.equal(lookup.mock.callCount(), 0)
  })

  it("rejects malformed or forged deliveries and ignores unmonitored repositories before any lookup", async t => {
    const { deliver, store, lookup, repositories } = await fixture(t)
    const setup = repositories.mock.callCount()
    assert.equal((await deliver("invalid", event, "forged")).statusCode, 401)
    assert.equal((await deliver("")).statusCode, 400)
    assert.equal((await deliver("invalid", { ...event, installation: undefined })).statusCode, 400)
    assert.equal((await deliver("invalid", { ...event, issue: { ...event.issue, pull_request: {} } })).statusCode, 400)
    // Another repository, even one the app can read, is ignored until an admin turns it on.
    assert.equal((await deliver("invalid", { ...event, repository: { id: 92, full_name: "Example/project" } })).json().handled, false)
    assert.equal(await store.hasWebhookDelivery("github:invalid"), false)
    assert.equal(lookup.mock.callCount(), 0)
    // Intake only reads the stored policy. GitHub is not asked which repositories exist.
    assert.equal(repositories.mock.callCount(), setup)
  })

  it("follows a repository by ID through a rename and reinstall, reading it under the name GitHub reports now", async t => {
    const { deliver, result, lookup, catalog } = await fixture(t)
    const calls = lookup.mock.callCount()
    // The event still carries the old name and installation. The app now reaches it under others.
    Object.assign(catalog[0], { name: "example/renamed", installationId: 18 })
    assert.equal((await deliver("renamed")).json().handled, true)
    assert.equal((await result()).status, "candidate")
    assert.equal(lookup.mock.callCount(), calls + 1)
    const { repository, installationId } = lookup.mock.calls.at(-1)!.arguments[0]
    assert.deepEqual({ repository, installationId }, { repository: "example/renamed", installationId: 18 })
  })

  it("coalesces deliveries across actions and classifies only live text without starting a task", async t => {
    const { deliver, result, lookup, classify, store } = await fixture(t)
    const labeled = { ...event, action: "labeled", issue: { ...event.issue, labels: [{ name: "triage" }] } }
    const responses = await Promise.all([deliver("first"), deliver("first"), deliver("second", labeled)])
    assert.deepEqual(responses.map(r => r.json().deduplicated).sort(), [false, true, true])
    const { digest, ...assessment } = await result()
    assert.match(digest ?? "", /^[a-f0-9]{64}$/)
    assert.deepEqual(assessment, {
      title: "CSV failure", updatedAt: liveTimestamp, status: "candidate", reason: "test_assessment", openPullRequests: [],
    })
    assert.equal(lookup.mock.callCount(), 1)
    assert.equal(classify.mock.callCount(), 1)
    assert.deepEqual(classify.mock.calls[0].arguments, [{ title: "CSV failure", body: "Latest private report" }])
    assert.deepEqual(await store.listSessions(), [])
  })

  it("allows redelivery if enqueue fails, and never acknowledges dropped work", async t => {
    const { deliver, inbox, store, result } = await fixture(t)
    t.mock.method(inbox, "enqueue", async () => { throw new Error("Store offline") }, { times: 1 })
    assert.equal((await deliver("retry")).statusCode, 503)
    assert.equal(await store.hasWebhookDelivery("github:retry"), false)
    assert.equal((await deliver("retry")).json().deduplicated, false)
    assert.equal((await result()).status, "candidate")
  })

  it("defers assessment if GitHub is still serving a revision older than the webhook", async t => {
    const { deliver, inbox, classify } = await fixture(t)
    const retry = t.mock.method(inbox, "retry")
    await deliver("stale", { ...event, issue: { ...event.issue, updated_at: "2026-12-17T10:05:00Z" } })
    for (let i = 0; i < 100 && !retry.mock.callCount(); i++) await delay(10)
    assert.equal(retry.mock.callCount(), 1)
    assert.equal((await inbox.get(91, 3))?.status, "pending")
    assert.equal(classify.mock.callCount(), 0)
  })

  it("defers assessment when GitHub serves different text at the delivery's own timestamp", async t => {
    // Two edits can share a second. Until the live text matches what the webhook described,
    // a result for it could be approved under a fingerprint that describes newer text.
    const { deliver, inbox, classify, current, store } = await fixture(t)
    current.updatedAt = timestamp
    const retry = t.mock.method(inbox, "retry")
    await deliver("same-second")
    for (let i = 0; i < 100 && !retry.mock.callCount(); i++) await delay(10)
    assert.equal(retry.mock.callCount(), 1)
    assert.equal((await inbox.get(91, 3))?.status, "pending")
    assert.equal(classify.mock.callCount(), 0)
    assert.deepEqual(await store.listSessions(), [])
  })

  it("assesses live text at the delivery's own timestamp once it matches the delivery", async t => {
    const { deliver, result, classify, current } = await fixture(t)
    Object.assign(current, { updatedAt: timestamp, title: event.issue.title, body: event.issue.body })
    await deliver("matching")
    assert.equal((await result()).status, "candidate")
    assert.deepEqual(classify.mock.calls[0].arguments, [{ title: "Export broken", body: "Original report" }])
  })

  it("rechecks the text of a redelivered edit within the same second", async t => {
    const { deliver, inbox, classify, current } = await fixture(t)
    Object.assign(current, { updatedAt: timestamp, title: "Export broken", body: "First report" })
    await deliver("first-edit", { ...event, issue: { ...event.issue, body: "First report" } })
    for (let i = 0; i < 100 && !(await inbox.get(91, 3))?.assessment; i++) await delay(10)
    assert.equal(classify.mock.callCount(), 1)
    // A second edit in the same second changes the report. GitHub still serves the first.
    const retry = t.mock.method(inbox, "retry")
    await deliver("second-edit", { ...event, issue: { ...event.issue, body: "Second report" } })
    for (let i = 0; i < 100 && !retry.mock.callCount(); i++) await delay(10)
    assert.equal(retry.mock.callCount(), 1)
    assert.equal(classify.mock.callCount(), 1)
    assert.equal((await inbox.get(91, 3))?.assessment, null)
  })

  it("re-evaluates changed reports and skips existing work, closed issues and excluded labels before classification", async t => {
    const { deliver, result, current, classify } = await fixture(t)
    for (const [reason, changes] of [
      ["assigned", { assigned: true }],
      ["open_pull_request", { assigned: false, openPullRequests: [4, 19] }],
      ["closed", { state: "closed", openPullRequests: [] }],
      ["excluded_label", { state: "open", labels: ["Duplicate"] }],
    ] as const) {
      Object.assign(current, changes)
      await deliver(reason, { ...event, action: "edited", issue: { ...event.issue, title: reason } })
      const saved = await result()
      assert.equal(saved.status, "skipped")
      assert.equal(saved.reason, reason)
      assert.deepEqual(saved.openPullRequests, current.openPullRequests)
    }
    assert.equal(classify.mock.callCount(), 0)
  })

  it("does not expose issue data or call the classifier if access was revoked", async t => {
    const { deliver, result, lookup, classify } = await fixture(t)
    lookup.mock.mockImplementation(async () => null)
    await deliver("revoked")
    const saved = await result()
    assert.equal(saved.reason, "unavailable")
    assert.equal(saved.title, "")
    assert.equal(classify.mock.callCount(), 0)
  })

  it("skips work for a repository the app can no longer reach, without reading it", async t => {
    // Removed from the installation, transferred away, or app permissions reduced after monitoring began.
    const { deliver, result, lookup, classify, catalog } = await fixture(t)
    catalog.length = 0
    await deliver("removed")
    const saved = await result()
    assert.equal(saved.reason, "unavailable")
    assert.equal(saved.title, "")
    assert.equal(lookup.mock.callCount(), 0)
    assert.equal(classify.mock.callCount(), 0)
  })

  it("retries instead of skipping when GitHub cannot say which repositories are reachable", async t => {
    const { deliver, inbox, classify, lookup, repositories } = await fixture(t)
    repositories.mock.mockImplementation(async () => { throw new Error("GitHub is down") })
    const retry = t.mock.method(inbox, "retry")
    await deliver("outage")
    for (let i = 0; i < 100 && !retry.mock.callCount(); i++) await delay(10)
    assert.equal(retry.mock.callCount(), 1)
    assert.equal((await inbox.get(91, 3))?.assessment, null)
    assert.equal(lookup.mock.callCount(), 0)
    assert.equal(classify.mock.callCount(), 0)
  })
})

describe("GitHub issue review", () => {
  it("requires an authenticated administrator for every review endpoint", async t => {
    const { app } = await fixture(t, { env: { MOYAI_AUTH_MODE: "local", MOYAI_SESSION_SECRET: secret }, monitor: false })
    const token = signSessionToken({ id: "user-member", email: "member@example.com", name: "Member", role: "member", teamId: null }, secret)
    for (const [method, url] of [["GET", admin], ["GET", repository], ["PUT", repository], ["POST", `${repository}/3`]] as const) {
      assert.equal((await app.inject({ method, url })).statusCode, 401)
      assert.equal((await app.inject({ method, url, headers: { authorization: `Bearer ${token}` } })).statusCode, 403)
    }
  })

  it("lists the repositories the app can read and which of them are monitored", async t => {
    const { app, catalog, configure } = await fixture(t)
    catalog.push({ id: 92, name: "example/other", installationId: 17 })
    assert.deepEqual((await app.inject(admin)).json(), { available: true, repositories: [
      { id: 91, name: "example/project", monitored: true }, { id: 92, name: "example/other", monitored: false },
    ] })
    await configure({ enabled: false })
    assert.deepEqual((await app.inject(admin)).json().repositories.map((repo: { monitored: boolean }) => repo.monitored), [false, false])
    const payload = { ...(await app.inject(`${admin}/92`)).json().policy, enabled: true }
    assert.equal((await app.inject({ method: "PUT", url: `${admin}/92`, payload })).statusCode, 200)
    assert.deepEqual((await app.inject(admin)).json().repositories.map((repo: { monitored: boolean }) => repo.monitored), [false, true])
  })

  it("only acts on repositories the app can read, and checks GitHub live before saving settings", async t => {
    const { app, page, deliver, result, lookup, repositories, catalog } = await fixture(t)
    await deliver("listed")
    await result()
    const { policy, issues } = await page()
    const other = `${admin}/92`
    assert.equal((await app.inject(other)).statusCode, 404)
    assert.equal((await app.inject({ method: "PUT", url: other, payload: policy })).statusCode, 404)
    const payload = { action: "approve", revision: issues[0].revision }
    assert.equal((await app.inject({ method: "POST", url: `${other}/3`, payload })).statusCode, 404)
    assert.equal(lookup.mock.callCount(), 1)
    assert.equal((await page()).issues[0].status, "pending")

    // Listing and saving settings ask GitHub for a fresh answer. Reading the queue accepts a recent one.
    const fresh = (action: () => Promise<unknown>) => {
      const before = repositories.mock.callCount()
      return action().then(() => repositories.mock.calls.slice(before).map(call => call.arguments[0]?.fresh ?? false))
    }
    assert.deepEqual(await fresh(() => app.inject(admin)), [true])
    assert.deepEqual(await fresh(() => app.inject({ method: "PUT", url: repository, payload: policy })), [true])
    assert.deepEqual(await fresh(() => page()), [false])

    // Once the app loses the repository, nothing about it can be read, changed or approved.
    catalog.length = 0
    assert.equal((await app.inject(repository)).statusCode, 404)
    assert.equal((await app.inject({ method: "PUT", url: repository, payload: policy })).statusCode, 404)
    assert.equal((await app.inject({ method: "POST", url: `${repository}/3`, payload })).statusCode, 404)
    assert.deepEqual((await app.inject(admin)).json(), { available: true, repositories: [] })
  })

  it("reports GitHub failures without exposing details, and recovers once GitHub does", async t => {
    const { app, repositories, catalog } = await fixture(t)
    repositories.mock.mockImplementation(async () => { throw new Error("secret-detail") })
    for (const url of [admin, repository]) {
      const response = await app.inject(url)
      assert.equal(response.statusCode, 503)
      assert.doesNotMatch(response.body, /secret-detail/)
    }
    repositories.mock.mockImplementation(async () => catalog)
    assert.equal((await app.inject(admin)).statusCode, 200)
  })

  it("keeps review records visible and approvable after a rename or reinstall", async t => {
    const { page, deliver, result, decide, lookup, catalog } = await fixture(t)
    await deliver("before-rename")
    await result()
    Object.assign(catalog[0], { name: "example/renamed", installationId: 18 })
    const { issues: [pending] } = await page()
    assert.equal(pending.status, "pending")
    // The row keeps the name and installation from its last event. The live read must not use them.
    assert.equal((await decide("approve", pending.revision)).statusCode, 200)
    const { repository, installationId } = lookup.mock.calls.at(-1)!.arguments[0]
    assert.deepEqual({ repository, installationId }, { repository: "example/renamed", installationId: 18 })
    assert.equal((await page()).issues[0].status, "approved")
  })

  it("validates policy changes, rejects stale writes and pauses new intake", async t => {
    const { app, configure, page, deliver, lookup } = await fixture(t)
    const { policy } = await page()
    const update = (patch: Partial<IssuePolicy>) =>
      app.inject({ method: "PUT", url: repository, payload: { ...policy, ...patch } })
    assert.equal((await update({ waitMinutes: -1 })).statusCode, 400)
    assert.equal((await update({ maxConcurrency: 0 })).statusCode, 400)
    const saved = await configure({ enabled: false, labels: [" Bug ", "BUG", "docs"], maxConcurrency: 3 })
    assert.deepEqual(saved.labels, ["bug", "docs"])
    assert.equal((await update({ autoApprove: true })).statusCode, 409)
    await deliver("paused")
    assert.deepEqual(await page(), { policy: saved, issues: [], hasMore: false })
    assert.equal(lookup.mock.callCount(), 0)
  })

  it("allows unrelated label changes during manual review, records the decision and never starts a session", async t => {
    const { page, deliver, result, current, decide, lookup, store } = await fixture(t)
    await deliver("manual")
    await result()
    const { issues: [pending] } = await page()
    assert.equal(pending.status, "pending")
    assert.equal(pending.title, "CSV failure")
    assert.equal("body" in pending, false)
    assert.equal("digest" in pending, false)
    current.labels.push("priority:p2")
    current.updatedAt = "2026-12-17T10:01:00Z"
    assert.equal((await decide("approve", pending.revision)).statusCode, 200)
    assert.equal(lookup.mock.callCount(), 2)
    const { issues: [approved] } = await page()
    assert.equal(approved.status, "approved")
    assert.ok(approved.decidedAt && approved.decidedBy)
    assert.equal((await decide("reject", pending.revision)).statusCode, 409)
    assert.equal((await decide("cancel", approved.revision)).statusCode, 200)
    assert.equal((await page()).issues[0].status, "cancelled")
    assert.deepEqual(await store.listSessions(), [])
  })

  it("blocks approval when the live issue changed or another contributor claimed it", async t => {
    // GitHub timestamps only have second precision. The report can change without a new timestamp.
    for (const change of [
      { assigned: true }, { body: "New requirements" }, { openPullRequests: [72] },
      { updatedAt: "2026-12-17T09:59:59Z" },
    ]) {
      const { current, page, deliver, result, decide } = await fixture(t)
      await deliver("before")
      await result()
      const { issues: [pending] } = await page()
      Object.assign(current, change)
      assert.equal((await decide("approve", pending.revision)).statusCode, 409)
      assert.notEqual((await page()).issues[0].status, "approved")
    }
  })

  it("keeps manual decisions when auto-approval is turned on and applies it only to new candidates", async t => {
    const { configure, page, deliver, result, decide, store } = await fixture(t)
    await deliver("manual")
    await result()
    await configure({ autoApprove: true })
    const { issues: [pending] } = await page()
    assert.equal(pending.status, "pending")
    assert.equal((await decide("reject", pending.revision)).statusCode, 200)
    await deliver("new", { ...event, issue: { ...event.issue, id: event.issue.id + 1, number: 4 } })
    await result(4)
    const { issues } = await page()
    assert.equal(issues.find(i => i.number === 3)?.status, "rejected")
    assert.equal(issues.find(i => i.number === 4)?.status, "approved")
    assert.deepEqual(await store.listSessions(), [])
  })

  it("requires manual approval if the policy changed during classification, even when auto-approval stays on", async t => {
    const { configure, page, deliver, result, classify } = await fixture(t)
    await configure({ autoApprove: true })
    classify.mock.mockImplementation(async () => {
      await configure({ maxConcurrency: 2 })
      return { status: "candidate", reason: "test_assessment" }
    })
    await deliver("policy-race")
    await result()
    const { issues, policy } = await page()
    assert.equal(policy.autoApprove, true)
    assert.equal(policy.maxConcurrency, 2)
    assert.equal(issues[0].status, "pending")
  })

  it("does not auto-approve a report if monitoring is turned off during classification", async t => {
    const { configure, page, deliver, result, classify, decide } = await fixture(t)
    await configure({ autoApprove: true })
    classify.mock.mockImplementation(async () => {
      await configure({ enabled: false })
      return { status: "candidate", reason: "test_assessment" }
    })
    await deliver("paused-race")
    await result()
    const { issues: [row], policy } = await page()
    assert.equal(policy.enabled, false)
    assert.equal(row.status, "pending")
    assert.equal((await decide("approve", row.revision)).statusCode, 409)
    assert.equal((await page()).issues[0].status, "pending")
  })

  it("lets exactly one of two simultaneous settings saves win", async t => {
    const { app, page } = await fixture(t)
    const { policy } = await page()
    const save = (waitMinutes: number) => app.inject({ method: "PUT", url: repository, payload: { ...policy, waitMinutes } })
    const codes = (await Promise.all([save(5), save(10)])).map(response => response.statusCode).sort()
    assert.deepEqual(codes, [200, 409])
  })

  it("checks live labels before auto-approval, including changes that affect label eligibility", async t => {
    const { current, configure, page, deliver, result, classify } = await fixture(t)
    await configure({ labels: ["Bug", "triage"], autoApprove: true })
    async function changeLabels(id: string, labels: string[]) {
      current.labels = labels
      await deliver(id, { ...event, action: "labeled", issue: { ...event.issue, labels: labels.map(name => ({ name })) } })
      await result()
      return (await page()).issues[0].status
    }
    assert.equal(await changeLabels("missing", ["docs"]), "skipped")
    assert.equal(classify.mock.callCount(), 0)
    assert.equal(await changeLabels("matching", ["docs", "TRIAGE"]), "approved")
    assert.equal(await changeLabels("excluded", ["docs", "TRIAGE", "security"]), "skipped")
    assert.equal(classify.mock.callCount(), 1)
  })

  it("rechecks matching labels after a policy change between receipt and assessment", async t => {
    const { current, configure, inbox, deliver, result } = await fixture(t)
    current.labels = []
    const enqueue = inbox.enqueue.bind(inbox)
    t.mock.method(inbox, "enqueue", async (...args: Parameters<typeof enqueue>) => {
      await configure({ labels: ["bug"] })
      return enqueue(...args)
    }, { times: 1 })
    await deliver("original", { ...event, issue: { ...event.issue, labels: [] } })
    assert.equal((await result()).reason, "label_mismatch")
    current.labels = ["bug"]
    assert.equal((await deliver("labeled", { ...event, action: "labeled" })).json().deduplicated, false)
    assert.equal((await result()).status, "candidate")
  })

  it("keeps incomplete reports out of both automatic and manual approvals", async t => {
    const { configure, page, deliver, result, decide, classify } = await fixture(t)
    classify.mock.mockImplementation(async () => ({ status: "needs_info", reason: "missing_reproduction" }))
    await configure({ autoApprove: true })
    await deliver("incomplete")
    await result()
    const { issues: [incomplete] } = await page()
    assert.equal(incomplete.status, "needs_info")
    assert.equal((await decide("approve", incomplete.revision)).statusCode, 409)
    assert.equal((await page()).issues[0].status, "needs_info")
  })

  it("lets admins cancel during the waiting period before any GitHub read or classification", async t => {
    const { configure, page, deliver, decide, lookup, classify } = await fixture(t)
    await configure({ waitMinutes: 10, autoApprove: true })
    await deliver("delayed")
    const { issues: [waiting] } = await page()
    assert.equal(waiting.status, "waiting")
    assert.equal((await decide("cancel", waiting.revision)).statusCode, 200)
    assert.equal((await page()).issues[0].status, "cancelled")
    assert.equal(lookup.mock.callCount(), 0)
    assert.equal(classify.mock.callCount(), 0)
  })
})
