# Connect GitHub

## Connect your organization

1. In your existing GitHub App's settings, set the callback URL to your Moyai public URL followed by `/api/github/oauth/callback`. Set the post-installation setup URL to the same public URL followed by `/api/github/install/callback`. Leave **Request user authorization (OAuth) during installation** unchecked so GitHub uses the setup URL; Moyai requests authorization after that step.
2. As a Moyai administrator, open **Settings > Organization > GitHub > Configure existing GitHub App**. Enter your app's Client ID, client secret, and private key (the contents of the PEM file), then choose **Save credentials**.
3. If the app is already installed in your GitHub organization, Moyai detects it when you save credentials or refresh GitHub access. Otherwise, choose **Install GitHub App**. On GitHub, select the organization and choose **All repositories** or **Only select repositories**. Authorize the app if prompted so Moyai can verify the installation. If GitHub offers **Request** instead of **Install**, an organization owner must approve it.
4. Moyai returns you to **Settings > GitHub** and shows the connected organization. Choose **Connect another organization** to repeat the installation for another organization. Use **Update credentials** if you rotate the client secret or private key for the same app.

Moyai never creates a GitHub App. It verifies your existing app and saves its credentials encrypted in the existing database. The app needs Metadata read and Contents read, plus Contents write and Pull requests write if agents need to push and open pull requests. Basic checkout and publication work without webhooks. PR review events and optional issue monitoring use `/hooks/github`. The flow supports GitHub.com organizations, not personal repository installations or GitHub Enterprise Server.

Use the deployment's existing database, secure browser authentication, and public URL. Credentials are encrypted using the existing deployment session secret (or the existing proxy secret in proxy mode). In development with an in-memory store, connections last only as long as the server process. Use a GitHub organization owner or an account allowed by that organization's GitHub App installation policy.

## Link your GitHub account

In **Settings > GitHub**, click **Link account** and authorize on GitHub to have Moyai push and open pull requests as you. Back in Moyai, confirm your GitHub username and click **View repositories**. The list includes repositories both granted to the Moyai app in a connected organization and accessible to your GitHub user. When the requester has no usable GitHub account link, Moyai acts as the existing GitHub App and can access repositories granted to its active installations.

Describe a repository task in a session; there is no repository picker required to start. A simple checkout and README summary verifies runner network access, Git authentication, and Contents permissions. When the session finishes a turn, its header shows the GitHub checkout, branch, worktree status, last commit, and commits ahead of the locally known upstream or default branch. Click the indicator to refresh it. Paused sessions show Git status again after the workspace resumes.

After committing changes on a task branch, choose **Open PR** and review the proposed title and description. Moyai pushes the selected commit without force-pushing or including uncommitted changes, then opens a pull request ready for review against the repository's default branch as your linked GitHub user. Check **Create as draft** in the dialog to open a draft instead. The GitHub App must be installed on that repository with **Contents: Read and write** and **Pull requests: Read and write**, and your account must have write access. The pull request link appears in the session header.

The server and runner need network access to `api.github.com` and `github.com`. The Moyai image includes Git, Claude Code, and Codex. Opening a pull request from the session does not require the GitHub CLI (`gh`); a custom sandbox image can include it for agents that need the CLI.

Select **Disconnect** to remove the GitHub account link from Moyai. To revoke authorization on GitHub as well, use your GitHub account's application settings. To change the organization's repository grant or uninstall the app, use **Manage access** or the organization's **Settings → GitHub Apps**. Removing a grant does not erase source already cloned into a sandbox or retained in a checkpoint.

## Optional deployment overrides

Leave the Helm `github` values empty to configure your existing app in Settings. Existing deployments can retain these optional overrides:

