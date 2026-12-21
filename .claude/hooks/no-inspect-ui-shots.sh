#!/usr/bin/env bash
# PreToolUse hook (Bash): portkey screenshots come from `bun run shoot`, which draws the page as the
# owner's iPhone or iPad does; inspect-ui's shot, act and sweep draw it as a Linux desktop Chrome.
# docs/portkey-design-loop.md § Screenshots.
cmd=$(jq -r '.tool_input.command // ""')
if grep -qE 'ui\.mjs"?[[:space:]]+(shot|act|sweep)([[:space:]]|$)' <<<"$cmd"; then
  echo "Screenshot portkey with bun run shoot <url> [click:SEL hold:SEL type:SEL:TEXT waitfor:SEL wait:MS eval:JS shot:NAME …] [--device iphone|ipad|ipad-portrait], not inspect-ui (docs/portkey-design-loop.md § Screenshots). inspect-ui stays for a11y, audit, console and net." >&2
  exit 2
fi
exit 0
