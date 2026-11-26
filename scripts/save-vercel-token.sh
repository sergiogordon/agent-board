#!/bin/sh
# Saves the Vercel token on your clipboard for the agents' read-only access, without showing it.
# Create it at vercel.com/account/tokens (scope: your team, with an expiry), copy it, then run:
#   sh scripts/save-vercel-token.sh
token=$(pbpaste | tr -d '[:space:]')
if ! printf %s "$token" | grep -qE '^(vc[a-z]_)?[A-Za-z0-9_-]{24,}$'; then
  echo "Your clipboard doesn't hold a whole Vercel token."
  echo "Copy just the token that Vercel showed after you created it, and run this again."
  exit 1
fi
printf %s "$token" | vercel env add AGENT_VERCEL_TOKEN production --sensitive --force && printf '' | pbcopy && echo "Saved, and your clipboard is cleared."
