import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { mockIssueClassifier as classify } from "./issue-classifier.js"

describe("mock issue classifier", () => {
  const title = "CSV export fails on empty results"

  it("ignores GitHub template scaffolding and unanswered fields", async () => {
    const template = [
      "### Description", "_No response_", "### Steps to Repro",
      "<!-- Add your steps here.", "Expected: 200", "Actual: 500 -->", "- [ ] Include logs",
    ].join("\r\n")
    for (const body of ["  ", template, "Steps to reproduce: N/A"]) {
      assert.deepEqual(await classify({ title, body }), { status: "needs_info", reason: "incomplete_report" })
    }
  })

  it("doesn't infer reproduction steps from a config block, version or vague description", async () => {
    const form = [
      "### Description", "This doesn't work. Please fix.", "### Config", "```yaml", "csv: true",
      "```", "### Steps to Repro", "_No response_", "### Version", "1.0.0",
    ].join("\n")
    assert.deepEqual(await classify({ title, body: form }), { status: "needs_info", reason: "missing_reproduction" })
  })

  it("accepts reproduction evidence in issue forms and free text", async () => {
    for (const body of [
      "### Steps to Repro\n1. Create an empty report.\n2. Click Export.",
      "Expected behavior: Just the CSV header\nActual behavior: HTTP 500",
      "Raises IndexError on empty input\n```python\nexport_csv([])\n```",
    ]) {
      assert.deepEqual(await classify({ title, body }), { status: "candidate", reason: "reproduction_provided" })
    }
  })
})
