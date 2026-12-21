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

1. From the feature worktree on the Linux VM, run `c0 dev up` (canned fixture sessions).
   `c0 dev up --live` is for the owner reviewing a trusted branch on **live sessions**:
   live actions affect the real inbox and tmux, and even opening an unread thread clears
   attention. Agents don't drive live mode; for real Claude Code states use the
   [TUI lab](#real-claude-tui-lab).
2. Drive and screenshot the printed **Local** URL with `bun run shoot <url> [step…]`
   ([Screenshots](#screenshots)) and review the shots with `portkey-ux-reviewer`.
   `inspect-ui` is for `a11y`, `audit`, `console` and `net` only.
   Share the **Phone** URL for review in a browser tab. State the branch and mode.
3. Edit the worktree, refresh for frontend changes, or run `c0 dev restart` for
   backend changes. Both URLs stay the same across a restart. For PR verification,
   check the clean worktree matches the pushed commit, restart, then check
   `/checkout`. A dev bridge follows local edits even after you share its URL.
4. `c0 dev list` shows the links. `c0 dev down` stops this worktree's dev bridge.
   Stop it before switching between live and fixtures or removing the worktree.
   See [dev bridge lifetime and shared state](portkey.md#which-checkout-the-bridge-runs).

## Screenshots

`bun run shoot` is the one way to screenshot portkey (usage in `scripts/shoot.ts`'s
header): with no URL it shoots the standard screens on a fresh fixtures bridge; with a
URL it runs steps (`click:`, `hold:` for a long-press, `type:`, `waitfor:`, `wait:`,
`eval:`, `shot:`) and writes a PNG per `shot:`. A hook in `.claude/settings.json`
refuses `inspect-ui`'s `shot`, `act` and `sweep` in this repo, since a shot from it is
none of the following:

- **The installed app on the owner's devices**, as the bridge's `viewport-trace:` lines
  report them: iPhone 393×793 @3x with a 34px bottom inset (the page starts below the
  status bar, so compare with a device screenshot from the app's content down); iPad
  1366×992 landscape or 1024×1334 portrait (`--device ipad`, `ipad-portrait`) @2x with
  25px. Safari's UA, touch, and `display-mode: standalone`, which Chrome's media
  emulation doesn't apply, so the script rewrites it to `all` in `matchMedia` and the
  page's `@media` rules.
- **Apple's fonts.** The CSS asks for `-apple-system`, `BlinkMacSystemFont`,
  `system-ui` and `ui-monospace`, which Linux lacks (the body fell through to plain
  monospace, 7–13% narrow). `bun run shoot setup` installs SF Pro and SF Mono into
  `~/.local/share/fonts/apple` and writes `~/.config/fontconfig/conf.d/60-portkey-ios.conf`,
  aliasing the system names to SF Pro Text (the cut iOS uses below 20pt; the variable
  `SF Pro` renders Display widths in Chrome) and SF Mono, with `binding="same"`, without
  which Chrome skips the substitute. Every run checks this first. `fc-match` reads a `-`
  as a size separator: test `'system\-ui'`, not `system-ui`.
- **iOS text tracking.** `scripts/ios-text.js` runs in every page: Core Text applies the
  font's size-dependent tracking (`trak`: −0.15px at 14px, −0.23px at 15px), Chrome
  doesn't. Against the owner's iPhone screenshots, 16 strings at 11–16px came out within
  0–1.6% of the device's widths, 0.6–3.8% wide with the fonts alone.

Measure text-dependent geometry with `eval:` steps, not `inspect-ui measure`, for the
same reasons.

## Comparison board

For a change that plays out over time (waits, transitions, sends), show the owner
production and the candidate side by side as stills, not as two live prototypes to
toggle between. One static page, one section per scenario: production on the top
row, the candidate below, each column the same moment after the trigger (e.g. 0.7s,
3s, 14s), blue outlines on what changed with numbered notes under the strip, a
"What changes" summary on top and an "Unchanged" section at the bottom. A script
drives the real app on the fixtures bridge with `bun run shoot` steps, takes
each screenshot at its moment (`shot:`), and records the outlined elements' boxes so the
page can draw them.

Reference: `proto-board/` on the `prototype/wait-states-final` branch (commit
`f6e9bf1`; PR #21's description links its frames).
Its `capture.ts` depends on that branch's prototype hooks (a `?v=` variant switch
and a `/__proto/net` network simulator), so copy the shape, not the script. The
board's `shots/` pairs are also the screenshots to hand `portkey-ux-reviewer`.

## Gotchas

- First `session open` after Chrome auto-launch can report SESSION_STALE —
  re-open.

## Real Claude TUI lab

For behaviour that needs real Claude Code TUI states (dialogs, mid-turn switches,
hook events) without touching live sessions, the inbox, or the phone:
`scripts/lab.sh up [claude args…] | say <text> | bridge | down` (usage in its
header). `up` prints the session id and its events log; `bridge` prints a URL to
drive with `bun run shoot` as in the loop above.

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
