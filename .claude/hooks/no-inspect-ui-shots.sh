#!/usr/bin/env bash
# inspect-ui draws portkey as a Linux desktop Chrome; `bun run shoot` draws it as the owner's
# iPhone, iPad or Mac does (docs/portkey-design-loop.md § Screenshots).
cmd=$(jq -r '.tool_input.command // ""')
if grep -qE 'ui\.mjs"?[[:space:]]+(shot|act|sweep)([[:space:]]|$)' <<<"$cmd"; then
  echo "Screenshot portkey with bun run shoot <url> [step…] (steps and devices: the header of scripts/shoot.ts), not inspect-ui (docs/portkey-design-loop.md § Screenshots). inspect-ui stays for a11y, audit, console and net." >&2
  exit 2
fi
exit 0
