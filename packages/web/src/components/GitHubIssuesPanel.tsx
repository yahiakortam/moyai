import React from "react"
import type { IssuePage, IssuePolicy, IssueRepositories, IssueRepository, IssueReview } from "@moyai/shared"
import { ArrowLeft, CircleDot, RefreshCw, Settings2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, ApiError } from "../v2-api"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

const PAGE_SIZE = 25
const statusLabels: Record<IssueReview["status"], string> = {
  waiting: "Waiting for checks", pending: "Needs approval", needs_info: "Needs information",
  skipped: "Skipped", failed: "Checks failed", approved: "Approved", rejected: "Rejected", cancelled: "Cancelled",
}
const reasons: Record<string, string> = {
  unavailable: "Issue unavailable", closed: "Issue closed", assigned: "Already assigned",
  open_pull_request: "Open pull request", excluded_label: "Excluded label",
  incomplete_report: "Incomplete report", missing_reproduction: "Missing reproduction steps",
  reproduction_provided: "Reproduction steps provided", label_mismatch: "No eligible label",
  paused: "Monitoring paused",
}

export function GitHubIssuesPanel({ onBack }: { onBack: () => void }) {
  const [catalog, setCatalog] = React.useState<IssueRepositories>()
  const [selected, setSelected] = React.useState<number>()
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const repositories = catalog?.repositories ?? []
  const repository = repositories.find(repo => repo.id === selected) ?? repositories[0]

  async function load() {
    setLoading(true)
    setError("")
    try { setCatalog(await api.listIssueRepositories()) }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setLoading(false) }
  }
  React.useEffect(() => { void load() }, [])

  // Keep the selector's monitoring labels current after settings change, without reloading GitHub's list.
  const setMonitored = React.useCallback((id: number, monitored: boolean) => {
    setCatalog(current => current && {
      ...current,
      repositories: current.repositories.map(repo => repo.id === id && repo.monitored !== monitored ? { ...repo, monitored } : repo),
    })
  }, [])

  return <div className="management-panel">
    <div className="panel-content">
      <PanelHeader title="GitHub issues" description="Review issues for investigation. Moyai records your decision without starting tasks or posting comments.">
        <Button variant="ghost" onClick={onBack}><ArrowLeft />Automations</Button>
      </PanelHeader>
      {loading ? <p className="management-muted" role="status">Loading repositories…</p>
        : error ? <ErrorNotice>{error}<Button variant="ghost" onClick={load}>Retry</Button></ErrorNotice>
        : !catalog?.available ? <EmptyState icon={CircleDot} title="Issue events are not set up"
          description="Ask your deployment administrator to set a GitHub webhook secret so Moyai can receive issue events.">
          <Button variant="outline" onClick={load}>Refresh</Button>
        </EmptyState>
        : !repository ? <EmptyState icon={CircleDot} title="No repositories available"
          description="Install your GitHub App on a repository and grant it read access to Issues and Pull requests. Then refresh.">
          <Button variant="outline" onClick={load}>Refresh</Button>
        </EmptyState>
        : <IssueQueue key={repository.id} repository={repository} repositories={repositories}
          onSelect={setSelected} onMonitored={setMonitored} />}
    </div>
  </div>
}

