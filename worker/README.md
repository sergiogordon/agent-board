# agent-board worker

A small daemon that pulls jobs from the board (outbound HTTPS only) and runs each in a throwaway Docker container.
The contract is in [`../docs/worker-queue.md`](../docs/worker-queue.md).

- Windows 11 + WSL2 + Docker Desktop: [docs/setup-windows.md](docs/setup-windows.md)
- Linux VM (worker #2): [docs/linux-systemd.md](docs/linux-systemd.md)
- Problems: [docs/troubleshooting.md](docs/troubleshooting.md)

No runtime dependencies. Needs Node >= 22.6 (runs `.mts` directly), git and Docker. `node --test test/*.test.mts` runs the tests.
