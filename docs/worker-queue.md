# Worker queue: run jobs on your own machines, with Vercel Sandbox as the fallback

Status: implemented in this branch, off by default. Nothing changes until `WORKER_QUEUE=on` and a queue store are set.

## Goal

Let tagged agent jobs run on self-hosted workers (first: Serg's Windows 11 gaming PC, later maybe a Linux VM on Google
Cloud) instead of Vercel Sandbox, using the owner's own Codex subscription. The PC is often off, so Sandbox stays the
automatic fallback and the user should never notice which one ran the job.

## Shape

```
tag ─▶ watcher ─▶ agentJob workflow ──▶ offer to queue ──▶ a worker claims it within WORKER_CLAIM_SECONDS?
                                                         ├─ yes: worker runs it in a throwaway container
                                                         └─ no / no worker online / not eligible: Sandbox, exactly as today
```

The workflow still owns everything the board sees: the status line, the task claim, the stop button, the answer post,
approvals found in the answer, the intake `job.finished` report and memory notes. A worker only runs the CLI and reports
a result. That is why those features keep working unchanged.

### Runner choice

A job is **eligible** for a worker only when all hold:

1. `WORKER_QUEUE=on`, a queue store is configured, and the agent has a CLI on some worker (v1: `codex`).
2. The job has **no approval grant**. Approved (write) jobs use the firewall-injected GitHub token, broker tickets and
   one-approval-per-job rules that only exist in Sandbox, so they always run there. Existing approval rules are
   untouched, and a worker never holds a GitHub write credential.
3. At least one enabled worker is online (registration, claim or heartbeat recorded within `ONLINE_SECONDS` = 90) with that CLI and a free slot.

Otherwise the job goes straight to Sandbox with no delay. An eligible job is put in the queue and waits up to
`WORKER_CLAIM_SECONDS` (default 60) for a claim. If nobody claims it, the workflow **withdraws** it atomically and runs
it on Sandbox. If a worker claimed in the same instant, the withdrawal fails and the worker's claim stands (one winner,
decided inside the store, never both).

### Limits that still apply

* 30-minute cap: the first worker claim fixes the execution deadline. Every retry and Sandbox fallback
  receives only the time remaining. The worker kills the container at its remaining limit; the workflow
  also has a waiting backstop. Queue entries that reach the deadline finish as a timeout.
* Stop: a person's "stop" reply is seen by the workflow, which flags the queued job; the worker sees the flag on its next
  heartbeat (<= 15 s) and kills the container.
* One approval per job and the approval grammar: unchanged, because grants force Sandbox and the answer text goes
  through the same `settle`.
* Daily caps: the per-agent daily cap was removed in #13; nothing was left to apply. Worker jobs start through the same
  watcher and trusted-sender checks, so the same gate applies. A per-worker `maxJobs` bounds concurrency on the PC.
* Jobs on a worker use the owner's CLI subscription, not Sandbox minutes.

## State and the store

Workers and queued jobs live in one JSON document, changed only by pure functions in `lib/queue.ts` and saved with
compare-and-swap, so every operation (claim, withdraw, lease renew, expire) is atomic:

```ts
type State = { workers: Record<id, Worker>; jobs: Record<jobId, QueuedJob> };
```

`lib/queue-store.ts` has two stores behind one `update(fn)` method: in memory (tests, local dev) and Upstash/Vercel KV
over REST (`KV_REST_API_URL`, `KV_REST_API_TOKEN`), which does the compare-and-swap with one `EVAL`. The document is small
(a handful of workers, jobs deleted once collected, finished ones pruned after an hour). If the store isn't configured
the queue is off and every job runs on Sandbox.

Worker tokens are never stored: only their SHA-256 hash.

## Worker protocol (outbound HTTPS only)

All calls: `Authorization: Bearer <worker token>`, JSON bodies, plus `x-vercel-protection-bypass` when the deployment is
behind Vercel Authentication (same as intake). Unknown, malformed or disabled tokens get `401`/`403` and learn nothing.

| Call | Purpose |
| --- | --- |
| `POST /api/worker/register` `{ name, version, agents: ["codex"], maxJobs }` | Declares capabilities; idempotent. Returns `{ worker: id, claimSeconds, leaseSeconds, heartbeatSeconds }`. |
| `POST /api/worker/heartbeat` `{ running: [{ job, claim }] }` | Marks the worker online and **renews the lease** of each running job. Returns `{ disabled, stop: [jobIds] }`. If `disabled` or listed in `stop`, kill that container. |
| `POST /api/worker/claim` `{ wait: 0..25, supportsModel: true }` | Long-poll. Returns `{ job: null, disabled }` or `{ job: { id, claim, agent, model?, prompt, repo?, readToken?, seconds, leaseSeconds } }`. Atomic: one worker wins; the job gets a lease. |
| `POST /api/worker/jobs/:id/progress` `{ claim, text }` | Short progress line; edits the job's status line (clipped, redacted, throttled). |
| `POST /api/worker/jobs/:id/finish` `{ claim, outcome: "ok"\|"failed"\|"timeout"\|"stopped", answer?, problem? }` | Final result. Idempotent for the same claim. |

`claim` is a random per-claim id; every job call must present the current one, so a worker that lost its lease (and whose job
was re-queued or given to someone else) is told `409 claim_lost` and must stop. Same fencing idea as board tasks.

### Lease and re-queue

Each claim checks the queue once. An empty response waits up to 25 seconds or half the configured claim
window, whichever is shorter. A job offered during that wait is picked up on the next request. Idle workers
skip heartbeats and refresh `lastSeen` on claims when it is at least 30 seconds old (normally every 50 seconds).
Disabled claims return immediately. While disabled and idle, the daemon checks for re-enablement every 45 seconds.

