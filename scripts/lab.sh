#!/usr/bin/env bash
# Real Claude TUI lab: a real `claude` on its own tmux server (`-L c0lab`) whose claude0
# hooks write into a throwaway CLAUDE0_HOME, plus an optional bridge over it. Touches no
# live session, the inbox, the phone, or ~/.claude/settings.json.
# docs/portkey-design-loop.md § Real Claude TUI lab.
#
#   scripts/lab.sh up [claude args…]   start the lab Claude (e.g. `up --model haiku`)
#   scripts/lab.sh say <text>          type <text> into the lab TUI and press Enter
#   scripts/lab.sh bridge              start a bridge over the lab on 127.0.0.3:<spare port>
#   scripts/lab.sh down                stop the bridge and tmux server, delete the lab's files
#
# One lab at a time. C0LAB_DIR overrides the lab dir (default /tmp/claude0-lab).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LAB="${C0LAB_DIR:-/tmp/claude0-lab}"
case "$LAB" in /?*/?*) ;; *) echo "lab: C0LAB_DIR must be an absolute path two levels deep" >&2; exit 1 ;; esac
C0HOME="$LAB/home"
C0DIR="$C0HOME/.config/claude0"
PROJECT="$LAB/project"

lt() { tmux -L c0lab "$@"; }
die() { echo "lab: $*" >&2; exit 1; }
is_up() { lt has-session -t lab 2>/dev/null; }

up() {
  is_up && die "already up — run: scripts/lab.sh down"
  [ -f "$LAB/.claude0-lab" ] && die "$LAB exists — run: scripts/lab.sh down"
  [ -e "$LAB" ] && die "$LAB exists and is not a lab dir — set C0LAB_DIR to a new path"
  mkdir -p "$C0DIR/events" "$C0DIR/hooks" "$PROJECT"
  # down deletes $LAB only when this marker is in it.
  : >"$LAB/.claude0-lab"
  git -C "$PROJECT" init -q
  # Claude keys a project's transcripts by its real cwd, every non-alphanumeric char a '-'.
  printf '%s\n' "$HOME/.claude/projects/$(cd "$PROJECT" && pwd -P | sed 's/[^A-Za-z0-9]/-/g')" >"$LAB/projects-dir"
  [ -f "$HOME/.claude/settings.json" ] && cp "$HOME/.claude/settings.json" "$LAB/user-settings.json"
  # Without names.json a lab bridge AI-names every archived session.
  for f in config.json names.json; do
    [ -f "$HOME/.config/claude0/$f" ] && cp "$HOME/.config/claude0/$f" "$C0DIR/"
  done
  # session-start.sh cats the copy setup writes; the lab skips setup.
  cp "$REPO/src/session-context.md" "$C0DIR/"

  # The installed hook scripts and registrations from this checkout, with every
  # ~/.config/claude0 path pointed at the lab, plus the user's statusLine (read only).
  REPO="$REPO" C0DIR="$C0DIR" bun -e '
    const { HOOK_SCRIPTS, HOOK_REGISTRATIONS } = await import(`${process.env.REPO}/src/cli.ts`);
    const dir = process.env.C0DIR;
    for (const { name, content } of HOOK_SCRIPTS) {
      await Bun.write(`${dir}/hooks/${name}`,
        content.replaceAll("~/.config/claude0", dir).replaceAll("$HOME/.config/claude0", dir));
    }
    const hooks = {};
    for (const { event, script, matcher, timeout } of HOOK_REGISTRATIONS) {
      const hook = { type: "command", command: `bash "${dir}/hooks/${script}"`, ...(timeout ? { timeout } : {}) };
      (hooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [hook] });
    }
    let statusLine;
    try { statusLine = JSON.parse(await Bun.file(`${process.env.HOME}/.claude/settings.json`).text()).statusLine; } catch {}
    console.log(JSON.stringify({ hooks, ...(statusLine ? { statusLine } : {}) }, null, 2));
  ' >"$LAB/settings.json"

  # -f /dev/null: the user's tmux.conf sources claude0's, whose status-right runs the real monitor.
  # --setting-sources drops ~/.claude/settings.json, so its hooks (which would write into the real
  # ~/.config/claude0, keyed by lab pane ids that collide with real ones) and plugins stay off.
  lt -f /dev/null new-session -d -s lab -x 130 -y 42 -c "$PROJECT" -e "CLAUDE0_HOME=$C0HOME"
  local args=""
  [ $# -gt 0 ] && args="$(printf ' %q' "$@")"
  lt send-keys -t lab "claude --setting-sources project,local --settings $LAB/settings.json$args" Enter

  local screen
  for _ in $(seq 1 60); do
    sleep 1
    screen="$(lt capture-pane -p -t lab)"
    # A new folder opens the trust dialog with "No, exit" selected: move to Yes, then confirm.
    if grep -q "❯ Yes, I trust this folder" <<<"$screen"; then lt send-keys -t lab Enter; continue; fi
    if grep -q "Yes, I trust this folder" <<<"$screen"; then lt send-keys -t lab Down; continue; fi
    if compgen -G "$C0DIR/panes/*" >/dev/null && grep -q "❯" <<<"$screen"; then
      local sid; sid="$(cat "$C0DIR"/panes/*)"
      echo "lab up: session $sid"
      echo "  pane:    tmux -L c0lab capture-pane -p -t lab"
      echo "  events:  $C0DIR/events/$sid.jsonl"
      return 0
    fi
  done
  lt capture-pane -p -t lab | tail -20 >&2
  die "the lab Claude never reached its input box with the SessionStart hook run (screen above)"
}

