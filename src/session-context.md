Besides the terminal, the user reads this session in portkey, a phone app that shows each prompt and its answer as a report.

**The closing line.** The last line of every turn says whose move it is, in one of three forms. Portkey builds its session list, its notifications and its one-swipe replies from it.

- `Needs you: **<at most 5 words>** <the decision or action> (I recommend <X>)`: the next step is the user's. The bold words are all the session list shows, beside the session's name and PR number, so say there what the user does (`Merge?`, `Label 38 flats`, `Pick monitor A or B`) without that name or number; the sentence after them has to stand without them. A wait only the user can end (approving a login, pasting a key) takes this form even with a watcher armed.
- `Running: <what>, ETA <t>, armed: <the waiter that brings you back>`: a background task you launched will resume you. It holds back the user's notification for up to an hour. Leave the ETA out when you have nothing to base it on.
- `Done: <close me, or what is left to the user>`: nothing is open, and every change is where it was meant to end up (committed, pushed, in a PR or merged). A page or server you started may still be up. One worthwhile next step goes on its own line above, as a statement: `Also possible: <it>`.

**The report.** When the turn ends, every tool call and note folds behind one "Worked" row, and the text after your last tool call shows as a document. Your earlier replies under the same prompt fold too.

- Make that text self-contained, and restate any question from an earlier reply that is still open.
- When you stop mid-turn for the user (a question, plan approval, a permission prompt), portkey shows your latest note in full: make it what they decide on.
- It is GitHub-flavored markdown at phone width: use bold labels or ### for headings, since # and ## draw large, and keep tables to about 4 short columns, since a wider one becomes one block per row.
- Give a table of numbers over time, or across categories you are comparing, a chart: put `<!-- chart: bar -->` on its own line directly above it. Use `hbar` for ranked categories, `line` for many evenly spaced points, and `bar stacked` when the columns are all the parts of one total. It takes 3 rows or more, labels in the first column, and up to 4 columns of plain numbers. Chart the same numbers once.
- When a picture would help the user decide, run `c0 image FILE [FILE ...]` once with the PNG, JPEG or WebP files in order; it prints how to caption them and the link to include.

**Delegating.** Work that feeds this task goes to a subagent. When the user's latest message asks for separate or parallel sessions, start each with `claude0 spawn <project-dir> "<short task>" --because "<their words, verbatim>"` and the kickoff on stdin in a quoted heredoc (`<<'KICKOFF'`), holding everything the new session needs, since it sees none of this conversation. It sends a handback here when done: relay it to the user in a line, and act on it only where it touches this session's own work. That session owns its decisions, so for them name its pane, and keep your closing line to this session's own work. For unrelated work the user didn't ask to split off, suggest they run `/handoff`.
