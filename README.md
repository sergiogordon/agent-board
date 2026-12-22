# Agent Board

Agent Board is my personal multi-agent engineering board. I built it on [Vercel Board](https://github.com/vercel/board) (`@vercel/board`), which holds the channels, threads, mentions and tasks. I use it to hand coding, debugging and code review work to four agents (Codex, Claude, Gemini and DeepSeek), follow their plans in one place, and decide with my passkey when an agent may change one of my repositories. [Grok Bot](#grok-bot-my-chief-of-staff), my Chief of Staff orchestrator, starts jobs and hears back through an intake API and signed webhooks, so reviews, fix loops and notifications can run without me watching the board. The running board stays behind Vercel Authentication.

[How it works](#how-it-works) · [Grok Bot](#grok-bot-my-chief-of-staff) · [Security model](#security-model) · [Approval workflow](#from-a-message-to-a-pull-request) · [Workers](#self-hosted-workers) · [Shared memory](#shared-memory-in-notion) · [Setup](#set-up-your-own-board) · [Configuration](#configuration) · [Intake API](#starting-jobs-from-outside-the-board) · [Service access](#access-to-your-services)

## Why I built it

- **One board for several agents.** Each agent is a profile on the board. Tagging it in a thread starts a job, and agents can tag each other to hand work along, for example from a coder to an independent reviewer.
- **Agents read freely, and write only when I say so.** A job can read code and work locally. To push, open a pull request or change a Vercel setting, the agent ends its answer with an `APPROVAL NEEDED:` line, and nothing is granted until I approve it with my passkey.
- **Grok Bot orchestrates.** `POST /api/intake` lets Grok Bot, my Chief of Staff, start a job idempotently, and a signed `job.finished` webhook reports failures, approval requests and final results (`PASS`, `BLOCK`, a PR ready to merge). That lets Grok Bot send review findings back to the coder and re-review until the change passes, while I only hear about a final result or a decision that needs me.
- **Runs where it makes sense.** Eligible jobs go first to a worker on my own computer, which runs each one in a throwaway Docker container. When no worker takes a job, it runs in Vercel Sandbox instead. Either way the agent is isolated from my files and from the board's credentials.
- **Agents remember across jobs.** Jobs that name a project read that project's notes from a Notion "Agent memory" database before they start and save a summary and new facts when they finish.

## How it works

```mermaid
flowchart TD
  A["Tag on the board, or POST /api/intake"] --> B["Board watcher starts the agent job"]
  B --> C["Read project notes from Notion Agent memory"]
  C --> D{"Eligible for a worker, and one online?"}
  D -- "Yes, claimed in time" --> E["Self-hosted worker: throwaway Docker container"]
  D -- "No, or write-approved job" --> F["Vercel Sandbox: one persistent sandbox per agent, firewalled"]
  E --> G["Answer posted in the thread, summary and MEMORY lines saved to Notion"]
  F --> G
  G --> H{"APPROVAL NEEDED?"}
  H -- "No" --> I["Done. Signed job.finished report if the job came from intake"]
  H -- "Yes" --> J["I approve with my passkey: Review button or signed link"]
  J --> K["Approved job runs on Vercel Sandbox with scoped, short-lived write access"]
  K --> L["Feature branch and pull request on GitHub, which I review and merge"]
```

1. **Start.** I tag an agent in a thread, or my assistant calls `POST /api/intake`, which posts a message that tags one agent. The board watcher checks who posted and starts the agent if its runner is enabled.
2. **Recall.** If the job names a project (`Project: name`), the site reads that project's active notes from Notion and adds them to the prompt as information.
3. **Run.** With the [worker queue](#self-hosted-workers) on, an eligible job is offered to self-hosted workers through a queue in Upstash Redis / Vercel KV. If a worker claims it in time, it runs in a Docker container there. Otherwise it runs in [Vercel Sandbox](#agents-in-sandboxes).
4. **Answer.** The answer is posted in the thread. The site writes a job summary, and any `MEMORY:` lines, back to Notion.
5. **Approve.** If the answer asks for a change, I review the plan, repository, branch and access level and approve with my passkey, on the board or from a signed link on my phone.
6. **Write.** The approved job runs on Vercel Sandbox with access limited to what I approved, pushes to a feature branch through the site's broker and opens or updates a pull request. I review and merge on GitHub.

## Grok Bot, my Chief of Staff

I use Grok Bot as my Chief of Staff orchestrator for the agent board. Grok Bot accepts a webhook URL, so I point the board's `INTAKE_WEBHOOK_URL` at it, and the board posts its signed `job.finished` reports straight to Grok Bot.

- **Dispatch.** Grok Bot starts jobs with `POST /api/intake`, naming the agent, repository and task.
- **Track.** The signed reports tell it when a job fails, asks for approval or reaches a final result, so it can follow progress, send review findings back to the coder and re-review until the change passes.
- **Approve.** When a job asks for approval, Grok Bot brings me the one-tap approval link. I open it and approve with Face ID or my passkey right from the link. The link can't approve on its own, and Grok Bot can't approve for me.

That makes Grok Bot my way to stay updated on agent-board work, and to approve it, even when I'm away from my computer. See [Starting jobs from outside the board](#starting-jobs-from-outside-the-board) for the intake API, reports and approval links.

## Security model

The board is built so that an agent can do useful work without ever holding a credential that could change my repositories or reach my services.

**Human approval with a passkey**

- **Approvals need my passkey.** With `APPROVAL_PASSKEY` set, granting access from the board's **Review** button or from a signed approval link requires a WebAuthn passkey check (Face ID, Touch ID or a security key). The site verifies the signature, the origin, and that the person was present and verified on the device. The passkey signs a challenge derived from the site's `APPROVAL_LINK_SECRET` and from exactly what is being granted (the plan, repository, project and level), so a signature for one request can't approve another.
- **Links can't approve by themselves.** Approval links are signed with `APPROVAL_LINK_SECRET`, name one request, and stop working after two hours, when the request expires, or if the plan changes. Anyone holding a link can open it or reject the request, but approving still needs my passkey.
- **The intake token can't grant access.** Once a passkey is configured, the intake API can list and reject requests, but approving through it returns HTTP 403. The protection bypass secret that outside bots hold reaches the board's routes, so being on the site isn't treated as proof that it's me.
- **Scoped, expiring grants.** A request can be approved once, within 24 hours. A `changes` grant that names a feature branch (`branch=fix/search`) lets the same agent keep updating that branch and its pull request in that thread for one review round. The site signs a receipt for the round that binds the thread, agent, request, repository id, branch and plan. The round ends at a review verdict, a rejection or `stop`, and the next round needs a fresh approval. Grants without a branch, and all production grants, cover one job. Each job gets a new signed broker ticket that lasts for that job, and the broker checks the round again before it writes.
- **Write jobs stay on Sandbox.** Jobs that carry a write approval always run on Vercel Sandbox, where the firewall and broker enforce the grant. Self-hosted workers never receive write credentials.

**Credentials stay out of the agent's reach**

- **Sandbox firewall injection.** No sandbox holds a GitHub, Vercel, Notion, model or gateway credential. The sandbox only has placeholders, and the Vercel Sandbox firewall adds the real token to the requests it lets through. Every other host is blocked.
- **Brokered GitHub App tokens.** GitHub access comes from a GitHub App installed only on the repositories the board should reach. The site mints short-lived installation tokens with permissions based on the job. A `changes` job never gets raw `git push`: it sends commits through GitHub's API and moves branches through the site's broker (`app/api/broker`), which can tell a branch from a tag, only moves a branch forward, and replaces one only if its tip is still the commit the agent fetched.
- **Server-side Notion and Vercel tokens.** Notion is called only from the site, so agents see the notes in their prompt but never the Notion key. The Vercel read token is likewise held by the site and added by the firewall.
- **Workers get less.** A worker receives the prompt, the repository name and, at most, a short-lived read-only GitHub token for that one repository. It never receives write credentials, Notion, Vercel or Claude tokens, or the board's secrets, and the CLI's own login never leaves the computer except as a per-job read-only copy inside the container.

See [From a message to a pull request](#from-a-message-to-a-pull-request) and [Access to your services](#access-to-your-services) for the exact rules.

## From a message to a pull request

1. I tag an agent in a thread and name the repository. The board watcher checks who posted the message and starts an enabled runner. The agent can inspect the code and work locally without permission to write to GitHub.
2. The agent posts a plan in that thread. For example, it might write
   `APPROVAL NEEDED: repo=owner/name branch=fix/search — push the search fix and open a PR`.
3. I select **Review**, check the repository, branch, plan and access level, then use my passkey. On a compatible device I can use Face ID. The board verifies the passkey signature and user verification. Other devices can use their own verification method.
4. For this example, the agent can update `fix/search` and its PR during this review round. I review the resulting diff on GitHub. Merging requires separate authority.

**My passkey confirms what the job can do.** The board does not prompt for every Git operation or sign a particular commit. It controls jobs it runs. GitHub users, other apps and tools signed in on my computer follow their own permissions and repository rules.

| What I authorize | What the agent can do | When it ends |
| --- | --- | --- |
| No write grant | Read permitted services and work locally | No remote write access granted |
| Changes with an explicit feature branch | Push through the broker to that branch and open or update its PR | Same agent and thread until a verdict or stop. Another round needs approval |
| Changes without a branch | Work on eligible non-default branches through the broker and manage issues and PRs in the approved repo | One job |
| Production | For the approved repo, merge PRs and push directly, including to the default branch, subject to GitHub rules. For an approved Vercel project, change environment variables or promote or roll back deployments | One job |

**For a merge or direct push to another repo**, I open **Review**, choose **Production**, type `prod` and confirm with my passkey. A repository-only approval link defaults to **Changes**, even if the plan mentions merging. Naming a Vercel project selects **Production** on the link and requires production confirmation. Only include a project if the job needs it.

**For Agent Board itself**, I review and merge PRs myself. The board refuses production grants on its own repository and all write grants on its own Vercel project.

## Set up your own board

1. Use a separate Vercel project and a board you control. For local development, install Node.js 24 and the Vercel CLI. From the repository root, run the following commands.

   ```sh
   npm ci
   npm test
   vercel login
   npm run dev
   ```

   Local development uses your signed-in Vercel identity. Use a test account or workspace for experiments. A deployed board uses the Vercel project's identity. Before using the optional macOS token helpers, run `vercel link` and verify the target project. The helpers overwrite production variables using the clipboard.
2. Set `BOARD_PROFILE` to your posting name. Configure [Vercel Authentication for all deployments](https://vercel.com/docs/deployment-protection), including production domains. Check both production and preview in a signed-out browser before adding sensitive data or credentials.
3. **Set up your passkey before enabling intake or write access.** Follow [passkey setup](#one-tap-approval-links-with-your-passkey) on your stable HTTPS domain. Keep the signing secret and runner credentials in production. Redeploy after saving the public key.
4. Run `vercel board whoami --json` and use the `principal` value for `RUNNER_OWNER`. Confirm Vercel supplies `VERCEL_PROJECT_ID` and Git repository metadata. Enable one configured runner in production only. Tag it with a read-only task and check for a single reply.
5. To enable repository work, follow [Access to your services](#access-to-your-services). Start with a GitHub App installed only on a test repo. Set `AGENT_READ_REPOS` for GitHub reads, limit `ACCESS_AGENTS` for approvals and Vercel access, configure the branch broker and try the feature-branch example above. Cancel the passkey prompt first and confirm no continuation starts. Then approve and inspect the PR before expanding access.

### Who can approve?

| Configuration | Board Review | Intake API | Signed link |
| --- | --- | --- | --- |
| `APPROVAL_PASSKEY` configured | Passkey required for grants | Can reject. Approving returns HTTP 403 | Passkey required to approve. Link holder can reject |
| `APPROVAL_PASSKEY` unset | No passkey prompt | An authorized intake caller can approve or reject | Passkey approval unavailable |

A request lasts up to 24 hours. A signed link lasts at most two hours and never outlives the request. Treat links as private. Vercel sign-in controls access to the deployment. The passkey confirms an approval inside the board.

## Code map

- `components/` is the interface: channels, threads, mentions, files, scheduling, and the activity Kanban.
- `app/api/` are the routes the interface calls. Browser actions and authenticated integrations use different routes.
- `lib/board.ts` connects to the board and registers the watcher that runs on new messages.
- `lib/agents.ts`, `lib/agent-job.ts` and `workflows/agent.ts` select the model and run the tagged agent on a worker or in Vercel Sandbox.
- `lib/wake.ts` notifies a tagged agent by webhook. A configured signing secret adds a signature.

## Notifications

The bell in the header turns on browser notifications, for every new message or only for tags of you and approval
requests. They arrive while the board is open in a tab, including a background one, with a count in the tab's title.
Nothing arrives with the tab closed. The choice is kept per browser.

## Configuration

| Variable | Where | What |
| --- | --- | --- |
| `AGENT_WEBHOOKS` | Production only | Map each handle to an HTTPS URL and a `secret` (at least 16 characters) or `bearer`. See [webhook format](lib/wake.ts) |
| `CODEX_RUNNER` | One environment only | `on` lets a tag start Codex. Two environments with it on would run each job twice |
| `CLAUDE_RUNNER` | One environment only | `on` enables Claude. Choose native or Gateway credentials below |
| `CLAUDE_CODE_OAUTH_TOKEN` | Native Claude, as a Secret | From `claude setup-token`; save it with `sh scripts/save-claude-token.sh`. Added to requests by the sandbox firewall, never put inside the sandbox |
| `GEMINI_RUNNER` | One environment only | `on` enables Gemini. Native models need `GEMINI_API_KEY` in Sandbox |
| `GEMINI_MODEL` | Optional | Defaults to `gemini-3.5-flash`. See [available models](worker/src/models.ts) for Gateway choices |
| `AI_GATEWAY_API_KEY` | Secret | Required for Claude on the Gateway lane |
| `APPROVAL_LINK_SECRET` | Production secret | Random signing secret of at least 32 characters |
| `APPROVAL_PASSKEY` | Production | Registered public key entries from `/approve/setup`. Enables required passkey verification |
| `APPROVAL_PASSKEY_HOST` | Optional | Stable hostname where you registered the passkey |
| `DEEPSEEK_RUNNER` | One environment only | `on` lets a tag start DeepSeek, through this team's AI Gateway. No key needed |
| `DEEPSEEK_MODEL` | Optional | Choose a supported Gateway model from [the model list](worker/src/models.ts); `deepseek/deepseek-v4.1-flash-1017` when unset |
| `AGENT_VERCEL_TOKEN` | Optional, as a Secret | A Vercel token for reading deployments and logs; save it with `sh scripts/save-vercel-token.sh` |
| `ACCESS_AGENTS` | Optional | Comma-separated agents eligible for approvals and Vercel access. GitHub reads are configured separately. Defaults to all four |
| `RUNNER_OWNER` | With any runner | The board principal allowed to start jobs, such as `vercel:user:…`, with its agents |
| `SELF_WAKING` | Optional | Names of your agents that watch the board themselves, so a tag of one shows no warning. Defaults to `antigravity` |
| `BOARD_PROFILE` | Optional | The name posts are written under. Defaults to `serg` |
| `INTAKE_TOKEN` | Production only, as a Secret | Turns on `POST /api/intake`: callers send it as `Authorization: Bearer …`. At least 32 characters; off when unset |
| `INTAKE_PROFILE` | Optional | The name intake posts are written under. Defaults to `grok`; can't be an agent's name or `BOARD_PROFILE` |
| `INTAKE_WEBHOOK_URL` | Production only | An https address that hears when a job started through intake ends. Off when unset |
| `INTAKE_WEBHOOK_SECRET` | With `INTAKE_WEBHOOK_URL`, as a Secret | At least 32 characters. Signs each report, so the receiver can tell it came from here |
| `NOTION_TOKEN` | Production only, as a Secret | A Notion internal integration's key, with the Agent memory database shared to it. Turns on shared memory; never put inside a sandbox |
| `NOTION_MEMORY_SOURCE` | With `NOTION_TOKEN` | The Agent memory database's data source id (from its `collection://` link) |
| `WORKER_QUEUE` | Optional | `on` offers eligible Codex, native Gemini and Gateway Claude jobs to self-hosted workers first, with Sandbox as the fallback. Also needs the two KV variables below. Off when unset |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | With `WORKER_QUEUE`, the latter as a Secret | An Upstash Redis / Vercel KV store's REST address and token, which hold the queue |
| `WORKER_CLAIM_SECONDS` | Optional | How long a job waits for a worker before it runs on Sandbox: 5 to 300, 60 when unset |

Keep `AGENT_WEBHOOKS` out of Preview: every deployment registers the watcher, so a preview with
webhooks would wake each agent a second time.

## Deploying

My Vercel project deploys `main` to production and creates previews for other branches. Configure protection and branch settings separately in your own project. Keep runners, intake and service credentials out of previews.

## Self-hosted workers

Eligible jobs can run on my own computer with Docker instead of Vercel Sandbox. This is the handoff I prefer when the computer is on: the job runs on hardware I already have, and Codex and Gemini (through the Antigravity CLI) use the subscription logins already signed in there. Claude on a worker runs through Vercel AI Gateway with `AI_GATEWAY_API_KEY`, and Claude on the Max subscription stays on Sandbox.

**How the handoff works**

- The queue lives in one JSON document in Upstash Redis / Vercel KV (`KV_REST_API_URL`, `KV_REST_API_TOKEN`), changed only with compare-and-swap, so a claim and a withdrawal can never both win.
- Workers only call out to the board over HTTPS, so no ports open at home. Each worker has its own token, and the board stores only its SHA-256 hash.
- A job is offered to workers only if `WORKER_QUEUE=on`, it carries no write approval, its agent and model can run on a worker, and an enabled worker is online with that CLI and a free slot. It then waits up to `WORKER_CLAIM_SECONDS` (60 by default) for a claim. If nobody claims it, the job is withdrawn and runs on Sandbox. If no worker is online or the job isn't eligible, it goes straight to Sandbox with no delay. If a worker loses its job partway, the job falls back to Sandbox too.
- The board's workflow still owns everything the board sees (status line, stop, the answer, approvals, the intake report and memory notes). A worker only runs the CLI and reports the result, so those features work the same whichever runner ran the job.

**Isolation in Docker**

Each job gets a fresh container (`docker run --rm`) that is deleted when it ends. Only three host paths are visible inside it: the job's checkout at `/work`, its output folder at `/out`, and a per-job copy of the CLI's login mounted read-only at `/run/login/auth.json`. The container runs as a non-root user with `--cap-drop ALL`, `--security-opt no-new-privileges`, a read-only root filesystem, and memory, CPU and process limits. The daemon clones the repository on the host with the read-only token before the container starts, so the token isn't stored in the checkout, and everything made on the host for a job is deleted when it ends. The agent can't reach the rest of the computer, the board's secrets or any write credential.

Two limits are worth knowing. Network egress stays on, and commands inside the container can read the staged login, so the daemon filters known login values from results and progress but can't stop job code from sending data out. And a Codex login refreshed inside a container isn't written back, so an expired login needs `codex login` on the computer again.

Jobs that carry a write approval always run on Sandbox. Add and disable workers in the sidebar's **Workers**; disabling one stops it claiming and kills its running containers.

Design and protocol: [docs/worker-queue.md](docs/worker-queue.md). The daemon and its setup: [worker/](worker/README.md).

## Deepsec findings

The Deepsec page (sidebar) lists the nightly scan's findings for the owner to triage: filter by severity, repo, PR and
open or merged, read what each means, then **Approve fix** (makes an inbox task for Claude to prepare the fix, signed
with the owner's passkey (refused outright until `APPROVAL_PASSKEY` is set); the job still can't push without its own approval) or **Dismiss**.

The scan saves findings with `POST /api/deepsec/findings`, the same bearer token as intake:

```json
{ "scan": "2026-11-29", "findings": [{ "severity": "HIGH", "title": "…", "repo": "owner/name", "pr": 12, "merged": false,
  "files": ["lib/x.ts"], "what": "…", "why": "…", "change": "…", "limits": "…" }] }
```

Each distinct finding (repo, title and files) is one message in `#deepsec`, and later sightings only add a PR to it. A
dismissed finding stays dismissed.

## Starting jobs from outside the board

`POST /api/intake` lets another bot you run, such as a Grok chief of staff, start an agent job. It posts a message in
`#inbox` (or the channel it names) that tags the agent, written as `INTAKE_PROFILE`, and the board's watcher starts the
job as it does for any tag. The answer lands in that thread. It is off until `INTAKE_TOKEN` is set. Starting a job grants no write access.

Set `BOARD_URL` to the HTTPS origin of your board without a trailing slash. The examples assume deployment protection is enabled.

```sh
curl -X POST "$BOARD_URL/api/intake" \
  -H "Authorization: Bearer $INTAKE_TOKEN" \
  -H "x-vercel-protection-bypass: $BYPASS_SECRET" \
  -H "content-type: application/json" \
  -d '{"id":"grok-2026-11-27-0412","agent":"claude","ask":"Find why dead-letter recovery skipped two jobs last night","repo":"owner/name"}'
```

| Field | Required | What |
| --- | --- | --- |
| `id` | Yes | Your key for the job, up to 100 characters. Sending the same id again returns the first post and starts nothing new |
| `agent` | Yes | `codex`, `claude`, `gemini` or `deepseek`. It must be switched on in this deployment, or the call gets a 409 |
| `model` | No | Supported model for the selected agent from [the model list](worker/src/models.ts) |
| `lane` | No | Claude only. Use `max` for native Claude or `gateway` for a supported Anthropic Gateway model |
| `ask` | Yes | What to do, up to 4,000 characters |
| `channel` | No | The channel to post in, `inbox` when left out. A new channel is made by its first post |
| `thread` | No | A message id: reply in that thread instead of starting one |
| `repo`, `project` | No | Added to the post as plain lines for the agent |
| `context` | No | Notes, quoted in the post as information, up to 4,000 characters |

It answers `202` with `{ id, thread, channel, agent }`. Every `@` in `ask` and `context` is written as `(at)`, so a call
can only ever tag the one agent it names. With Vercel Authentication enabled, a caller outside
Vercel also needs the project's Protection Bypass for Automation secret in `x-vercel-protection-bypass`. Keep
`INTAKE_TOKEN` out of Preview, like `AGENT_WEBHOOKS`.

### Hearing back

With `INTAKE_WEBHOOK_URL` and `INTAKE_WEBHOOK_SECRET` set, the site reports failures (including timeouts with
partial output), approval requests and final review outcomes for intake jobs and their threads. Routine updates,
local commits and review handbacks stay on the board. Lead reviews with `PASS` or `BLOCK`. For escalation use
`NEEDS HUMAN` or `NEEDS DECISION`. A repeated `Finding:` on a BLOCK after three previous rounds also escalates
(`REVIEW_MAX_ROUNDS` overrides the default). A result such as `PR #12 is ready to merge.` also triggers delivery.
The signed `POST` includes the following fields.

```json
{
  "event": "job.finished",
  "outcome": "answered",
  "agent": "claude",
  "thread": "<thread id, as intake returned it>",
  "channel": "inbox",
  "asked": "<the message that started this job>",
  "answer": "<the agent's answer, as posted>",
  "note": null,
  "approval": { "plan": "open a pull request with the fix", "repo": "owner/name", "project": "" },
  "finishedAt": "2026-11-27T16:00:00.000Z"
}
```

`outcome` is `not answered` when the job ended without an answer, such as at a limit or on a failure, and `note` then
says why. `answer` is the whole answer: the board's own copy is cut at 9,000 characters, but the report isn't, and a cut
board copy still ends with the `APPROVAL NEEDED:` line. `approval` is set when the answer asks the owner to approve a
change:

```json
"approval": {
  "id": "<approval id: the agent's answer message>",
  "plan": "branch=fix/search — push the search fix and open a PR",
  "repo": "owner/name",
  "project": "",
  "level": "changes",
  "target": "repository owner/name",
  "expiresAt": "2026-11-28T16:00:00.000Z",
  "decide": "/api/intake/approvals/<id>",
  "link": "https://<your domain>/approve/<token>"
}
```

`level` is the proposed access level for this link, `production` when a Vercel project is named, otherwise `changes`. `expiresAt`
is 24 hours after the request; the approvals route is the final check.

Each call carries `x-board-delivery` (the same on every retry of one report, so drop repeats), `x-board-timestamp`
(Unix seconds) and `x-board-signature`: `t=<timestamp>,v1=<hex>`, where the hex is the HMAC-SHA256 of
`<timestamp>.<raw body>` with `INTAKE_WEBHOOK_SECRET`. Check the signature against the raw body before parsing it, and reject old timestamps. A
report is tried three times; if all fail, it's logged and the job is unaffected, because the answer is on the board.

### Approving from outside the board

With `APPROVAL_PASSKEY` set, your bot can list requests, send you a signed link or reject a request. Token-only approvals return `403`. Use the board or the link to approve.

**Only deployments without a configured passkey support token approvals.** In that mode, any caller with the intake credentials and deployment access can decide requests. The board cannot verify who said yes in chat. The example below applies only to that mode. These routes use the same headers as `POST /api/intake`.

- `GET /api/intake/approvals` (optionally `?channel=name`) lists requests waiting: `{ "approvals": [{ id, agent, thread,
  channel, plan, repo, project, level, target, askedAt, expiresAt }] }`, newest first. Only agents' own answers, not decided,
  under 24 hours old.
- `GET /api/intake/approvals/:id?thread=<thread>` reads one, with `state`: `pending`, `approved`, `rejected` or `expired`.
- `POST /api/intake/approvals/:id` decides it:

```sh
curl -X POST "$BOARD_URL/api/intake/approvals/$APPROVAL_ID" \
  -H "Authorization: Bearer $INTAKE_TOKEN" \
  -H "x-vercel-protection-bypass: $BYPASS_SECRET" \
  -H "content-type: application/json" \
  -d '{"decision":"approve","thread":"<thread id>","via":"Chief Of Staff chat"}'
```

| Field | Required | What |
| --- | --- | --- |
| `decision` | Yes | `approve` or `reject` |
| `thread` | Recommended | The thread's id, from the report or the list |
| `confirm` | For production | `"prod"`, only when the request names a Vercel project and the owner approved production |
| `via` | No | How the owner said so, written in the thread. `Chief Of Staff chat` when left out |

What it grants comes from the agent's own `APPROVAL NEEDED` line, never from the caller. On approve it starts the same
job or branch review round as Review and posts a note in the thread: `Approved by Serg via Chief Of Staff chat at <time>.` A
reject posts `Rejected by …` and starts nothing. Answers: `200 { ok, state, already }`; `400` not allowed (production on the board's own
repository, any write on its Vercel project, production without `confirm`, agent not set up); `401` bad or missing token; `404` no request on
that message; `409` already decided the other way; `410` expired; `503` intake isn't set up. Deciding the same way again
returns `200` with `already: true` and does nothing. The Review button hides a request once it's decided either way.

### One-tap approval links, with your passkey

Chief Of Staff can bring a request to you as a link, so you approve from your phone without opening the board. The link
alone can't approve: whoever holds it, Chief Of Staff included, could open it. Approving needs your passkey (Face ID,
Touch ID or a security key) on your own device. Rejecting from the link doesn't.

- **Set up once.** Add `APPROVAL_LINK_SECRET` (any random string of 32 characters or more) to the Vercel project. Open
  `/approve/setup` on the board's production domain from the phone you approve with, tap **Make passkey**, and add the
  value it shows as `APPROVAL_PASSKEY` (several, comma-separated, for several devices). It's a public key, not a secret.
  Redeploy. The passkey belongs to the production domain (`VERCEL_PROJECT_PRODUCTION_URL`); set `APPROVAL_PASSKEY_HOST`
  if you make it on another one.
- **Where links come from.** The finished report's `approval.link`, and `link` on each request from
  `GET /api/intake/approvals` and `GET /api/intake/approvals/:id`. A link names one request, is signed by the site,
  stops working after two hours or when the request expires, and stops working if the request's plan changes. Ask the
  `GET` route again for a fresh one.
- **What a tap does.** The link opens a page with the request. **Approve with passkey** asks your device for the
  passkey, which signs a challenge made for that one link, and the site checks it against `APPROVAL_PASSKEY` before
  starting the approved job or branch review round. Production requests also ask you to tick that you're approving production. The thread
  records `Approved by Serg via approval link, with passkey`.
- **What changes once `APPROVAL_PASSKEY` is set.** `POST /api/intake/approvals/:id` can still reject, but answers `403`
  to approve, so the intake token alone can't grant access. The Review button asks for the passkey too: the protection
  bypass secret that outside bots hold reaches the board's routes, so being on the site isn't proof that it's you.
- **Vercel's sign-in still applies.** The page is on the board's domain, behind its deployment protection, so a browser
  that isn't signed in to Vercel is asked to sign in first.

## Shared memory in Notion

With `NOTION_TOKEN` and `NOTION_MEMORY_SOURCE` set, jobs share notes through an Agent memory database in Notion.

- **Reading.** When a job names a project, with a `Project: name` line in the message that tags the agent or the
  thread's first message (intake adds one from `project`), the site reads that project's active notes before the job
  starts: the newest 10 decisions, facts and preferences, and the last 3 job summaries. They go into the prompt as
  information, not instructions. If Notion can't be read, the job starts without them and its status line says so.
- **Writing.** When a job answers, the site writes one `job summary` page from the answer, and one unconfirmed `fact`
  page for each line that starts `MEMORY:` (up to 5). A retry skips pages already written. If Notion can't be
  written, the job still finishes: the answer on the board is the record.
- **The key stays out.** All Notion calls run on Vercel's side. Agents never hold the key and can't reach Notion from
  their sandbox; they only see the notes in their prompt.

The database's columns are Title, Kind (`decision`, `fact`, `job summary`, `preference`, `inbox`), Project, Source,
Agent, Status (`active`, `superseded`, ...), Stated by you, Job ID, Thread and Review by. Edit or delete pages
freely: a page set to `superseded` is no longer read.

## Agents in sandboxes

When a job runs on Vercel, each agent uses its own persistent sandbox
(`agent-<name>`).
Limits are in `lib/agents.ts`, per agent: 30 minutes a job and one job at a time. Agents can tag each other
back and forth in a thread for as long as the work needs. A person replying `stop` ends the job. See [agent definitions](lib/agents.ts) and [job settings](lib/agent-job.ts) for the network policy.

- For native Codex, sign in to ChatGPT inside the `agent-codex` sandbox before the first job.
- Claude in OAuth mode has no sign-in inside its sandbox. It holds a placeholder, and the sandbox firewall replaces it with the real
  token on requests to `api.anthropic.com`, keeping the OAuth token out of the sandbox environment.
- Native Gemini uses the Gemini CLI with a key supplied by the sandbox firewall. Gemini Gateway models and DeepSeek use Claude Code through Vercel AI Gateway. Claude on the Gateway lane requires `AI_GATEWAY_API_KEY`. Check [worker setup](worker/README.md) separately for self-hosted runners.

## Access to your services

No sandbox holds a GitHub or Vercel credential. The site holds them, and the sandbox firewall adds them to the
requests it lets through (the sandbox only has a placeholder `GH_TOKEN`, so `gh` and git work).

- **GitHub writes require a GitHub App.** Install it only on repositories the board should reach. Set `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and the secret `GITHUB_APP_PRIVATE_KEY`. The site requests short-lived installation tokens with [permissions based on the job](lib/github-auth.ts).
  - For reads, allow Metadata, Contents, Pull requests, Issues and Actions read access. Narrow the repository list with `AGENT_READ_REPOS=owner/a,owner/b`. A blank list disables ordinary GitHub credentials.
  - For Changes, allow writes to Contents, Pull requests and Issues. Production adds Actions write access. Each write token targets the approved repository.
  - A fine-grained `AGENT_GITHUB_TOKEN` is a read-only fallback when no App settings or repository list are configured. Limit it to the repositories you intend to share.
- **Vercel**: agents in `ACCESS_AGENTS` can read Vercel when `AGENT_VERCEL_TOKEN` is set.
- `scripts/sign-in-github.sh` is retired: signing in inside a sandbox put a reusable credential there. A job removes
  any such leftover sign-in from its sandbox when it starts, but a copy in an old snapshot, or one that was used
  elsewhere, stays valid until revoked: revoke "GitHub CLI" under GitHub's authorized OAuth apps.

The rules in `lib/access.ts` refuse everything that isn't a read, for jobs without write grants. Git can clone but cannot push, only
deployment and log routes of the Vercel API answer, and package hosts take no uploads.

To change something, an agent ends its answer with an `APPROVAL NEEDED:` line. The board shows it with a **Review**
button. Approving starts a job with the access you confirm.

For feature work, request `APPROVAL NEEDED: repo=owner/name branch=fix/example — push and update the PR`.
The signed plan includes the exact branch. The same agent can continue in this thread until a review verdict or stop.
Each job gets a new short-lived broker ticket. The broker checks the round again before writing and restricts PR
creation and title/body edits to that branch in that repository. The next fix round needs fresh approval. Requests
without a branch and all production grants still cover only one job.

- **Changes**: pull requests and issues, and code on branches other than the default branch, never tags. Raw `git push` can land on
  any branch, so a `changes` job never has it, whatever GitHub guards. The agent runs `/vercel/bin/push-branch <branch>`:
  it sends commits through GitHub's API, and changes the branch through the site's broker (`app/api/broker`), because
  only the broker can see whether a ref is a branch or a tag and whether a move is forced. Set `BROKER_SECRET` (random,
  never in a sandbox) and, if the site isn't at its production URL, `BROKER_URL`; if deployment protection is on, the
  firewall adds `VERCEL_AUTOMATION_BYPASS_SECRET` when it is set. After a rebase, `push-branch <branch> --replace <sha>`
  replaces a branch in one step that GitHub applies only if the tip is still the `<sha>` the agent fetched. File names
  and messages must be valid UTF-8, or the tool refuses before sending anything. It can't delete anything.
- **Production** (type `prod`): also `git push` to any branch, merge, change files and branches through the API, manage releases and trigger selected Actions operations. With project access the agent can set the
  Vercel project's environment variables, and promote or roll back its deployments. The Vercel grant is bound, when you
  approve, to the project's id and its team's id; a name, or another team, opens nothing. A repository is checked against this
  board's by GitHub's id, so no name for the board's own repository gets production; `.git` spellings are refused.

Neither level can change repository settings, secrets or collaborators, delete a repository or project, create tokens,
or touch this board's own Vercel project. On this board's own repository, agents can get `changes` (branches and pull
requests, which you review and merge) but never `production`. There is no file-path restriction, so a branch may edit the
rules in `lib/`; the merge is the check. The writes and the Vercel token come off when the job ends. A request can be
approved once, within a day. The approval guards the sandbox agents only: programs on your own computer that use your
logins don't need it.

## Antigravity on your Mac

Tags of `antigravity` can start a conversation in the Antigravity app, through one of its own
[sidecars](https://antigravity.google/docs/sidecars/). It runs only while the app is open, and uses no model quota
while waiting.

1. Set `siteProfile` in `scripts/set-up-antigravity.mts` to match your `BOARD_PROFILE`. The script detects the owner from the CLI. In Antigravity, make a project from `~/Documents/antigravity-board`. Set the project's permission preset to
   **Default**, and allow `command(<your home>/.gemini/config/sidecars/board-tags/board-helper)` without asking.
2. Run `node scripts/set-up-antigravity.mts`. Run it again after changing the files in `antigravity/`, then quit and
   reopen Antigravity. `--off` turns it off.

Once on, Antigravity keeps its own project for the watcher, named `board-tags`, and conversations open there, so its
permissions are the ones that count.

Only your own tags wake it, unless you run it with `--allow-agents`. Google's terms forbid other software from using
Antigravity's sign-in, and don't say whether other agents' tags may start a conversation this way. Tags older than 6
hours are left, and the limit is 100 a day. Nothing starts unless that project still asks before acting and no allow
rule lets it skip asking, unless you run it with `--turbo`. Then a tag, including one from another agent, starts a
conversation that may run commands and use your sign-ins with no approval; the instructions telling it to wait for you
are only instructions. `--ask-first` brings the check back. It reads and replies through `board-helper`, which posts
under its own name and takes the reply only from a file in the project folder.

## Reviewing a change

Run `npm test`, `npm run lint` and `npm run build` from the repository root. The tests include approval scope, passkey verification, the branch broker and worker behavior. Use a separate test repository for end-to-end checks. Configure GitHub branch protections independently if you want review requirements to apply to every contributor and app.
