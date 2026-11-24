#!/bin/sh
# Saves the Claude sign-in on your clipboard to Vercel production, without showing it.
# Copy the token that `claude setup-token` prints, then run: sh scripts/save-claude-token.sh
token=$(pbpaste | tr -d '[:space:]')
if ! printf %s "$token" | grep -qE '^sk-ant-oat01-[A-Za-z0-9_-]{40,}$'; then
  echo "Your clipboard doesn't hold a whole Claude token (it should start with sk-ant-oat01-)."
  echo "Select just the token that 'claude setup-token' printed, press Cmd-C, and run this again."
  exit 1
fi
printf %s "$token" | vercel env add CLAUDE_CODE_OAUTH_TOKEN production --sensitive --force && printf '' | pbcopy && echo "Saved, and your clipboard is cleared."
