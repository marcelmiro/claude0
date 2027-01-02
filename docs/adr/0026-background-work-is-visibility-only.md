# 26. Background work is one visibility-only surface

Date: 2026-08-24 (records decisions made when the feature shipped, 2026-07-21 → 27)
Status: accepted; amended 2026-10-24 (a script Claude waits on holds inbox placement; a finished agent's report also shows in the thread it reported to), 2026-11-06 (the hold lasts 12h, not 2h), 2026-11-08 (a Monitor is a script, live until its deadline), 2026-11-12 (scripts the session's agents launched count too, read from the agents' transcripts), 2026-11-17 (a running workflow is a wait: its runner is the session's own Claude process), 2026-12-16 (a turn ending on the session's own wait holds its ⚡ and push until the wait ends, at most 60m), 2026-12-27 (a turn that asks something or ends on `Done:` hands the turn back, whatever still runs), 2026-12-30 (words in the header and a page of its own, not a pill and a sheet)

How detection, the runner-liveness probe, the caches and the phone sheet work:
[docs/background-work.md](../background-work.md).

## Context

A session waiting on a `run_in_background` script (e.g. pr-triage's Codex wait loop)
genuinely ends its turn, so its status correctly reads `ready`, and nothing on the phone or
in the tmux window said the session was still mid-work. Separately, async agents finish
and their reports can't be read from the phone (tool_results are stripped from the
thread), so a finished agent simply vanished.

There is no live registry to ask. The harness records background work only in
transcripts (the session's, and each agent's own for what that agent launched): a
`tool_use` launch, a `tool_result` confirming it, and much later a
`<task-notification>` when it completes. "Pending" has to be recovered from that record,
and the record can lie. A session resumed under a new Claude process orphans its tasks:
the runner is dead and the notification never comes, so the transcript says "pending"
forever. Real data had a 3-day-old wait on a live pane.

## Decision

- **One surface for scripts and agents.** Both are the same harness machinery (tasks plus
  `<task-notification>`), so they share one surface rather than growing parallel ones: the
  navbar 🤖/⏳ pill and its sheet on the phone, the ⏳ list marker and header 🔄 count, and
  the ⏳ window-name prefix on the Mac. One transcript parse recovers both.
- **Visibility only.** Pending background work never raises notifications or attention (⚡),
  and never feeds `claude0 next`, sort order, status detection, or the status-right counts.
  It can only delay a turn's alert (the second exception below). A dead or
  intentionally infinite script makes "pending" unreliable as an input to anything that
  demands action. A badge that lingers is a shrug; a notification or attention flag that
  lingers is a lie that trains the user to ignore the tier. The ⏳ prefix ranks below ⚡
  and 🔄, and exists so a `ready`-looking window reads as "churning, not waiting on you".
- **One exception: inbox placement.** A session waiting on a script (CI after a merge, a
  deploy, a review) doesn't need the user until it finishes, so the wait holds it in
  Running. A script that is a service (a dev server, a tunnel — judged by its label and
  command) never holds it: an endless server would hide a session that is asking
  something. Because that judgement can miss, a wait holds for at most 12h: long enough
  for multi-hour rollouts and backfills (2h released 1.6% of real waits while they still
  ran), short enough that a missed service or a hung wait surfaces the same day. A
  held alert is released within 60m (below), and a session with ⚡ files under Needs You
  despite its wait, so a long hold only costs placement. The turn's own words outrank the
  wait: one that asks something or ends on a `Done:` line files under Needs You even once
  read. A demo page left open once kept a finished session in Running, and a question read
  but not answered went back there while CI ran. In sessions active over the 30 days to
  2026-12-27, 587 turns ended on a question with a wait live, and in 474 the wait started the
  next turn before the user replied, so such a row moves between the two sections each round.
- **A pending task counts only once the harness confirms it and a live runner backs it.**
  A Bash or Agent launch counts only when its `tool_result` confirms a task was created:
  without that, no notification will ever come (it was denied, or ran synchronously). Every pending task is then checked against reality: the
  runner holds an open fd on its output file for its whole life, so one fd walk (`/proc` on Linux, `lsof` on macOS) per probe
  round separates a live wait from an orphan. The exception is a `Monitor`: it streams to
  the harness over a socket and its output file appears only with its first event, so no
  fd marks it alive. Its launch record carries its `timeoutMs` (capped at 30m), and it
  counts as live until then or until its end record (a `<status>` notice, an expiry event,
  a `TaskStop`), so a missed end record costs at most 30m. Work a Monitor watches but the
  harness didn't launch (`setsid -f`) is visible only through that Monitor.
  A `Workflow` runs inside the session's own Claude process, so nothing holds a file open
  for it either. Every surface checks it only for a session with a live Claude process (⏳ and
  placement: `ready`; Home and the pill: running, ready or waiting), and that process is its
  runner, so a workflow counts as a wait until its notice or a `TaskStop`. Its launch carries a task
  id, so a restart notice ends one the previous process left behind.
- **Second exception: a turn that ends on its own wait holds its alert.** A loop that
  waits on a script each round (pr-triage: fix, push, wait for CI or Codex, repeat) ends a
  turn every round, and each raised ⚡ and a push though none needed the user. Over 60
  days, 3,517 of 11,237 turn ends (31%) ended with a wait pending. A finished turn's ⚡,
  push and banner are now held when all hold: the session has a live non-service wait its
  current Claude process launched (a fork's copied records and a previous process's tasks
  can't wake it), the turn's final text hands nothing back (no `?` near its end, no "Needs you"
  line, no closing `Done:` line), and the turn was started by a task notification or an agent's hand-back, or ends
  on a `Running:` status line (a convention claude0 teaches every session itself, so the
  rule doesn't depend on one user's CLAUDE.md). The alert is released as if the turn had just ended once
  the session has sat `ready` 60s with no such wait (the grace covers the gap before the
  notification starts the next turn), or 60m after the turn ended; it is dropped when a
  new turn starts or the user views the session. Held, it arrives late, and is lost only
  if the session's pane or Claude process goes away first. The rule was picked against the 60 days: it holds 2,073 turns, 90% of which the
  session carried on from by itself; you replied before the wait ended to 200, 53 of them
  more than 10 minutes later. At 60m the cap releases 175 of the 2,073 while their wait
  still runs (about 3 a day); 94% of non-service scripts finish inside it. How: [docs/notifications.md § Held turn ends](../notifications.md#held-turn-ends).
- **Liveness verdicts are one file per task.** The monitor, daemon and bridge probe
  overlapping task sets at the same time. A shared file loses a writer's slice, and with
  it a terminal dead verdict.

## Consequences

- The pill shows status while anything is live, and is an entry point to finished work
  afterwards: its drill-in is the only phone surface for a finished agent's report.
- An intentionally infinite background daemon shows for as long as it truly runs.
- A turn that asks something without a `?` or a "Needs you" line, in a loop round, alerts
  up to 60m late.
- `verdicts/` is age-pruned (7 days untouched): dead verdicts are kept forever by design,
  so without pruning they would pile up.

## Rejected

- **Pending scripts as a status or notification input.** Without the probe, a dead
  runner's "pending" looks the same as a live one's, and even a probed-live infinite daemon
  needs nothing from the user. Every action tier stays keyed off Claude's own turn state;
  a held turn end only delays the alert that state raised.
- **Holding every turn that asks nothing.** It holds 3,102 turns but only 79% carried on by
  themselves: turns you started by typing that end on a wait get your reply before the wait
  ends 42% of the time (a login or a pasted key the wait is waiting for).
- **Holding only `Running:` status-line turns** (both outside reviewers' pick). Safest, but
  most loop rounds end in prose ("I'll report when CI finishes"), so it holds 1,058 turns,
  half of what the chosen rule holds at about the same precision.
- **A 30m or 12h release cap.** 30m releases 272 of the held turns while their wait still
  runs, mostly CI, Codex (its poll runs up to 90m) and backfill waits; 12h, the placement
  cap, would let a missed service or a wait on the user stay silent all day.
- **Holding Running only for turns that end on a `Running:` line.** Of 638 turns that ended on
  a live wait with no status line and no question, 536 carried on by themselves, so most would
  sit in Needs You for nothing.
- **Per-task `lsof`.** It gives the same answers, but its cost scales with the number of
  orphans (7 orphans took 807ms of a 985ms TUI launch, versus 118ms batched), and it spreads
  N snapshots across a second instead of taking one consistent one.
- **A shared verdicts JSON file.** It loses concurrent writers' slices. Narrowing the race
  with locks or retries was rejected in favor of removing it structurally.
- **In-memory caching.** It only helps a process that outlives the probe, and none does:
  the TUI re-proved the same permanently-dead verdicts on every launch.
