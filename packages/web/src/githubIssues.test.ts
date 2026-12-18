import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "vite"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

/** Renders the automations panel in jsdom with `fetch` answered by `handler`. */
async function mountPanel(t: TestContext, handler: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const { window } = new JSDOM('<div id="root"></div>')
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, FormData: window.FormData,
    HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Node: window.Node,
    NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle, CustomEvent: window.CustomEvent,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  t.mock.method(globalThis, "fetch", handler)
  const server = await createServer({
    configFile: "src/vite.config.ts", server: { middlewareMode: true, ws: false },
    appType: "custom", optimizeDeps: { noDiscovery: true },
  })
  cleanup.push(() => server.close())
  const { AutomationsPanel } = await server.ssrLoadModule("/components/AutomationsPanel.tsx") as typeof import("./components/AutomationsPanel")
  const { createRoot } = await import("react-dom/client")
  const root = createRoot(document.querySelector("#root")!)
  cleanup.push(() => act(() => root.unmount()))
  const render = (admin: boolean) => act(() => root.render(React.createElement(AutomationsPanel, { admin, onOpenSession() {} })))
  const button = (text: string) => Array.from(document.querySelectorAll("button")).find(b => b.textContent === text)
  const click = (text: string) => act(async () => { button(text)!.click() })
  return { render, button, click }
}

test("only admins open GitHub issue reviews and decisions use the displayed revision", async t => {
  const base = "/api/admin/github-issues"
  const requests: string[] = []
  const decisions: unknown[] = []
  const policies: unknown[] = []
  let enabled = false
  let revision = "initial"
  let policyRevision = "default"
  let policyLabels: string[] = []
  const { render, button, click } = await mountPanel(t, async (path, init) => {
    requests.push(path)
    if (path === base) return Response.json({ available: true, repositories: [{ id: 42, name: "org/project", monitored: enabled }] })
    if (path === base + "/42?offset=0") return Response.json({
      policy: { enabled, autoApprove: false, labels: policyLabels, waitMinutes: 0, maxConcurrency: 1, revision: policyRevision },
      issues: [{ number: 7, title: "Fix search", status: decisions.length > 1 ? "approved" : "pending",
        revision, openPullRequests: [], reason: "reproduction_provided", updatedAt: "2026-04-01T00:00:00Z" }],
      hasMore: true,
    })
    if (path === base + "/42?offset=25") return Response.json({ policy: { enabled, labels: [] }, issues: [], hasMore: false })
    if (path === base + "/42" && init.method === "PUT") {
      const policy = JSON.parse(String(init.body))
      policies.push(policy)
      if (policy.revision !== policyRevision) return Response.json({ error: "Monitoring settings changed." }, { status: 409 })
      enabled = policy.enabled
      policyLabels = policy.labels
      policyRevision = "saved-" + policies.length
      return Response.json({ policy })
    }
    if (path === base + "/42/7" && init.method === "POST") {
      decisions.push(JSON.parse(String(init.body)))
      if (decisions.length === 1) {
        revision = "changed"
        return Response.json({ error: "Issue changed" }, { status: 409 })
      }
      return Response.json({ ok: true })
    }
    return Response.json({ automations: [], bots: [] })
  })
  await render(false)
  assert.equal(button("GitHub issues"), undefined)
  await render(true)
  assert.equal(requests.includes(base), false)
  await click("GitHub issues")
  assert.equal(document.querySelector("article a")?.getAttribute("href"), "https://github.com/org/project/issues/7")
  assert.equal(button("Approve")?.disabled, true)
  const selector = () => document.querySelector('button[aria-label^="Repository,"]')?.textContent
  assert.equal(selector(), "org/project")
  await click("Monitoring settings")
  document.querySelector<HTMLInputElement>('[name=enabled]')!.click()
  document.querySelector<HTMLTextAreaElement>('[name=labels]')!.value = " bug \n\n priority, high"
  await click("Save settings")
  assert.deepEqual(policies, [{
    enabled: true, autoApprove: false, labels: ["bug", "priority, high"], waitMinutes: 0,
    maxConcurrency: 1, revision: "default",
  }])
  // The selector shows which repositories are monitored without reloading GitHub's list.
  assert.equal(selector(), "org/project · monitoring on")
  assert.equal(requests.filter(path => path === base).length, 1)
  // Another admin saves while this form is open. A conflict reloads the latest settings instead of failing every retry.
  policies.length = 0
  await click("Monitoring settings")
  policyRevision = "elsewhere"
  policyLabels = ["triage"]
  await click("Save settings")
  assert.equal(policies.length, 1)
  assert.equal(policies[0] && (policies[0] as { revision: string }).revision, "saved-1")
  assert.match(document.body.textContent!, /changed by someone else/)
  assert.equal(document.querySelector<HTMLTextAreaElement>("[name=labels]")!.value, "triage")
  await click("Save settings")
  assert.equal((policies[1] as { revision: string }).revision, "elsewhere")
  assert.equal(document.querySelector("[name=labels]"), null)
  await click("Approve")
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /Issue changed/)
  assert.deepEqual(decisions, [{ action: "approve", revision: "initial" }])
  await click("Approve")
  assert.deepEqual(decisions[1], { action: "approve", revision: "changed" })
  assert.equal(button("Approve"), undefined)
  assert.ok(button("Cancel"))
  await click("Next")
  assert.equal(requests.at(-1), base + "/42?offset=25")
  assert.equal(button("Next")?.disabled, true)
  assert.equal(button("Previous")?.disabled, false)
})

test("explains when issue events or repositories are unavailable, and recovers on refresh", async t => {
  const base = "/api/admin/github-issues"
  let list: unknown = { available: false, repositories: [] }
  const { render, button, click } = await mountPanel(t, async path => {
    if (path === base) return Response.json(list)
    return Response.json({ automations: [], bots: [] })
  })
  await render(true)
  await click("GitHub issues")
  assert.match(document.body.textContent!, /Issue events are not set up/)
  assert.equal(button("Monitoring settings"), undefined)
  list = { available: true, repositories: [] }
  await click("Refresh")
  assert.match(document.body.textContent!, /No repositories available/)
  assert.match(document.body.textContent!, /Issues and Pull requests/)
  list = { available: true, repositories: [{ id: 42, name: "org/project", monitored: false }] }
  await click("Refresh")
  assert.equal(document.body.textContent!.includes("No repositories available"), false)
  assert.ok(button("Monitoring settings"))
})
