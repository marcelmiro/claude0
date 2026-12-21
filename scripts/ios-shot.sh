#!/usr/bin/env bash
# Screenshots of portkey that set text like the owner's iPhone and iPad: device viewport and
# scale, Apple's SF Pro Text / SF Mono, and iOS's size-dependent tracking (scripts/ios-text.js).
# Without them a Linux Chrome draws portkey's body in monospace, 7–13% off the device.
# docs/portkey-design-loop.md § Gotchas.
#
#   scripts/ios-shot.sh <url> [act steps…] [--ipad] [--out FILE]
#                             inspect-ui `act` at 393×852 @3x (iPad: 1024×1366 @2x), touch on,
#                             the tracking script injected first; steps as in `act`
#   scripts/ios-shot.sh check  is this machine set up? (exit 1 with the fix when not)
#   scripts/ios-shot.sh setup  install Apple's SF Pro and SF Mono for this user and alias the
#                             system font names to them (Linux; idempotent; needs curl, 7z, cpio)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
UI="$HOME/.claude/skills/inspect-ui/ui.mjs"
FONTS="$HOME/.local/share/fonts/apple"
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/fontconfig/conf.d/60-portkey-ios.conf"
die() { echo "ios-shot: $*" >&2; exit 1; }

# fc-match reads `-` as a size separator, so the names are escaped.
fonts_ok() {
  [ "$(fc-match '\-apple\-system' family 2>/dev/null)" = "SF Pro Text" ] &&
    [ "$(fc-match 'ui\-monospace' family 2>/dev/null)" = "SF Mono" ]
}

# The inspect-ui Chrome reads fonts at launch; restart it only when no one has a tab open in it.
restart_chrome() {
  local pid
  pid=$(ss -ltnp 2>/dev/null | grep ':9222 ' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2) || true
  [ -n "$pid" ] || return 0
  if bun "$UI" session list 2>/dev/null | grep -qv '^no open sessions'; then
    die "the inspect-ui Chrome on :9222 started before the fonts and has open sessions; restart it once they're done (kill $pid)"
  fi
  kill "$pid" && sleep 2
}

setup() {
  [ "$(uname)" = "Linux" ] || die "setup is for Linux; macOS has Apple's fonts already"
  for t in curl 7z cpio fc-cache; do
    command -v "$t" >/dev/null || die "$t is missing (7z: sudo apt-get install -y p7zip-full)"
  done
  if [ ! -f "$FONTS/SF-Pro-Text-Regular.otf" ] || [ ! -f "$FONTS/SF-Mono-Regular.otf" ]; then
    local tmp
    tmp=$(mktemp -d)
    for f in SF-Pro SF-Mono; do
      echo "ios-shot: downloading $f from Apple"
      curl -sSfL -o "$tmp/$f.dmg" "https://devimages-cdn.apple.com/design/resources/download/$f.dmg"
      mkdir -p "$tmp/$f/payload"
      7z x -y -o"$tmp/$f" "$tmp/$f.dmg" >/dev/null
      7z x -y -o"$tmp/$f/pkg" "$(find "$tmp/$f" -name '*.pkg' | head -1)" >/dev/null
      (cd "$tmp/$f/payload" && cpio -id --quiet <"$tmp/$f/pkg/Payload~")
      mkdir -p "$FONTS"
      cp "$tmp/$f/payload/Library/Fonts/"* "$FONTS/"
    done
    rm -rf "$tmp"
  fi
  mkdir -p "$(dirname "$CONF")"
  cat >"$CONF" <<'EOF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<!-- Written by claude0's scripts/ios-shot.sh setup. Portkey's system font names resolve to the
     fonts iOS draws them with: SF Pro Text below 20pt, SF Mono. binding="same" makes Chrome
     accept the substitute instead of skipping to the next family. -->
<fontconfig>
  <alias binding="same"><family>-apple-system</family><prefer><family>SF Pro Text</family></prefer></alias>
  <alias binding="same"><family>BlinkMacSystemFont</family><prefer><family>SF Pro Text</family></prefer></alias>
  <alias binding="same"><family>system-ui</family><prefer><family>SF Pro Text</family></prefer></alias>
  <alias binding="same"><family>ui-monospace</family><prefer><family>SF Mono</family></prefer></alias>
</fontconfig>
EOF
  fc-cache -f >/dev/null
  fonts_ok || die "fonts installed but the aliases don't resolve; see $CONF"
  restart_chrome
  echo "ios-shot: set up"
}

check() {
  fonts_ok || die "Apple's fonts aren't set up here: run scripts/ios-shot.sh setup"
  echo "ios-shot: fonts ok"
}

shot() {
  [ -f "$UI" ] || die "inspect-ui is missing ($UI)"
  check >/dev/null
  local url=$1 width=393 height=852 dpr=3 out="ios-shot.png" steps=()
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --ipad) width=1024 height=1366 dpr=2 ;;
      --out) out=$2; shift ;;
      *) steps+=("$1") ;;
    esac
    shift
  done
  # One line, comments dropped, so `act` echoes the injected script as one filtered line.
  local shim probe
  shim="eval:$(grep -v '^\s*//' "$REPO/scripts/ios-text.js" | tr '\n' ' ')"
  probe='eval:(()=>{const c=document.createElement("canvas").getContext("2d"),w=(f)=>{c.font=f;return c.measureText("Hamburgefonstiv").width};return w("15px -apple-system")===w("15px \"SF Pro Text\"")&&w("15px -apple-system")!==w("15px monospace")?"ios-fonts ok":"ios-fonts stale"})()'
  local log
  for attempt in 1 2; do
    log=$(bun "$UI" act "$url" "$probe" "$shim" "${steps[@]}" --width "$width" --height "$height" --dpr "$dpr" --touch --out "$out" 2>&1) || {
      echo "$log" | grep -v -e 'ios-text on' -e 'ios-fonts' >&2
      exit 1
    }
    if echo "$log" | grep -q '= "ios-fonts stale"'; then
      [ "$attempt" = 1 ] || die "Chrome still draws without Apple's fonts after a restart"
      restart_chrome
      continue
    fi
    echo "$log" | grep -v -e 'ios-text on' -e 'ios-fonts'
    return 0
  done
}

case "${1:-}" in
  setup) setup ;;
  check) check ;;
  "" | -h | --help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) shot "$@" ;;
esac
