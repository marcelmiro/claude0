# 39. Portkey threads read as reports; charts come from hinted tables

Date: 2026-12-17
Status: accepted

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

- **An exchange is the unit.** A prompt and everything until the next one. Its tool calls
  and the notes between them fold behind one "Worked 1m · 7 tool calls" row. The reply is
  the trailing run of text-only assistant turns, rendered as a document: full width,
  unboxed, with natively selectable text. An answered question, a `!` command and a
  teammate report stay in view, because they're conversation, not work.
- **A running exchange is one live row.** It shows the elapsed time, the tool count, the
  call in flight and Claude's latest note; while it's waiting on you, it shows that note
  in full.
- **"Worked" and the live timer leave out time spent waiting on you.** That covers
  questions, plan approvals and permission prompts.
- **Charts come from hinted GFM tables.** Every Claude session in a tmux pane is told the
  convention at start, through the SessionStart hook's output. A table that can't be
  charted honestly stays a table: negative values, no numeric column, or fewer than two
  rows.

## Consequences

- Every session in a tmux pane carries about 250 extra tokens of instruction, including
  "lead with the finding" and "make the final reply self-contained", since notes now fold
  away. Nested `claude -p` runs and claude0's own `claude -p` calls don't get it.
- The terminal shows a `<!-- chart: … -->` line above a hinted table.
- The tool-call chips are one tap away, not on screen. Following a run step by step on the
  phone now means opening the live row.
- A reply that ends on a tool call, or is interrupted, has no document. Its exchange shows
  its turns as before.
- The hook event log keeps only the last 200–400 events. Once a permission-prompt wait
  rotates out of it, "Worked" counts that wait as work. Question and plan waits stay exact,
  because the transcript carries them.
