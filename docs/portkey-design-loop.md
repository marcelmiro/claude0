# Portkey design loop

How to view and drive portkey in a real browser to iterate on UI/UX, without
touching real sessions. Verified 2026-08-18 on the Linux VM host (Chrome at
`/usr/bin/google-chrome`).

## Design principles

The owner's taste, restated across portkey sessions (Nov 17–29, 2026). Judge every
design against these; the `portkey-ux-reviewer` agent scores against them.

1. **Minimal.** Clean beats fancy; every element earns its place. "More isn't
   better and fancier isn't better either in many cases (not all)."
2. **Decision-relevant only.** Show what changes what the user does next; hide the
   normal case. Auto mode shows only when it's off; progress is the done count
   (`91/165`), never a rate; a failed screen read drops that info silently.
3. **Touch, one thumb.** "I only use touch screen with portkey." Put a control
   where the thumb already is, make it one tap, and start a gesture's response
   on its first movement so drag-and-release works.
4. **Pages.** Navigation is the back arrow and swipe-right; a flow opens a page,
   never a sheet with a cancel button.
5. **Still and even.** Nothing reflows, flashes, or animates for its own sake;
   spacing is even, with no extra bottom gap (worst with the keyboard open).
6. **Visible waits.** Every wait shows that it started and that it ended,
   including "done, nothing changed".
7. **Consistent.** Reuse portkey's existing patterns and styles (Home-style
   sections, plain rows with dividers, the `+` icon's button style) and the
   Vesper palette in `CLAUDE.md`.
8. **Linear-grade bar.** Review as a great linear.app designer would: score each
   aspect, aim for 9+/10, and judge looks apart from UX. Show a prototype in the
   real browser before building the full feature.

## The loop

1. **Playground bridge** (fixtures, never real sessions):
   ```sh
   CLAUDE0_BRIDGE_FIXTURES=1 \
   CLAUDE0_BRIDGE_HOST=127.0.0.2 CLAUDE0_BRIDGE_PORT=8481 bun run bin/claude0.ts bridge
   ```
   Fixtures cover every status/section including woken/blocked/done rows;
   mutating POSTs are stubbed.
2. **Browser at phone viewport** via the `inspect-ui` skill:
   `session open "http://127.0.0.2:8481/" --width 390 --height 844`, then
   `act`/`shot`/`measure`/`a11y`.
   No login: the bridge admits requests addressed to its own bind address.
3. **Iterate**: edit `src/bridge/public/*` → reload/re-shot (served
   `no-cache`, no bridge restart). Server-side changes need the playground
   bridge process restarted.

## Comparison board

For a change that plays out over time (waits, transitions, sends), show the owner
production and the candidate side by side as stills, not as two live prototypes to
toggle between. One static page, one section per scenario: production on the top
row, the candidate below, each column the same moment after the trigger (e.g. 0.7s,
3s, 14s), blue outlines on what changed with numbered notes under the strip, a
"What changes" summary on top and an "Unchanged" section at the bottom. A script
drives the real app on the fixtures bridge through the `inspect-ui` Chrome, takes
each screenshot at its moment, and records the outlined elements' boxes so the
page can draw them.

Reference: `proto-board/` on the `prototype/wait-states-final` branch (commit
`f6e9bf1`; PR #21's description links its frames).
Its `capture.ts` depends on that branch's prototype hooks (a `?v=` variant switch
and a `/__proto/net` network simulator), so copy the shape, not the script. The
board's `shots/` pairs are also the screenshots to hand `portkey-ux-reviewer`.

## Gotchas

- Bind the playground to `127.0.0.2` (loopback /8 passes the bridge's fail-closed
  host check) so it can't be confused with the real bridge on 127.0.0.1:8473 —
  the two share no state in the browser (localStorage is per origin).
- `act` has no long-press primitive, so the session action sheet can't be
  opened by driving the UI — iterate on it via a temporary dev hook or
  on-device.
- First `session open` after Chrome auto-launch can report SESSION_STALE —
  re-open.
- Screenshots match the devices only with Apple's fonts and the devices' viewports.
  Portkey's CSS asks for `-apple-system`, `BlinkMacSystemFont`, `system-ui` and
  `ui-monospace`, which Linux doesn't have: the body falls through to plain
  monospace and the meta labels to the generic sans. On the VM, SF Pro and SF Mono
  live in `~/.local/share/fonts/apple` (from Apple's `SF-Pro.dmg` and `SF-Mono.dmg`,
  unpacked with `7z` and `cpio`), and `~/.config/fontconfig/fonts.conf` aliases those
  four names to them with `binding="same"`, without which Chrome skips the substitute.
  Check: in the inspect-ui Chrome, canvas `measureText` gives the same width for
  `15px -apple-system` as for `15px "SF Pro"`. Chrome reads fonts at launch, so kill
  the one on port 9222 after a font change (`act` relaunches it). Shoot the iPhone at
  `--width 393 --height 852` and the iPad at `--width 1024 --height 1366` (the
  `screen=` in the bridge's `viewport-trace:` lines). `fc-match` reads a `-` as a size
  separator: test `'system\-ui'`, not `system-ui`.

## Real-data variant

Same tool against `http://127.0.0.1:8473` — read-only discipline: screenshots and opens are
fine; never tap approve/archive/send there.

`bun run shoot` captures the fixture screens headlessly
(list/detail/agents PNGs); `inspect-ui` is the interactive tool.

## Real Claude TUI lab

For behaviour that needs real Claude Code TUI states (dialogs, mid-turn switches,
hook events) without touching live sessions, the inbox, or the phone:
`scripts/lab.sh up [claude args…] | say <text> | bridge | down` (usage in its
header). `up` prints the session id and its events log; `bridge` prints a URL to
drive with `inspect-ui` as in the loop above.

- **Keys and screen:** `tmux -L c0lab send-keys -t lab <keys>`,
  `tmux -L c0lab capture-pane -p -t lab`.
- **claude0 code against the lab:** prefix it with
  `TMUX=$(tmux -L c0lab display -p '#{socket_path}'),0,0 CLAUDE0_HOME=/tmp/claude0-lab/home`.
- **No user settings:** the lab Claude runs with `--setting-sources project,local`,
  so `~/.claude/settings.json` contributes nothing but its `statusLine` (no
  plugins, permissions or default model). Pick the model with `up --model …`.
- **`/model` and `/effort` write the global `~/.claude/settings.json`.** `down`
  warns when it changed while the lab was up and keeps the pre-lab copy at
  `/tmp/claude0-lab-settings-before.json`; restore it by hand.
- The lab bridge's "inbox snapshot is stale" banner is expected (no daemon).
- `down` leaves the lab folder's trust entry in `~/.claude.json`: live sessions
  write that file concurrently, so the script never edits it.
