import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import pg from "pg"
import type { IssueAssessment } from "../github-issues.js"
import { MemoryStore, PostgresStore } from "./store.js"

const ref = { repository: "org/repo", repositoryId: 27, number: 4, installationId: 51, issueId: 119 }
const assessment: IssueAssessment = {
  title: "Invalid CSV", status: "candidate", reason: "complete", openPullRequests: [], updatedAt: "2026-01-01T00:00:00Z",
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
    assert.equal((await inbox.claim())?.attempts, 1)
  })
}