| Environment variables | Helm values | Behavior |
| --- | --- | --- |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_ORGANIZATION` | `github.appId`, `github.appSlug`, `github.existingSecret`, `github.organization` | Legacy shared organization access. The PEM stays in the referenced Secret under `github.privateKeySecretKey`. |
| `GITHUB_USER_APP_CLIENT_ID`, `GITHUB_USER_APP_CLIENT_SECRET` | `github.userAppExistingSecret` | Use an existing OAuth client for per-user links. Register `/api/github/oauth/callback` at the deployment's public URL with that client. The Secret holds both keys. |

Restrict access to Moyai and grant the app only the repositories and permissions that unlinked sessions should be able to use. Those sessions share the installation's access; they do not inherit the requester's personal GitHub permissions. For legacy shared organization access, use `MOYAI_AUTH_MODE=proxy` and an organization-restricted identity proxy.

## Monitor GitHub issues (optional)

Monitoring is off by default. It records private assessments and review decisions. It does not assign issues, post comments, create sessions or open pull requests.

1. On the installed app, grant at least **Issues: Read** and **Pull requests: Read**, approve any permission changes, and subscribe to **Issues**. Set the webhook URL to your public Moyai URL plus `/hooks/github` and select JSON delivery.
2. Use the same webhook secret in GitHub and `GITHUB_WEBHOOK_SECRET`, even in development. In Helm set `hooks.githubWebhookSecretExistingSecret` to a Secret containing that key.
3. Open **Automations → GitHub issues** as a Moyai admin, choose a repository, and turn on **Monitor GitHub issues** in **Monitoring settings**. The list shows the repositories the connected app can read, so install the app on the ones you want first. Without a webhook secret the page says events are not set up and monitoring cannot be turned on.

GitHub delivers new events only. Moyai queues issue opens, edits, assignments, label changes, closures, reopens, transfers and deletions. Repeated deliveries and changes that do not affect eligibility or report content are ignored. If delivery fails before acceptance, request redelivery in GitHub. Use PostgreSQL for durable processing. Development memory storage loses records on restart.

The worker checks the active installation, current issue, assignees and open PR links or cross-references in the same repository. Closed, assigned, unavailable and already referenced reports are skipped, as are issues labeled `duplicate`, `invalid`, `wontfix` or `security`. A deterministic mock looks for reproduction details and returns `candidate` or `needs_info`. No model key is needed. An assessment is a snapshot. A PR linked later may not emit an issue event.

### Review issues in Moyai

Open **Automations → GitHub issues** as a Moyai admin. Choose a repository, then open **Monitoring settings**. Repositories with monitoring on are labeled in the list. Any Moyai admin can turn monitoring on for a repository the app can read, and all Moyai admins can see saved issue titles and decisions for monitored repositories, including private repositories. Use authenticated deployments for real repositories. Development mode grants admin access by default.

- **Monitor GitHub issues** starts off for every repository. Turning it on records new events. Turning it off ignores new events and blocks approvals. There is no backfill, so issues from before monitoring was on, or while it was off, are not recorded.
- **Eligible labels** accepts one label per line. A match on any listed label qualifies, ignoring case. Leave it empty to accept reports without labels. Excluded labels always win.
- **Wait before checks** delays assessment of new or materially changed reports by up to seven days. For example, set 30 minutes to give contributors time to claim a report. Cancel a waiting assessment to stop it.
- **Auto-approve investigations** defaults to off. Turning it on never approves existing candidates. Automatic decisions require a passing assessment under the same settings that accepted the event. A changed policy during the wait requires manual review for eligible reports.
- **Max concurrent tasks** stores a future task limit only. No tasks run as a result of these decisions.

Repositories are tracked by GitHub's permanent ID, so renames need no change. If the app loses access to a repository, it leaves the list, its queued issues are skipped as unavailable, and its history returns when access does.

Use **Refresh** to reload saved results. Follow an issue link to read the original report. **Approve** checks the current report text, eligibility and GitHub App access again. **Reject** declines a candidate, and **Cancel** withdraws an approval. These decisions use the Moyai admin identity and do not establish personal GitHub write permission. A material issue update replaces the previous assessment and decision. Candidates from older deployments without a report digest are rechecked before review.

### Inspect the queue in PostgreSQL

```sql
SELECT repository_id, issue_number, attempts, assessment->>'status' AS status, decision->>'status' AS decision,
       assessment->>'reason' AS reason, assessment->'openPullRequests' AS prs
FROM github_issues ORDER BY source_updated_at DESC LIMIT 20;
```

The database stores identifiers, fingerprints, the latest assessment (including the issue title) and the current decision with its actor and time. It omits the issue body. A missing assessment with a non-null `available_at` means pending or leased work. Failed lookups, including incomplete reference pages, retry up to five attempts. If assessment, decision and `available_at` are all null, check app access and GitHub availability. A new material change queues another evaluation.

GitHub timestamps have one-second precision. If an issue is edited twice within the same second and GitHub keeps serving the earlier text, Moyai refuses to assess text that does not match the latest delivery and retries. After five attempts the issue shows **Checks failed** until its next event, for example another edit. This fails closed, so older text is never approved, but an out-of-order pair of same-second events can need that extra event.

## Inbound triggers behind an identity proxy

Event providers do not have a browser identity. Expose only the hook paths you use outside interactive proxy authentication, and leave Moyai's request verification enabled.

- The [Slack workspace bot](../README.md#slack-workspace-bot) uses `/hooks/slack/events` and verifies Slack's signature with the signing secret saved in **Settings → Slack**. The separate `/hooks/slack` automation trigger uses `SLACK_SIGNING_SECRET` if enabled. Both check the original body, request timestamp, and signed URL-verification challenges.
- The generic `/hooks/webhook` automation trigger uses `MOYAI_WEBHOOK_SECRET`. Pass the secret as a bearer credential, not in a URL or browser code.
- `/hooks/github` verifies the GitHub App signature with `GITHUB_WEBHOOK_SECRET`.
