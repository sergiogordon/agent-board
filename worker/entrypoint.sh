#!/bin/sh
# Docker enforces the boundary. A restricted Codex filesystem profile would
# start bubblewrap and require namespaces denied by this container.
set -eu
umask 077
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
