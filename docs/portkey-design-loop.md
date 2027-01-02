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
3. **Touch, one thumb; on a Mac, the keyboard.** Put a control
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

1. From the feature worktree on the Linux VM, run `c0 dev up` with the mode the change needs
   ([Which mode](#which-mode)). The modes run side by side, one bridge each per worktree.
2. Drive and screenshot the printed **Local** URL with `bun run shoot <url> [step…]`
   ([Screenshots](#screenshots)) and review the shots with `portkey-ux-reviewer`.
   `inspect-ui` is for `a11y`, `audit`, `console` and `net` only.
   Share the **Phone** URL for review in a browser tab, saying which mode it is, why, and on
   live, which taps change real sessions.
3. Edit the worktree, refresh for frontend changes, or run `c0 dev restart` for
   backend changes. Both URLs stay the same across a restart, and `c0 dev up` gives the same
   ones again after a stop or the expiry (12 hours, `--live` 14 days) (one pair per worktree and mode). For PR verification,
   check the clean worktree matches the pushed commit, restart, then check
   `/checkout`. A dev bridge follows local edits even after you share its URL.
4. `c0 dev list` shows the links. `c0 dev down` and `restart` act on this worktree's one dev
   bridge; with several running they refuse until you name one (`c0 dev down --fixtures`), so
   the link the owner has open stays up. Stop them all before removing the worktree.
   See [dev bridge lifetime and shared state](portkey.md#which-checkout-the-bridge-runs).

On a Mac, where `c0 dev` doesn't run, a fixture bridge starts with
`CLAUDE0_BRIDGE_FIXTURES=1 CLAUDE0_BRIDGE_PORT=0 bun run bin/claude0.ts bridge`.

## Which mode

Pick by what changed. Many changes need no link at all.

| What changed                                                | The owner's link                                                                       | Your own checks |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------- |
| How things look or read (list, thread, layout)              | `--live`: real sessions show the long names, huge threads and odd states samples miss  | fixtures        |
| Something that sends, stops, archives or deletes            | `--sandbox --with <ids>`: a real Claude beside copies of a few of the owner's sessions | `--stand-in`    |
| A state that's hard to catch (errors, dialogs, many agents) | fixtures or `--stand-in`, set to that state                                            | the same        |
| Nothing a person sees or taps                               | none: report the test result                                                           | tests           |

- **Live** acts on the real inbox and tmux, and even opening an unread thread clears attention.
  Agents never drive it.
- **`--with` copies** show as archived threads, so a feature that needs both the whole inbox and
  risky actions is reviewed live, with the real taps named.

## Screenshots

`bun run shoot` is the only way to screenshot portkey; usage and steps are in
`scripts/shoot.ts`'s header. A hook (`.claude/hooks/no-inspect-ui-shots.sh`) refuses
`inspect-ui`'s `shot`, `act` and `sweep` in this repo: they draw a Linux desktop Chrome.
Each shot is the installed home-screen app on the owner's device:

- **Device sizes** were read on the owner's devices (`innerWidth`, `innerHeight` and the safe-area
  insets in the installed app): iPhone 393×793 @3x with a 34px bottom inset, iPad 1366×992
  landscape or 1024×1334 portrait @2x with 25px. The page starts below the status bar, so compare
  with a device screenshot from the app's content down. Re-measure when a device changes.
- **Fonts:** `bun run shoot setup` installs Apple's SF Pro and SF Mono and writes
  `~/.config/fontconfig/conf.d/60-portkey-ios.conf`; every run checks it. Without them a
  Linux Chrome drew the body in plain monospace, 7–13% narrow. `fc-match` reads a `-` as
  a size separator: test `'system\-ui'`, not `system-ui`.
- **Text widths** came out within 0–1.6% of the owner's iPhone screenshots across 16
  strings at 11–16px, with `iosTracking()` adding the tracking Core Text applies and Chrome
  doesn't (`installedApp()` beside it is the display-mode patch). Measure text-dependent geometry with `eval:` steps, not
  `inspect-ui measure`, which has neither the fonts nor the tracking.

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

## Sandbox

For behaviour that needs real Claude Code TUI states (dialogs, mid-turn switches,
hook events, bridge sends) without touching live sessions, the inbox, or the phone:
`c0 dev up --sandbox [--with <session-id>…] [-- <claude args>…]`, e.g.
`-- --model haiku`. It prints the dev bridge's URLs and the sandbox
Claude's session id; drive the URL with `bun run shoot` as in the loop above.

`c0 dev up --stand-in` is the same sandbox with the tests' scripted Claude
([testing](testing.md#the-stand-in-claude)) in place of the real one: no quota, and the same
result every time. It follows only the prompts the tests use ("Reply with just: WORD", "Run
exactly this Bash command: …", 'Ask me one question "…" with options A, B.', "Think until I stop
you."), answers OK to anything else, and takes a question's answer as its number. With both
running, name one: `c0 dev say --stand-in …`.

- **Keys and screen:** address a Claude by session, never by window: an archive and
  restore moves it to a new, unselected window. `c0 dev say [--session <id>] <text>` types
  the text into that session's pane, presses Enter, waits for the turn and prints the reply, or
  the question, permission prompt or dialog Claude stopped on (`replyTo`, `src/dev/reply.ts`). It
  exits 1 with the screen when no turn starts or the wait (90s, `--timeout <s>`) runs out;
  `--no-wait` is for a slash command or a message sent mid-turn. `c0 dev pane [<id>]` prints the pane
  id, found through the `panes/` files the SessionStart hook writes. Both default to the
  sandbox's one live Claude pane, which follows a `/clear` and a restore; with several they
  refuse and list each pane's session. `c0 dev tmux <args>` runs tmux on the sandbox's server:
  `c0 dev tmux send-keys -t "$(c0 dev pane)" Escape`,
  `c0 dev tmux capture-pane -p -t "$(c0 dev pane)"`. An idle `keep` window holds the
  tmux session open while the Claude is archived. A fork's pane file names its parent
  (ADR 25), so `--session <parent>` with a fork open refuses too. `c0 dev tmux` refuses an
  empty `-t`, so a failed `$(c0 dev pane)` never lands on the current pane.
- **claude0 code against the sandbox:** `env $(c0 dev env --sandbox) bun run bin/claude0.ts …`,
  or `--stand-in`. When `c0 dev env` refuses, it prints `false`, so `env` runs that and never
  the command on the real state.
- **What stays in the sandbox:** Claude runs with `CLAUDE_CONFIG_DIR` in the sandbox, so
  its trust entry, transcripts, `/model` and `/effort` writes and settings live there;
  of `~/.claude/settings.json` only the `statusLine` is copied. The claude0 hooks are this
  checkout's, writing into the sandbox's claude0 directory, and the daemon's discovery
  pass runs on the sandbox every 3s, its search index pass every 30s. `c0 dev down` deletes all of it.
- **What doesn't:** `--sandbox` is a real Claude with your files and network. It starts in an
  empty git repo, but anything it runs reaches the real filesystem.
- **Not in the sandbox:** the monitor and the sidebar, so no ⚡ attention, window-name
  prefixes or snooze wakes.
- **`--with`** copies those sessions' transcripts in, so the sandbox bridge renders real
  threads (archived) without live data. Copies are private to the sandbox; never put
  screenshots of them on a PR (the repo is public).
