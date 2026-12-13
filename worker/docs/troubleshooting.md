# Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `worker config problems:` on start | Read the list. Usually `board` isn't https or `WORKER_TOKEN` isn't set. |
| `Docker isn't reachable` (exit 3) | Start Docker Desktop or `systemctl start docker`; check the WSL integration is on. |
| `the board refused this worker's token (401/403)` | The worker was disabled or removed, or the token is wrong. Add it again in Workers. If Vercel Authentication is on, check `WORKER_BYPASS`. |
| Shows offline in Workers | No heartbeat for 45 s: daemon not running, PC asleep, or the board address is wrong. |
| Jobs always go to Sandbox | Worker offline, disabled or full; `WORKER_QUEUE` off on the board; or the job has an approval grant (those always use Sandbox). |
| Job fails with an auth error | Run `codex login` again on the PC. The container only gets a read-only copy and can't save refreshed tokens. |
| `Couldn't clone owner/name` | The board couldn't mint a read token for that repository (GitHub App not installed on it). |
| Permission denied writing `/work` | `workRoot` is on a path Docker can't write as uid 1000, such as `/mnt/c`. Use a Linux path under `~`. |
| Leftover containers | `docker ps --filter name=agent-board-job-` then `docker kill <name>`. They use `--rm`, so they vanish once stopped. |
