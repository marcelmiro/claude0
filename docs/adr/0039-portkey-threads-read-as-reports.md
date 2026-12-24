# 39. Portkey threads read as reports; charts come from hinted tables

Date: 2026-12-17
Status: accepted; amended 2026-12-20 (one exchange per human prompt, its footer under the newest reply; the footer opens as an outline of steps); amended 2026-12-21 (only the newest reply stays in view; the turns before it fold into one row); amended 2026-12-24 (the session text keeps only rules with a measured effect)

## Context

Portkey drew a session the way the terminal does: every tool call a chip and every note a
bubble, with the final answer in a chat bubble at the end. On a phone, the owner
skims these threads rather than following them live, so the answer they came for sat at
the bottom of a column of plumbing. Other agent apps render the answer as a document with
charts (T3 Code draws charts through an `html_render` MCP tool plus a system-prompt
instruction).

Charts need Claude to emit chartable data, and the owner codes mostly in Claude Code on a
Mac, so whatever Claude emits for the phone also shows in the terminal. A prototype
compared four layouts, then two ways to carry a chart, on a live session, with the
terminal's own screen beside each one (branch `prototype/report-view`):

- A JSON chart block draws the best chart, but in the terminal it's a block of JSON to skim
  past. Rejected by the owner.
- A markdown table with a one-line `<!-- chart: bar -->` comment above it. The terminal
  shows the table, which it renders well, and the phone draws the chart from the same
  cells. Chosen.

## Decision

- **An exchange is the unit.** A human prompt and everything until the next one. Claude
  turns that background notices or peer messages start belong to it, not to exchanges of
  their own: a session that fans out work would otherwise read as a column of "Worked 8s"
  rows. Each turn's reply is the trailing run of its text-only assistant turns, rendered as
  a document: full width, unboxed, with natively selectable text. Only the newest reply
  stays in view: the turns before it fold into one row under the prompt, since stacked
  replies left no telling where the latest one started, and the newest is the one that
  carries the state (29% of exchanges held two or more replies, 14% five or more; 89% of
  the earlier ones ended `Running:`). A question an earlier reply asked folds with it; the
  newest reply is told to restate what's still open. An answered question, a `!` command, a
  teammate report and a failed notice stay in view with the turn they belong to, because
  they're conversation, not work.
- **One footer row per exchange, under the newest reply.** It folds every turn's tool
  calls, the notes between them and the routine notices: "Worked 1m · 7 steps". With
  several replies no single row can sit in time order, so the footer is a total, where a
  receipt goes. While a turn runs it is the live row, in the same place: the elapsed time,
  the step count, the running turn's latest note and its call in flight; while it's
  waiting on you, that note in full. While only background work the exchange started
  remains, it reads "Waiting on N background tasks".
- **Turns come from Claude Code's own turn numbers** (`turnPosition.turnIndex` on each
  record that starts one), not from counting notices: several notices delivered together
  start one turn. A compaction's number can't place it (Claude Code stamps the running
  turn's or the one before), so a `/compact` opens an exchange and an autocompaction stays
  inside the prompt's report.
- **The footer's time and the live timer are active time**: each turn from its first
  record to its last, minus waits on a question or a plan approval. The idle gaps between
  turns count for nothing.
- **Charts come from hinted GFM tables.** Every Claude session in a tmux pane is told the
  convention at start, through the SessionStart hook's output. A table that can't be
  charted honestly stays a table (the criteria: docs/portkey.md § Charts).

## Consequences

- Every session in a tmux pane carries the text in `src/session-context.md` (about 550
  words), including "make the final reply self-contained", since notes now fold away; a
  rule with no measured effect is dropped (`scripts/reply-shape.ts`). Nested `claude -p`
  runs and claude0's own `claude -p` calls don't get it.
- The terminal shows a `<!-- chart: … -->` line above a hinted table.
- Opened, the footer reads as steps: each note leads the calls made after it, so the
  work reads by what Claude said it was doing, not as a column of identical chips (most
  Bash chips read "cd /home/…"; every Bash call carries a description, which labels it).
- The tool calls are one tap away, not on screen. Following a run step by step on the
  phone now means opening the live row.
- An exchange that ends on a tool call, or is interrupted, folds like the rest and has no
  document.
- Opening the footer shows the work below the answer it led to, like a receipt.
- On a transcript older than Claude Code's turn numbers, a notice after Claude has spoken
  starts a turn, and a teammate delivery still opens an exchange of its own.
- A permission prompt or a phone approval hold counts as work: Claude Code records no
  moment of approval, and the call's result lands only after the approved tool has run.
  Only sessions outside auto mode see these.
