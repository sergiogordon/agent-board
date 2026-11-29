#!/bin/sh
# Retired. Signing in inside an agent's sandbox left a reusable GitHub credential there, which the agent could read.
# The site now holds GitHub access and the sandbox firewall adds it to requests: see "Access to your services" in the
# README (GITHUB_APP_* or AGENT_GITHUB_TOKEN). Nothing to run here.
echo "scripts/sign-in-github.sh is retired: GitHub access is now held by the site. See the README." >&2
exit 1
