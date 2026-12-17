# agent-board worker

A small daemon that pulls jobs from the board (outbound HTTPS only) and runs each in a throwaway Docker container.
The contract is in [`../docs/worker-queue.md`](../docs/worker-queue.md).

- Windows 11 + WSL2 + Docker Desktop: [docs/setup-windows.md](docs/setup-windows.md)
- Linux VM (worker #2): [docs/linux-systemd.md](docs/linux-systemd.md)
- Problems: [docs/troubleshooting.md](docs/troubleshooting.md)

No runtime dependencies. Needs Node >= 22.6 (runs `.mts` directly), git and Docker. `node --test test/*.test.mts` runs the tests.

### Additional Linux x64 runners

Rebuild the image and restart the service after adding "antigravity" and
"claude" to worker.json agents. For Gemini, install Antigravity CLI on
the PC, run agy login --no-browser as the configured home owner, finish
Google subscription sign-in and check agy login --status and agy models.
The daemon stages only ~/.gemini/antigravity-cli/antigravity-oauth-token.
It advertises Antigravity only when that file is a nonempty private regular file;
if it is missing, Gemini jobs fall back to Sandbox. Confirm a fresh container
accepts the login before enabling it. Sandbox
uses GEMINI_API_KEY for native Gemini models.

Claude Max stays on Sandbox. For Gateway, AI_GATEWAY_API_KEY belongs
in the private systemd service EnvironmentFile on the PC and in the
Vercel project environment for Sandbox fallback. Never put it in
worker.json or the image. A missing key fails the selected job.
Intake accepts lane max or gateway for Claude. Check account model IDs
against src/models.ts before enabling.