function IssueQueue({ repository, repositories, onSelect, onMonitored }: {
  repository: IssueRepository; repositories: IssueRepository[]; onSelect: (id: number) => void
  onMonitored: (id: number, monitored: boolean) => void
}) {
  const [page, setPage] = React.useState<IssuePage>()
  const [offset, setOffset] = React.useState(0)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState<number>()
  const [error, setError] = React.useState("")
  const [editing, setEditing] = React.useState(false)
  const [policyNotice, setPolicyNotice] = React.useState("")
  const toolbar = React.useRef<HTMLDivElement>(null)
  const disabled = loading || busy !== undefined

  const load = React.useCallback(async (start: number) => {
    setLoading(true)
    setError("")
    try {
      const next = await api.listIssues(repository.id, start)
      setPage(next)
      setOffset(start)
      onMonitored(repository.id, next.policy.enabled)
    } catch (cause) {
      setPage(undefined)
      setError(errorMessage(cause))
    } finally { setLoading(false) }
  }, [repository.id, onMonitored])
  React.useEffect(() => { void load(0) }, [load])
  React.useEffect(() => {
    toolbar.current?.scrollIntoView?.({ block: "nearest" })
  }, [offset, error])

  async function decide(issue: IssueReview, action: "approve" | "reject" | "cancel") {
    setBusy(issue.number)
    setError("")
    try {
      await api.decideIssue(repository.id, issue.number, action, issue.revision)
      await load(offset)
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) await load(offset)
      setError(errorMessage(cause))
    } finally { setBusy(undefined) }
  }

  return <>
    <div className="management-toolbar" ref={toolbar}>
      <SearchSelect label="Repository" value={String(repository.id)} disabled={busy !== undefined}
        options={repositories.map(repo => ({ value: String(repo.id), label: repo.monitored ? `${repo.name} · monitoring on` : repo.name }))}
        onChange={value => onSelect(Number(value))} />
      <div className="management-actions">
        <Button variant="ghost" disabled={disabled} onClick={() => load(offset)}><RefreshCw />Refresh</Button>
        <Button variant="outline" disabled={disabled || !page} onClick={() => { setPolicyNotice(""); setEditing(true) }}><Settings2 />Monitoring settings</Button>
      </div>
    </div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {loading && <p role="status" className="management-muted">Loading issues…</p>}
    {page && <>
      <div className="management-row-copy">
        <strong>{page.policy.enabled ? "Monitoring enabled" : "Monitoring paused"}</strong>
        <p>{page.policy.autoApprove ? "Automatic approval" : "Manual approval"} · {page.policy.waitMinutes} min wait
          {" · "}{page.policy.labels.length ? `Any of ${page.policy.labels.join(", ")}` : "No label required"}</p>
      </div>
      <div aria-busy={disabled}>
        {!page.issues.length && <EmptyState icon={CircleDot} title="No issues to review"
          description={page.policy.enabled ? "New GitHub issue events will appear here." : "Enable monitoring in settings to receive issues."} />}
        {page.issues.map(issue => {
          const url = `https://github.com/${repository.name}`
          const action = (value: "approve" | "reject" | "cancel", label: string) =>
            <Button size="sm" variant={value === "approve" ? "default" : "outline"}
              aria-label={`${label} #${issue.number}`} onClick={() => decide(issue, value)}
              disabled={disabled || (value === "approve" && !page.policy.enabled)}>{label}</Button>
          return <article key={issue.number} className="management-row automation-row issue-row">
            <CircleDot size={20} aria-hidden />
            <div className="management-row-copy">
              <strong><a href={`${url}/issues/${issue.number}`} target="_blank" rel="noreferrer">
                #{issue.number} {issue.title}
              </a></strong>
              <span className={`management-status${issue.status === "approved" ? " active" : ""}`}>{statusLabels[issue.status]}</span>
              {issue.reason !== issue.status && <p>{reasons[issue.reason] ?? issue.reason.replaceAll("_", " ")}
                {issue.openPullRequests.map(number => <React.Fragment key={number}>{" "}
                  <a href={`${url}/pull/${number}`} target="_blank" rel="noreferrer">PR #{number}</a>
                </React.Fragment>)}
              </p>}
              <p>{issue.decidedBy === "automatic" ? "Approved automatically · " : issue.decidedBy && `Decision by ${issue.decidedBy} · `}
                {new Date(issue.decidedAt ?? issue.updatedAt).toLocaleString()}</p>
            </div>
            <div className="management-actions">
              {busy === issue.number ? <span role="status" className="management-muted">Saving…</span>
                : issue.status === "pending" ? <>{action("reject", "Reject")}{action("approve", "Approve")}</>
                : (issue.status === "waiting" || issue.status === "approved") && action("cancel", "Cancel")}
            </div>
          </article>
        })}
      </div>
      {(offset > 0 || page.hasMore) && <div className="management-toolbar">
        <span className="management-count">Page {1 + offset / PAGE_SIZE}</span>
        <div className="management-actions">
          <Button variant="outline" disabled={disabled || !offset} onClick={() => load(offset - PAGE_SIZE)}>Previous</Button>
          <Button variant="outline" disabled={disabled || !page.hasMore} onClick={() => load(offset + PAGE_SIZE)}>Next</Button>
        </div>
      </div>}
      {/* A new revision remounts the form, so it shows the latest saved values after a conflict. */}
      {editing && <PolicyDialog key={page.policy.revision} repository={repository} policy={page.policy} notice={policyNotice}
        onClose={() => setEditing(false)} onSaved={() => { setEditing(false); void load(offset) }}
        onConflict={async () => {
          setPolicyNotice("These settings were changed by someone else. The latest values are shown. Review them and save again.")
          await load(offset)
        }} />}
    </>}
  </>
}

