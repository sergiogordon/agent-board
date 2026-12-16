#!/bin/sh
# Copies the read-only login into a throwaway CODEX_HOME so the CLI can refresh it without touching the host's copy.
set -eu
: "${CODEX_HOME:=/home/worker/.codex}"
mkdir -p "$CODEX_HOME"
if [ -f /run/login/auth.json ]; then
  cp /run/login/auth.json "$CODEX_HOME/auth.json"
  chmod 600 "$CODEX_HOME/auth.json"
fi
export CODEX_HOME
exec "$@"
