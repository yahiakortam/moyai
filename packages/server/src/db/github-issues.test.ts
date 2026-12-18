import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import pg from "pg"
import type { IssueAssessment } from "../github-issues.js"
import { issuePolicy, monitoredRepositoryIds, savePolicy } from "../issue-policy.js"
import { MemoryStore, PostgresStore } from "./store.js"

const ref = { repository: "org/repo", repositoryId: 27, number: 4, installationId: 51, issueId: 119 }
const assessment: IssueAssessment = {
  title: "Invalid CSV", status: "candidate", reason: "complete", openPullRequests: [], updatedAt: "2026-01-01T00:00:00Z",
}

/** A store in its own schema, so tests cannot see each other's rows. Undefined when the backend is unavailable. */
async function isolated(t: TestContext, backend: string) {
  const connectionString = process.env.MOYAI_TEST_DATABASE_URL
  if (backend === "postgres" && !connectionString) return void t.skip("MOYAI_TEST_DATABASE_URL not set")
  const schema = "issue_test_" + randomUUID().replaceAll("-", "")
  const pool = backend === "postgres" ? new pg.Pool({ connectionString, options: `-c search_path=${schema}` }) : undefined
  const store = pool ? new PostgresStore(pool) : new MemoryStore()
  t.after(async () => {
    try { await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`) }
    finally { await store.close() }
  })
  if (pool) await pool.query(`CREATE SCHEMA "${schema}"`)
  await store.init()
  return store
}

for (const backend of ["memory", "postgres"]) {
  test(`${backend} coalesces issue snapshots, fences stale workers and recovers after failures`, async t => {
    const connectionString = process.env.MOYAI_TEST_DATABASE_URL
    if (backend === "postgres" && !connectionString) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    // Claims scan all pending work. Isolate the queue from other suites and replicas.
    const schema = "issue_test_" + randomUUID().replaceAll("-", "")
    const pool = backend === "postgres" ? new pg.Pool({ connectionString, options: `-c search_path=${schema}` }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    t.after(async () => {
      try { await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`) }
      finally { await store.close() }
    })
    if (pool) await pool.query(`CREATE SCHEMA "${schema}"`)
    else t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
    await store.init()
    const inbox = store.githubIssues
    const replica = pool ? new PostgresStore(pool).githubIssues : inbox
    const get = () => inbox.get(ref.repositoryId, ref.number)
    const advance = async () => {
      if (pool) await pool.query("UPDATE github_issues SET available_at = now() WHERE available_at IS NOT NULL")
      else t.mock.timers.tick(180_000)
    }
    const first = assessment.updatedAt
    const enqueued = await Promise.all([
      inbox.enqueue(ref, "github:a", "a", first),
      replica.enqueue(ref, "github:a", "a", first),
      replica.enqueue(ref, "github:b", "a", first),
    ])
    assert.equal(enqueued.filter(Boolean).length, 1)
    assert.ok(await store.hasWebhookDelivery("github:b"))
    const claims = (await Promise.all([inbox.claim(), replica.claim()])).filter(job => job !== undefined)
    assert.equal(claims.length, 1)
    const original = claims[0]
    // GitHub timestamps have second precision. A different snapshot in the
    // same second must invalidate the current lease's result, even on retry.
    assert.equal(await inbox.enqueue(ref, "github:a", "changed", first), false)
    assert.equal(await inbox.enqueue(ref, "github:c", "changed", first), true)
    assert.equal(await replica.claim(), undefined)
    assert.equal(await replica.finish(original, assessment), false)
    const changed = await inbox.claim()
    assert.equal(changed?.attempts, 1)
    assert.ok(await replica.finish(changed!, assessment))
    assert.equal(await inbox.enqueue(ref, "github:d", "changed", "2026-01-01T00:00:02Z"), false)
    assert.equal(await inbox.enqueue(ref, "github:e", "a", "2026-01-01T00:00:01Z"), false)
    assert.deepEqual(await get(), { status: "candidate", assessment })
    assert.equal(await inbox.claim(), undefined)
    if (pool) {
      // Simulate an upgrade from an assessment with no report digest.
      await store.init()
      const legacy = await inbox.claim()
      assert.ok(legacy)
      assert.equal(legacy.policyRevision, null)
      await inbox.finish(legacy, { ...assessment, digest: "verified" })
      await store.init()
      assert.equal(await inbox.claim(), undefined)
    }

    const later = "2026-01-01T00:00:03Z"
    assert.equal(await inbox.enqueue(ref, "github:f", "new", later), true)
    const abandoned = await inbox.claim()
    assert.ok(abandoned)
    await advance()
    for (let attempt = 2; attempt <= 5; attempt++) {
      const job = await replica.claim()
      assert.ok(job)
      assert.equal(job.attempts, attempt)
      assert.equal(await inbox.finish(abandoned, assessment), false)
      await replica.retry(job)
      assert.equal(await inbox.claim(), undefined)
      await advance()
    }
    assert.deepEqual(await get(), { status: "failed", assessment: null })
    assert.equal(await inbox.claim(), undefined)
    assert.ok(await inbox.enqueue(ref, "github:g", "fixed", later))
    const active = await inbox.claim()
    assert.equal(active?.attempts, 1)
    const list = (offset = 0) => inbox.reviews(ref.repositoryId, offset)
    const [pending] = await list()
    const cancelled = { by: "admin", at: later, status: "cancelled" } as const
    assert.equal(await replica.decide(ref.repositoryId, ref.number, pending.revision, cancelled), true)
    assert.equal(await inbox.finish(active!, assessment), false)
    assert.deepEqual((await list())[0].decision, cancelled)

    const defaults = await issuePolicy(store, ref.repositoryId)
    const input = { ...defaults, autoApprove: true, waitMinutes: 1 }
    const saves = await Promise.all([savePolicy(store, ref.repositoryId, input), savePolicy(store, ref.repositoryId, input)])
    assert.equal(saves.filter(Boolean).length, 1)
    const policy = await issuePolicy(store, ref.repositoryId)
    assert.ok(await inbox.enqueue(ref, "github:h", "after-cancel", later, policy))
    assert.equal((await list())[0].decision, null)
    assert.equal(await replica.claim(), undefined)
    if (pool) await pool.query("UPDATE github_issues SET review_after = now(), available_at = now()")
    else t.mock.timers.tick(60_000)
    const delayed = await replica.claim()
    assert.equal(delayed?.policyRevision, policy.revision)
    const approved = { by: "automatic", at: later, status: "approved" } as const
    assert.ok(await store.withDirectoryLock(tx => tx.githubIssues.finish(delayed!, assessment, approved)))
    const [decided] = await list()
    assert.deepEqual(decided.decision, approved)
    assert.equal(await inbox.decide(ref.repositoryId, ref.number, pending.revision, cancelled), false)
    const results = await Promise.all([inbox, replica].map(db => db.decide(ref.repositoryId, ref.number, decided.revision, cancelled)))
    assert.equal(results.filter(Boolean).length, 1)
    // Rows keep the name from their last event. A rename must not hide them, but another repository's must stay hidden.
    assert.equal((await inbox.reviews(ref.repositoryId, 0, ref.number)).length, 1)
    assert.deepEqual(await inbox.reviews(ref.repositoryId + 1, 0), [])
    for (let number = 5; number <= 30; number++) {
      await inbox.enqueue({ ...ref, number }, "github:page-" + number, "next", later)
    }
    assert.equal((await list()).length, 26)
    assert.deepEqual((await list(25)).map(row => row.ref.number), [5, 4])
  })

  test(`${backend} carries the delivered report digest to the worker and replaces it only when the report changes`, async t => {
    const store = await isolated(t, backend)
    if (!store) return
    const inbox = store.githubIssues
    const at = "2026-01-01T00:00:00Z"
    assert.equal(await inbox.enqueue(ref, "github:digest-1", "first", at, undefined, "digest-a"), true)
    const first = await inbox.claim()
    assert.equal(first?.reportDigest, "digest-a")
    assert.ok(await inbox.finish(first!, assessment))
    // A delivery that does not change the report keeps the recorded digest.
    assert.equal(await inbox.enqueue(ref, "github:digest-2", "first", at, undefined, "digest-b"), false)
    assert.equal(await inbox.enqueue(ref, "github:digest-3", "second", at, undefined, "digest-c"), true)
    assert.equal((await inbox.claim())?.reportDigest, "digest-c")
    // Work queued before the digest existed has none and skips the comparison.
    assert.equal(await inbox.enqueue({ ...ref, number: 9 }, "github:digest-4", "legacy", at), true)
    const legacy = await inbox.claim()
    assert.equal(legacy?.number, 9)
    assert.equal(legacy?.reportDigest, null)
  })

  test(`${backend} reports which repositories are monitored from a single settings read`, async t => {
    const store = await isolated(t, backend)
    if (!store) return
    const monitored = (ids: number[]) => monitoredRepositoryIds(store, ids).then(found => [...found].sort())
    assert.deepEqual(await monitored([1, 2, 3, 4]), [])
    assert.deepEqual(await monitored([]), [])
    // Saving settings with monitoring off leaves a repository unmonitored, like one never configured.
    for (const [id, enabled] of [[2, true], [3, false], [4, true]] as const) {
      assert.ok(await savePolicy(store, id, { ...await issuePolicy(store, id), enabled }))
    }
    assert.deepEqual(await monitored([1, 2, 3, 4, 5]), [2, 4])
    assert.deepEqual(await monitored([3]), [])
    const settings = await store.getSettings(["github:issue-policy:2", "github:issue-policy:1"])
    assert.deepEqual([...settings.keys()], ["github:issue-policy:2"])
    assert.equal((await store.getSettings([])).size, 0)
    // A repository with no saved settings is never monitored by default.
    assert.equal((await issuePolicy(store, 1)).enabled, false)
  })
}