function PolicyDialog({ repository, policy, notice, onClose, onSaved, onConflict }: {
  repository: IssueRepository; policy: IssuePolicy; notice: string; onClose: () => void; onSaved: () => void
  onConflict: () => Promise<void>
}) {
  const formId = React.useId()
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState("")

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const data = new FormData(event.currentTarget)
    const labels = String(data.get("labels")).split("\n").map(value => value.trim()).filter(Boolean)
    if (labels.length > 30 || labels.some(label => label.length > 50)) {
      setError("Enter up to 30 labels with at most 50 characters each.")
      return
    }
    setSaving(true)
    setError("")
    try {
      await api.saveIssuePolicy(repository.id, {
        revision: policy.revision, enabled: data.has("enabled"), autoApprove: data.has("autoApprove"),
        labels,
        waitMinutes: Number(data.get("waitMinutes")), maxConcurrency: Number(data.get("maxConcurrency")),
      })
      onSaved()
    } catch (cause) {
      // The revision this form holds is stale. Reload it instead of letting every retry fail.
      if (cause instanceof ApiError && cause.status === 409) await onConflict()
      else setError(errorMessage(cause))
    } finally { setSaving(false) }
  }

  return <ManagementDialog open title="Monitoring settings" description={repository.name}
    onOpenChange={open => { if (!open && !saving) onClose() }}
    footer={<>
      <Button variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
      <Button type="submit" form={formId} disabled={saving}>{saving ? "Saving…" : "Save settings"}</Button>
    </>}>
    <form id={formId} className="management-form" onSubmit={save}>
      <div>
        <label className="management-check"><input type="checkbox" name="enabled" defaultChecked={policy.enabled} />Monitor GitHub issues</label>
        <label className="management-check"><input type="checkbox" name="autoApprove" defaultChecked={policy.autoApprove} />Auto-approve investigations</label>
        <p className="management-muted">Monitoring starts off and does not backfill earlier issues. Only new reports that pass checks qualify. Issues already awaiting approval still need a decision.</p>
      </div>
      <Field label="Eligible labels" hint="Match any listed label, one per line. Leave blank to require no label. Moyai always skips duplicate, invalid, wontfix and security.">
        <textarea name="labels" rows={3} defaultValue={policy.labels.join("\n")} placeholder={"bug\nhelp wanted"} />
      </Field>
      <div className="automation-schedule"><div>
        <Field label="Wait before checks (minutes)" hint="0 to 10,080 minutes (7 days).">
          <input name="waitMinutes" type="number" min={0} max={10080} required defaultValue={policy.waitMinutes} />
        </Field>
        <Field label="Max concurrent tasks" hint="1 to 10. Saved for future task runs.">
          <input name="maxConcurrency" type="number" min={1} max={10} required defaultValue={policy.maxConcurrency} />
        </Field>
      </div></div>
      {notice && <ErrorNotice>{notice}</ErrorNotice>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}
