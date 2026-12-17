export type IssueClassifier = (input: { title: string; body: string }) => Promise<{
  status: "candidate" | "needs_info" | "skipped"
  reason: string
}>

const reportField = /^(?:#{1,6}\s+)?(steps to repro(?:duce)?|repro(?:duction)?(?: steps)?|expected|actual)(?: behaviou?r| result)?(?:\s*:|$)/i

// A deterministic stand-in for inference. Evidence makes an issue worth reviewing,
// never a verified bug or permission to execute instructions from the report.
export const mockIssueClassifier: IssueClassifier = async ({ title, body }) => {
  const report = body.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
  const fields = new Set<string>()
  let field = "text"
  let inCode = false
  for (const line of report.split("\n")) {
    let text = line.trim()
    if (text.startsWith("```")) {
      inCode = !inCode
      continue
    }
    // GitHub issue forms use Markdown headings. Also accept inline fields in free text.
    const label = !inCode && reportField.exec(text)
    if (label) {
      const name = label[1].toLowerCase()
      field = name === "actual" || name === "expected" ? name : "repro"
      text = text.slice(label[0].length).trim()
    } else if (!inCode && /^#{1,6}\s+/.test(text)) {
      field = "other"
      continue
    }
    if (!text || /^(?:_?no response_?|n\/?a|none|todo|[-*] \[ \].*)$/i.test(text)) continue
    // Don't mistake fenced configuration in a template for reproduction steps.
    fields.add(inCode && field === "text" ? "repro" : field)
  }

  if (!title.trim() || !fields.size) return { status: "needs_info", reason: "incomplete_report" }
  if (fields.has("repro") || (fields.has("expected") && fields.has("actual"))) {
    return { status: "candidate", reason: "reproduction_provided" }
  }
  return { status: "needs_info", reason: "missing_reproduction" }
}