say() {
  [ $# -gt 0 ] || die "usage: scripts/lab.sh say <text>"
  is_up || die "not up — run: scripts/lab.sh up"
  # -l sends the text literally; Enter goes separately so a paste-burst can't swallow it.
  lt send-keys -t lab -l -- "$*"
  sleep 0.3
  lt send-keys -t lab Enter
}

bridge() {
  is_up || die "not up — run: scripts/lab.sh up"
  if [ -f "$LAB/bridge.pid" ] && kill -0 "$(cat "$LAB/bridge.pid")" 2>/dev/null; then
    die "bridge already running: http://127.0.0.3:$(cat "$LAB/bridge.port")/"
  fi
  local port sock
  port="$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.3", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true);')"
  sock="$(lt display-message -p '#{socket_path}')"
  (
    cd "$REPO"
    CLAUDE0_HOME="$C0HOME" TMUX="$sock,0,0" CLAUDE0_BRIDGE_HOST=127.0.0.3 CLAUDE0_BRIDGE_PORT="$port" \
      nohup env -u TMUX_PANE bun bin/claude0.ts bridge >"$LAB/bridge.log" 2>&1 &
    echo $! >"$LAB/bridge.pid"
  )
  echo "$port" >"$LAB/bridge.port"

  for _ in $(seq 1 30); do
    if curl -sf -o /dev/null "http://127.0.0.3:$port/sessions"; then
      echo "lab bridge: http://127.0.0.3:$port/  (log $LAB/bridge.log)"
      return 0
    fi
    sleep 1
  done
  tail -20 "$LAB/bridge.log" >&2
  die "bridge did not answer /sessions within 30s (log above)"
}

down() {
  local pid pd
  [ -e "$LAB" ] && [ ! -f "$LAB/.claude0-lab" ] && die "$LAB is not a lab dir (no .claude0-lab) — not deleting it"
  if [ -f "$LAB/bridge.pid" ]; then
    pid="$(cat "$LAB/bridge.pid")"
    # The pid file can outlive its process; only kill a pid that is still our bridge.
    if ps -o args= -p "$pid" 2>/dev/null | grep -q "claude0.ts bridge"; then
      kill "$pid"
      for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
      echo "bridge $pid stopped"
    fi
  fi
  if is_up; then
    lt kill-server
    sleep 1 # Claude flushes its transcript on SIGHUP; delete after it is done
    echo "tmux -L c0lab killed"
  fi
  pd="$(cat "$LAB/projects-dir" 2>/dev/null || true)"
  case "$pd" in "$HOME/.claude/projects/-"?*) [ -d "$pd" ] && rm -rf "$pd" && echo "removed $pd" ;; esac
  if [ -f "$LAB/user-settings.json" ] && ! cmp -s "$LAB/user-settings.json" "$HOME/.claude/settings.json"; then
    cp "$LAB/user-settings.json" /tmp/claude0-lab-settings-before.json
    echo "lab: ~/.claude/settings.json changed while the lab was up (/model and /effort write it) — pre-lab copy: /tmp/claude0-lab-settings-before.json" >&2
  fi
  rm -rf "$LAB"
  echo "removed $LAB"
}

cmd="${1:-}"
shift || true
case "$cmd" in
  up) up "$@" ;;
  say) say "$@" ;;
  bridge) bridge ;;
  down) down ;;
  *) die "usage: scripts/lab.sh up [claude args…] | say <text> | bridge | down" ;;
esac
