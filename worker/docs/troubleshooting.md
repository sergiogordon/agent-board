# Troubleshooting

After updating, rebuild from the repository root with `docker build -t agent-board-worker:latest worker/` and restart
the updated daemon. Use a Linux filesystem in WSL. Run as uid 1000 or use the existing root service. The daemon
must be able to read its own `~/.codex/auth.json` (or the configured home). A root service stages a private copy
owned by 1000 for each job and changes checkout ownership without following symlinks. No ACL on the original login
is needed. The container still runs as 1000. If the earlier workaround was applied solely for this worker, the owner
can remove that one ACL with `setfacl -x u:1000 /root/.codex/auth.json` after verifying the update.

A bubblewrap namespace error usually means the old image is still running. Check the configured image tag and rebuild.
Keep Docker's default seccomp, dropped capabilities and no-new-privileges.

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
