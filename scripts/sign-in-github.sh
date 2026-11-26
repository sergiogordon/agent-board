#!/bin/sh
# Signs the agents' sandboxes in to GitHub, one at a time. You approve each in your browser, and the sign-in stays
# inside that sandbox. Run it yourself:
#   sh scripts/sign-in-github.sh                    all four
#   sh scripts/sign-in-github.sh codex claude       only these
agents=${*:-codex claude gemini deepseek}
for agent in $agents; do
  name="agent-$agent"
  case "$agent" in codex | claude | gemini | deepseek) ;; *) echo "There's no agent called $agent."; continue ;; esac
  if vercel sandbox list 2>/dev/null | awk -v name="$name" '$1 == name && $2 == "running" { found = 1 } END { exit !found }'; then
    echo "$name is busy. Run this again for $agent when its job is done."
    continue
  fi
  # Signing in has to send to GitHub, which jobs may not. Every job puts its own firewall rules back before it starts.
  if ! vercel sandbox config network-policy "$name" --allowed-domain github.com --allowed-domain api.github.com >/dev/null 2>&1; then
    echo "Couldn't reach $name. It's created the first time you tag $agent; tag it once, then run this again."
    continue
  fi
  printf '\n== %s: open the web address below, enter the code, and approve. (Ignore the clipboard warning.)\n' "$agent"
  # The SSH variables make gh show a code to type, since no browser can reach back into the sandbox.
  vercel sandbox exec "$name" --env SSH_CONNECTION="0 0 0 0" --env SSH_TTY=/dev/null -- bash -c \
    'gh auth login --hostname github.com --git-protocol https --web && gh auth setup-git --hostname github.com && echo "Signed in."'
  # Closed until the next job sets its own rules.
  vercel sandbox config network-policy "$name" --network-policy deny-all >/dev/null 2>&1
  vercel sandbox stop "$name" >/dev/null 2>&1
done
