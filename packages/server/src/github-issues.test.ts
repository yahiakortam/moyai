import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { loadConfig } from "./config.js"
import { GitHubAccess } from "./github.js"
import type { IssueSnapshot } from "./github-issues.js"
import { createServer } from "./index.js"

const secret = "test-github-issue-secret"
const timestamp = "2026-12-17T10:00:00Z"
const event = {
  action: "opened",
  repository: { id: 91, full_name: "Example/Project" },
  installation: { id: 17 },
  issue: {
    id: 5900000001, number: 3, title: "Export broken", body: "Original report",
    state: "open", updated_at: timestamp, assignees: [], labels: [{ name: "bug" }, { name: "csv" }],
  },
}

async function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({
    MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_GITHUB_ISSUE_REPOSITORIES: "Example/project@91", GITHUB_WEBHOOK_SECRET: secret, ...env,
  })
  const github = new GitHubAccess(config)
  const current: IssueSnapshot = {
    state: "open", title: "CSV failure", body: "Latest private report", updatedAt: timestamp,
    assigned: false, labels: ["bug"], openPullRequests: [],
  }
  const lookup = t.mock.method(github, "readMonitoredIssue", async () => current)
  const classify = t.mock.fn(async (_input: { title: string; body: string }) => ({
    status: "candidate" as const, reason: "test_assessment",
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
  async function result() {
    for (let i = 0; i < 200; i++) {
      const row = await inbox.get(91, 3)
      if (row?.assessment) return row.assessment
      await delay(10)
    }
    assert.fail("No assessment saved")
  }
  return { deliver, result, inbox, current, lookup, classify, store: server.store }
}

describe("GitHub issue intake", () => {
  it("requires an explicit repository name and numeric ID, and defaults to off", async t => {
    for (const invalid of ["*", "Example/project", "Example/*@91", "Example/project@0"]) {
      assert.throws(() => loadConfig({ MOYAI_GITHUB_ISSUE_REPOSITORIES: invalid }), /MOYAI_GITHUB_ISSUE_REPOSITORIES/)
    }
    const { deliver, lookup, inbox } = await fixture(t, { MOYAI_GITHUB_ISSUE_REPOSITORIES: undefined })
    assert.equal((await deliver("disabled")).json().handled, false)
    assert.equal(lookup.mock.callCount(), 0)
    assert.equal(await inbox.get(91, 3), undefined)
  })

  it("never accepts unsigned configuration in development", async t => {
    const { deliver } = await fixture(t, { GITHUB_WEBHOOK_SECRET: undefined })
    assert.equal((await deliver("unsigned")).statusCode, 503)
  })

  it("rejects malformed or forged deliveries and ignores unmonitored repositories before any lookup", async t => {
    const { deliver, store, lookup } = await fixture(t)
    assert.equal((await deliver("invalid", event, "forged")).statusCode, 401)
    assert.equal((await deliver("")).statusCode, 400)
    assert.equal((await deliver("invalid", { ...event, installation: undefined })).statusCode, 400)
    assert.equal((await deliver("invalid", { ...event, issue: { ...event.issue, pull_request: {} } })).statusCode, 400)
    for (const repository of [{ id: 91, full_name: "Other/project" }, { id: 92, full_name: "Example/project" }]) {
      assert.equal((await deliver("invalid", { ...event, repository })).json().handled, false)
    }
    assert.equal(await store.hasWebhookDelivery("github:invalid"), false)
    assert.equal(lookup.mock.callCount(), 0)
  })

  it("coalesces deliveries across actions and classifies only live text without starting a task", async t => {
    const { deliver, result, lookup, classify, store } = await fixture(t)
    const labeled = { ...event, action: "labeled", issue: { ...event.issue, labels: [{ name: "triage" }] } }
    const responses = await Promise.all([deliver("first"), deliver("first"), deliver("second", labeled)])
    assert.deepEqual(responses.map(r => r.json().deduplicated).sort(), [false, true, true])
    const assessment = await result()
    assert.deepEqual(assessment, {
      title: "CSV failure", updatedAt: timestamp, status: "candidate", reason: "test_assessment", openPullRequests: [],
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
})
