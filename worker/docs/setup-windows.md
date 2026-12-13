# Set up the worker on Windows 11 (WSL2 + Docker Desktop)

**Verification status:** the daemon's logic (config, protocol client, main loop, `docker run` arguments) is unit-tested.
These steps, the Dockerfile, the real `docker run`, Windows service behaviour and the real Codex CLI inside the
container have **not** been run: the build environment had no Docker, Windows or Codex login. Do the smoke test at the
end before trusting it.

Run everything below **inside WSL (Ubuntu)** except where it says PowerShell. The daemon uses Linux paths, which is
what Docker Desktop's WSL integration expects, so no `C:\` paths appear in any config. Keep the worker's folders on the
Linux side (`~`), not under `/mnt/c`.

## 1. Install

PowerShell (admin):

```powershell
wsl --install -d Ubuntu
```

Reboot, open Ubuntu, create a user. Install **Docker Desktop**, then Settings > Resources > WSL integration > turn on
Ubuntu. In Ubuntu, `docker version` should show a Server section.

In Ubuntu, install git and Node 22 or newer:

```sh
sudo apt-get update && sudo apt-get install -y git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
node -v
```

## 2. Sign in to Codex on the PC

Sign in with the ChatGPT account whose subscription should pay for jobs:

```sh
sudo npm install -g @openai/codex
codex login
ls -l ~/.codex/auth.json
```

That file is mounted read-only into each job container and never sent anywhere. Jobs count against this subscription's
limits. Inside a container Codex may refresh its token into a throwaway copy; the PC's file isn't updated, so if jobs
start failing with auth errors, run `codex login` again.

## 3. Get the code and build the image

```sh
git clone https://github.com/sergiogordon/agent-board.git ~/agent-board
cd ~/agent-board
docker build -t agent-board-worker:latest worker/
```

## 4. Create the worker on the board

Board sidebar > **Workers** > **Add worker**: name it (`gaming-pc`), choose `codex`, max jobs `1`. Copy the token shown.
It is displayed once and the board stores only its hash. If you lose it, remove the worker and add it again.

## 5. Configure

```sh
mkdir -p ~/.agent-board-worker && chmod 700 ~/.agent-board-worker
cat > ~/.agent-board-worker/worker.json <<'JSON'
{
  "board": "https://YOUR-BOARD-DOMAIN",
  "name": "gaming-pc",
  "agents": ["codex"],
  "maxJobs": 1,
  "memory": "8g",
  "cpus": "4"
}
JSON
printf 'WORKER_TOKEN=%s\n' 'PASTE-TOKEN' > ~/.agent-board-worker/env
chmod 600 ~/.agent-board-worker/env
```

If the deployment is behind Vercel Authentication, also add `WORKER_BYPASS=<the project's protection bypass secret>` as a
line in `env` (the same secret intake callers send as `x-vercel-protection-bypass`).

Keep the token in `env`, not in `worker.json`. Other `worker.json` keys: `image`, `pids`, `workRoot`, `home`, `docker`, `git`.

## 6. Smoke test

```sh
cd ~/agent-board/worker
set -a; . ~/.agent-board-worker/env; set +a
node src/main.mts ~/.agent-board-worker/worker.json
```

The log should say `registered as ...`, and the Workers panel should show it **online** within 15 seconds. Tag `@codex`
with a small read-only question: the job should run here (the log shows `starting`). Then try the kill switch: press
Disable in the panel and confirm the log says it was disabled and a running job is killed. Stop with Ctrl-C.

## 7. Run it as a service that restarts on boot

**Option A (recommended): systemd inside WSL, kept alive from Windows.**

Turn on systemd in WSL (once), then run `wsl --shutdown` in PowerShell and reopen Ubuntu:

```sh
printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf
```

Create the unit (replace `YOU` with your Ubuntu user name):

```ini
# /etc/systemd/system/agent-board-worker.service
[Unit]
Description=agent-board worker
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=YOU
WorkingDirectory=/home/YOU/agent-board/worker
EnvironmentFile=/home/YOU/.agent-board-worker/env
ExecStart=/usr/bin/node src/main.mts /home/YOU/.agent-board-worker/worker.json
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload && sudo systemctl enable --now agent-board-worker
journalctl -u agent-board-worker -f
```

Docker Desktop must be running: without it the daemon exits (code 3) and systemd retries every 10 seconds. In Docker
Desktop turn on **Start Docker Desktop when you sign in**. WSL doesn't start by itself at boot, so add a Task Scheduler
task (PowerShell, once) that starts Ubuntu at logon and keeps it running:

```powershell
schtasks /Create /TN "agent-board-worker" /SC ONLOGON /RL LIMITED /TR "wsl.exe -d Ubuntu -- sleep infinity"
```

A PC that boots without anyone signing in needs Windows auto-login (Docker Desktop needs a session anyway).

**Option B: NSSM, without systemd.**

```powershell
nssm install agent-board-worker C:\Windows\System32\wsl.exe -d Ubuntu -- bash -lc "cd ~/agent-board/worker && set -a && . ~/.agent-board-worker/env && exec node src/main.mts ~/.agent-board-worker/worker.json"
nssm set agent-board-worker Start SERVICE_AUTO_START
nssm set agent-board-worker AppExit Default Restart
nssm start agent-board-worker
```

## When the PC is off

Nothing to do. With no heartbeat for 45 seconds the board treats the worker as offline and jobs go straight to Vercel
Sandbox. A job in flight when the PC dies loses its lease (90 seconds) and is re-queued, or falls back to Sandbox.

## What a job can and can't see

Only a fresh checkout of the job's repository (cloned on the host with a short-lived read-only token that is not written
to the checkout's git config and not passed to the container), an empty output folder, and your Codex login file,
read-only. No other host files, no Docker socket, no GitHub token, no Linux capabilities, a read-only root filesystem and
memory/CPU/process limits. Network egress is open. Containers are removed when the job ends, and the host job folder
under `~/.agent-board-worker/jobs` is deleted.
