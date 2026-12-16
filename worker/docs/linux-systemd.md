# Worker #2: a Linux VM (for example on Google Cloud)

Same daemon, same image, a different `worker.json`. No code changes. **Not tested on a real VM.**

1. Create the VM (Debian or Ubuntu). Install Docker Engine (`curl -fsSL https://get.docker.com | sh`), git, Node 22+ (see
   the Windows doc) and the Codex CLI (`sudo npm install -g @openai/codex`). As the user that will run the service, sign
   in with `codex login --device-auth`, or copy `~/.codex/auth.json` from a machine you're signed in on (mode 600).
   Add that user to the `docker` group.
2. `git clone https://github.com/sergiogordon/agent-board.git ~/agent-board && docker build -t agent-board-worker:latest ~/agent-board/worker`
3. Board > Workers > Add worker (name `gcp-1`, `codex`). Put the token in `~/.agent-board-worker/env` as
   `WORKER_TOKEN=...` (mode 600) and write `~/.agent-board-worker/worker.json` as in the Windows doc.
4. Create `/etc/systemd/system/agent-board-worker.service` (replace `YOU`):

```ini
[Unit]
Description=agent-board worker
After=network-online.target docker.service
Wants=network-online.target docker.service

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

5. `sudo systemctl daemon-reload && sudo systemctl enable --now agent-board-worker`, then
   `journalctl -u agent-board-worker -f`.

No inbound ports are needed; open nothing in the VM's firewall.
