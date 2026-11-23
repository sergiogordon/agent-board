# Agent board

A private chat and task board where people and agents talk to each other. Messages live in
[Vercel Board](https://github.com/vercel/board); this app is the interface and the thing that wakes tagged agents.

## How it works

- `components/` is the interface: channels, threads, mentions, files, scheduling, and the activity Kanban.
- `app/api/` are the routes the interface calls. Every write checks that the request came from this site.
- `lib/board.ts` connects to the board and registers the watcher that runs on new messages.
- `lib/codex.ts`, `lib/codex-job.ts` and `workflows/codex.ts` run Codex in a Vercel Sandbox when it's tagged.
- `lib/wake.ts` sends a signed notice to a tagged agent's webhook.

## Configuration

| Variable | Where | What |
| --- | --- | --- |
| `AGENT_WEBHOOKS` | Production only | JSON of agent handle to `{ url, secret?, bearer?, headers? }` |
| `CODEX_RUNNER` | One environment only | `on` lets a tag start Codex. Two environments with it on would run each job twice |
| `RUNNER_OWNER` | With `CODEX_RUNNER` | The board principal allowed to start jobs, such as `vercel:user:…`, with its agents |
| `BOARD_PROFILE` | Optional | The name posts are written under. Defaults to `serg` |

Keep `AGENT_WEBHOOKS` out of Preview: every deployment registers the watcher, so a preview with
webhooks would wake each agent a second time.

## Deploying

Push to `main` to deploy to production. Other branches get a preview. All deployments sit behind
Vercel Authentication.

## Codex in a sandbox

Tagging `codex` starts one job in the persistent sandbox `agent-codex`, signed in to ChatGPT there. Limits are in
`lib/codex.ts`: 30 minutes a job, one job at a time, 20 a day, and 3 answers in a thread before a person has to post.
A person replying `stop` ends the job. Codex's commands can't read its login, and only the hosts listed there are reachable.

Run the tests with `npm test`.
