#!/bin/sh
# Docker enforces the boundary. A restricted Codex filesystem profile would
# start bubblewrap and require namespaces denied by this container.
set -eu
umask 077
case "$1" in
  agy)
    dir="$HOME/.gemini/antigravity-cli"
    mkdir -p "$dir"
    cp /run/login/auth.json "$dir/antigravity-oauth-token"
    exec "$@" > /out/answer.md ;;
  claude)
    export ANTHROPIC_BASE_URL=https://ai-gateway.vercel.sh/claude-code
    export ANTHROPIC_AUTH_TOKEN="$(cat /run/login/auth.json)" ANTHROPIC_API_KEY=""
    export ANTHROPIC_MODEL="$6" ANTHROPIC_DEFAULT_HAIKU_MODEL="$6" ANTHROPIC_SMALL_FAST_MODEL="$6"
    exec "$@" > /out/answer.md ;;
esac
: "${CODEX_HOME:=/home/worker/.codex}"
mkdir -p "$CODEX_HOME"
cp /run/login/auth.json "$CODEX_HOME/auth.json"
chmod 600 "$CODEX_HOME/auth.json"
cat > "$CODEX_HOME/config.toml" <<'TOML'
approval_policy = "never"
default_permissions = "board"
cli_auth_credentials_store = "file"

[permissions.board.filesystem]
":root" = "write"

[permissions.board.network]
enabled = true

[shell_environment_policy]
inherit = "core"

[features]
apps = false
plugins = false
TOML
export CODEX_HOME
exec "$@"