A claim holds a lease of `leaseSeconds` (90). Heartbeats every 15 s renew it. If the lease passes with no renewal the
job is **re-queued** (back to `queued`, `attempts + 1`) by whichever call touches the store next, and the workflow's
claim wait starts over for it; it falls back to Sandbox if nobody takes it in `WORKER_CLAIM_SECONDS`. A job is re-queued
at most once (`MAX_ATTEMPTS = 2`): a second lost lease ends the worker lane and the workflow falls back to Sandbox
rather than looping. Caveat: a job re-run after a crash may repeat read-only work. It can't repeat a push, because worker
jobs never hold write credentials.

### Disabling (kill switch)

The board's Workers panel (sidebar) sets `disabled` on a worker. Effects: it is never offered new jobs, its next
heartbeat returns `disabled: true` (the daemon kills running containers and stops claiming), and its running jobs are
re-queued immediately. Deleting a worker revokes its token.

## What a worker receives, and what it never does

* Receives: the job's prompt (the thread as the board shows it, same text the Sandbox agent gets), the repo name if the
  asking message has a `Repository:` line, and a short-lived **read-only** GitHub token for that one repository (minted
  with the existing App code; unavailable means no token).
* Never receives: write credentials, Notion/Vercel/Claude tokens, the board's secrets, any other job's data.
* Never sends: the CLI's own login. It stays on the PC.

## Worker daemon (`worker/`)

Node + TypeScript, no runtime dependencies, runs on Node 22. Windows 11 + WSL2 + Docker Desktop (and plain Linux).

Per job: clone `repo` on the host into a fresh temp directory (token passed through an HTTP header for that one `git`
call, not stored in the checkout), then `docker run --rm` with:

* the checkout mounted at `/work` and output folder at `/out`, both private and writable by uid 1000;
* a per-job 0600 copy of `~/.codex/auth.json` mounted **read-only** at `/run/login/auth.json`; the container entrypoint copies it
  into a tmpfs `CODEX_HOME` so token refresh can't write back to the host;
* `--cap-drop ALL`, `--security-opt no-new-privileges`, memory/CPU/pids limits, non-root user, network egress allowed;
* the prompt on stdin, the answer read back from a file in the container's output volume.

The entrypoint writes a `board` profile in tmpfs. Docker enforces the read-only root, mounts and network boundary.
Codex sees unrestricted access inside that boundary so it does not start bubblewrap. Commands inside the container
can read the staged login. Treat the job and checkout as trusted with that login. The daemon filters known login
values from results and progress, which cannot prevent arbitrary outbound traffic from job code.

### Picking a model

Tag the agent as usual. Put `Model: gpt-6-astra` on a separate line, use `[codex model: gpt-6-sol]` for a specific tag,
or send the intake fields `agent` and `model`. Use an ID available to the account. The board applies the same
`<AGENT>_MODEL` default and optional comma-separated `<AGENT>_MODELS` allowlist as #17. With no override, Codex
uses its CLI default. Native IDs go to `codex exec -m` as a separate argument. A daemon that omits `supportsModel`
can only claim jobs without a selection. Unknown well-formed IDs can be refused by the CLI. Errors end that job only.
Gateway IDs such as `openai/gpt-6-astra` use Vercel Sandbox and can incur Gateway charges. Other agents and approval
grants also stay on Sandbox. The finished status and intake report identify the agent, model (or CLI default) and runner.

Antigravity: this repository only drives Antigravity through its desktop app (`agentapi new-conversation`, see
`antigravity/watch.mts`), which starts a GUI conversation and returns no answer. We found no headless, answer-returning
CLI to build on, so v1 ships **Codex only** and the daemon's CLI adapters (`worker/src/adapters.ts`) are a table
keyed by CLI name, so Antigravity is one more entry once a non-interactive mode is confirmed. Dispatching Antigravity
from the board would also need the runner to start it (it currently wakes itself); that is out of scope here.

### Worker #2 (Google Cloud VM)

Same daemon, same image, a different `worker.json` (name, token, `maxJobs`) and a Linux service unit
(`worker/docs/linux-systemd.md`). No code changes: capabilities come from config, and the board treats all workers alike.

## Board UI

Sidebar **Workers**: list with online/offline, name, CLIs, jobs running / max, last contact; **Add worker** (shows the
token once), **Disable/Enable**, **Remove**. Admin routes require a same-origin request, like other writes.

## Risks and open questions

* The admin routes rely on the site's Vercel Authentication plus same-origin, as other board writes do; creating a worker
  mints a credential that can read job prompts. A passkey step (as for approvals) would be a small follow-up.
* A single JSON document with CAS is simple and right for a few workers; many workers heartbeating at once would want
  per-key storage. The `QueueStore` interface is the seam.
* Codex's token refresh inside a container isn't written back to the PC, so a login that expires needs `codex login` on the PC.
* Conflicts with other PRs: see the PR description.

### Execution and lease deadlines

The first claim fixes `startedAt` and an execution `deadline`. Re-queueing keeps
both values. Each handover grants only the remaining seconds, including token
issuance time; the daemon conservatively includes request transit time and repo
setup in that budget. Sandbox fallback uses the same deadline and checks the
remaining time inside its launch script. An expired budget never starts a new
Sandbox execution.

The daemon arms a local lease timer on claim and renews it only after a successful
heartbeat, measured from request start. The timer runs independently of requests,
so an unreachable board or a hung heartbeat stops the container before the board
can reassign its expired lease. Dropped claims do not report a result.

Withdrawal distinguishes completed jobs from unclaimed offers. Both initial
withdrawal and withdrawal after a retry collect a completed result rather than
starting Sandbox again.
