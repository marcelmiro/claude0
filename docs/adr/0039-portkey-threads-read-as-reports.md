# 39. Portkey threads read as reports; Portkey draws the charts, Claude everything else

Date: 2026-12-17
Status: accepted; amended 2026-12-20 (one exchange per human prompt, its footer under the newest reply; the footer opens as an outline of steps); amended 2026-12-21 (only the newest reply stays in view; the turns before it fold into one row); amended 2026-12-24 (the session text keeps only rules with a measured effect); amended 2026-12-29 (the Worked row stands over the newest reply, not under it); amended 2027-01-01 (a message sent mid-turn starts an exchange of its own; older reports fold to their first paragraph and closing line); amended 2027-01-02 (Claude draws what isn't a chart, as SVG; charts gain a timeline)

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

- **An exchange is the unit.** A message from the user and everything until the next one, also one sent while
  Claude works: what Claude wrote before it stands above it, so the thread keeps the order things were said in. Claude
  turns that background notices or peer messages start belong to it, not to exchanges of
  their own: a session that fans out work would otherwise read as a column of "Worked 8s"
  rows. Each turn's reply is the trailing run of its text-only assistant turns, rendered as
  a document: full width, unboxed, with natively selectable text. Only the newest
  stays in view, as it carries the state and is nearly always the one that matters. The turns
  before it fold into one row, since stacked replies left no telling where the latest one
  started. The cost: of 155 prompts with two or more replies, the longest was not the newest in
  44, and is a tap away there. One being read as a newer comes stays. A question a
  folded reply asked folds with it; the newest reply is told to restate what's still open. An answered question, a `!` command, a
  teammate report and a failed notice stay in view with the turn they belong to, because
  they're conversation, not work; what the user said never folds.
- **Older reports fold** to their first paragraph and their `Needs you:`, `Running:` or `Done:` line, or, of several replies, to the
  first paragraph of the one that answered the message; the newest stays
  whole. Going back through a conversation means finding a place first, and whole reports put one message on a
  screen. The cost: a tap to read one, and an opening line that misleads now and then (4 of 60 read).
- **One row per exchange, over the newest reply.** It folds every turn's tool calls, the
  notes between them and the routine notices: "Worked 1m · 7 steps". It is a total, and
  stands where the live row stood: while a turn runs that is "Working", the elapsed time and
  what Claude is running, with the running turn's latest note in full under it, where the
  reply will land. The work, then the answer, as the thread reads everywhere else. While only
  background work the exchange started remains, it reads "Waiting on N background tasks".
- **Turns come from Claude Code's own turn numbers** (`turnPosition.turnIndex` on each
  record that starts one), not from counting notices: several notices delivered together
  start one turn. A compaction's number can't place it (Claude Code stamps the running
  turn's or the one before), so a `/compact` opens an exchange and an autocompaction stays
  inside the prompt's report.
- **The Worked row's time and the live timer are active time**: each turn from its first
  record to its last, minus waits on a question or a plan approval. The idle gaps between
  turns count for nothing.
- **Charts come from hinted GFM tables, drawn by Portkey.** Every Claude session in a tmux pane is told the
  convention at start, through the SessionStart hook's output. A table that can't be
  charted honestly stays a table (the criteria: docs/portkey.md § Charts).
- **Claude draws everything else**, a flow, a layout or a screen sketch, as SVG in a fenced `drawing` block
  (docs/portkey.md § Drawings). Having it draw the charts too was tried and dropped: the same ranking took 165
  characters as a marked table and about 1,170 as a drawing, and a drawing can't use an iPad's width, show a
  value on a tap, or look the same twice. Mermaid was considered for the rest: a large library that draws flows
  but no screen sketches.
- **Both are text in the reply, not a tool call.** Everything before the last tool call folds away, so a picture
  made by a tool has to be made first and then pointed at from the reply, and kept somewhere besides the
  transcript. What a tool adds is a check that it draws: in a trial of 22 replies all 12 charts did, and a
  drawing that wouldn't shows as code.

## Consequences

- Every session in a tmux pane carries the text in `src/session-context.md` (about 700
  words), including "say again what the user needs from the earlier replies", since those fold away. It names
  what to repeat, because "stands on its own" alone wasn't enough: of 60 exchanges read, 10 of the 31 with
  earlier replies had lost an answer, an outcome or a correction, and no open question, the one kind it named. A
  rule with no measured effect is dropped (`scripts/reply-shape.ts`). Nested `claude -p`
  runs and claude0's own `claude -p` calls don't get it.
- The terminal shows a drawing's source, and a `<!-- chart: … -->` line above a hinted table.
- Opened, the row reads as steps: each note leads the calls made after it, so the
  work reads by what Claude said it was doing, not as a column of identical chips (most
  Bash chips read "cd /home/…"; every Bash call carries a description, which labels it).
- The tool calls are one tap away, not on screen. Following a run step by step on the
  phone now means opening the live row.
- An exchange that ends on a tool call, or is interrupted, folds like the rest and has no
  document.
- Opening the row shows the work above the answer it led to, oldest first.
- On a transcript older than Claude Code's turn numbers, a notice after Claude has spoken
  starts a turn, and a teammate delivery still opens an exchange of its own.
- A permission prompt or a phone approval hold counts as work: Claude Code records no
  moment of approval, and the call's result lands only after the approved tool has run.
  Only sessions outside auto mode see these.
