# Typing into a Claude pane

How the bridge's typing paths fit together: the pre-flight they share, what happens to
text already in the input, and the Claude Code behavior they're calibrated against. Each
function's own docblock carries its lab findings — read it before changing it: `core/input-box.ts`
reads the box, `core/input-keys.ts` types into it, and `core/send-message.ts`, `core/interrupt.ts`,
`core/message-queue.ts` and `core/rewind.ts` build on those. The never-do rules are in CLAUDE.md's "Sending keys to a Claude pane".
Decisions: [ADR 6](adr/0006-wrapping-claude-code.md) (guarded keystrokes),
[ADR 9](adr/0009-interrupt-revert-mirroring.md) (interrupt mirroring),
[ADR 12](adr/0012-bang-commands.md) (shell mode),
[ADR 31](adr/0031-dialogs-covering-the-input-box.md) (dialogs).

## Pre-flight (`prepareInput`)

`sendMessage`, `setSessionModelEffort` and `rewindSession` all run it before any key. The
order matters — each step clears a widget that would swallow the next step's keys:

| #   | Step                                                                      | Function                                                           | Refuses with                                                 |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------ |
| 1   | A framed input box is on screen, no card over it (else ⇒ a dialog)        | `inputBox`                                                         | `no-input-box`                                               |
| 2   | Hand focus back from the agent list / footer task item                    | `releaseAgentList` (`agentListFocused`, `footerFocused`)           | `agent-list-focused`                                         |
| 3   | Dismiss background-task notification rows                                 | `clearNotificationRows`                                            | `notification-clear-failed`                                  |
| 4   | Leave an empty shell mode; stash a typed one (cut the phone's "use" copy) | `shellModeInput`                                                   | `stash-occupied`, `draft-clear-failed`, `shell-clear-failed` |
| 5   | Classify the input, ghost text dropped                                    | `flattenStyled`, `inputPending`, `isSubmittedText`, `stashPresent` | `stash-occupied`, `stash-cut-failed`                         |

After the keys, `boxTookKeys` looks for them in the box before the Enter that submits them, and refuses with
`not-typed` when they went elsewhere: a screen the pre-flight doesn't know, or a lone `?`, which opens
Claude's shortcuts.

Claude scrolls a box taller than `height / 2 - 5` rows (15 in a 40-row pane) and counts the hidden rows
on its rules, `─── ↑ 46 more ───` above and `─── ↓ 13 more ───` below; its first row in view then has no
`❯` (2.1.358, full-screen, Claude's default). A capture holds only part of such a draft, so it is stashed
whole like any other, the phone can't "use" it, and a leftover prompt is recognised by any part of it.
In Claude's old non-full-screen mode a box taller than the pane has no top rule on screen, and step 1
refuses the send.

The bridge runs everything that types into one session's pane in the order it was asked for
(`inOrder`, `bridge/key-queue.ts`), Stop included. And a pane is a session's only while its Claude
runs there (`pickPane`): after an exit, Claude's last frame still shows an input box over the shell.

Step 5 yields a `DraftAction`, which `buildSendPlan` turns into the first send step:

- `none` — empty input.
- `discard` — cut with `killInput`, never restored; Ctrl+Y at the Mac recovers it. Three
  cases: a leftover of an already-submitted prompt (Claude itself puts text back on
  `/rewind` and on a pre-stream interrupt); for a message send, the draft portkey's "use"
  copied (`usedDraft`) while the message still carries it; and a plain draft on top of a
  held stash (below). A used shell draft is cut earlier, in step 4 — C-e C-u empties its
  one-row `!` prompt, since `killInput` can't see shell mode — so step 5 then sees `none`.
- `stash` — a real Mac-side draft, set aside with Claude's own Ctrl+S (`stashInput`), shell
  drafts included. A failed stash aborts the send with `draft-stash-failed`; a pane that closes at a later step, with `no-pane`.

A phone send leaves the Mac's draft stashed, not in the box, for one send: the next message
send that finds the box empty with a stash held pops it (Ctrl+S) and cuts it into the kill
ring, whoever stashed it (`cutHeldStash`); C-y at the Mac recovers it, a shell draft without
its `!`. A stash the cut can't take whole (`macOnly`) goes back with Ctrl+S and stays. Model
switches and rewinds never cut it. Claude pops a held stash back
into the box on every submit, so `sendMessage` and `setSessionModelEffort` stash it again
right after (`restashAfterSubmit`; the model switch only once its confirmation is read, as
the marker shares the toast's row). A held stash also changes the image submit's retry: the
box refilling with the stash is the submit taking (`submit` step `held`), not a dropped
Enter — a retry Enter there sent the Mac's draft as a second message.

Ctrl+S never runs over a held stash: it destroys the older stash. So a draft on top of one
is cut instead, when `killInput` can take it whole and it holds no paste or image
placeholder; otherwise the send refuses with `stash-occupied`. A shell draft on top of one
refuses too, unless it is the used copy (cut as above).

Rewind is stricter than send: it discards a leftover but refuses a real draft with
`draft-present`, and refuses `stash-occupied` even without one, because the rewound prompt
overwrites the input and a completed `/rewind` loses the stash. The bridge logs every
`stash-occupied`/`draft-present`/`stash-cut-failed` refusal and failed re-stash as a `mac-draft:` line.

Claude Code 2.1.337, lab-verified 2026-12-06:

- Ctrl+S on an empty box pops the stash back; on a shell draft it stashes it and leaves
  shell mode, and the pop returns it in shell mode.
- After a submit, or an enqueue mid-turn, a held stash is back in the box within 150ms; a
  queued message's later auto-submit doesn't pop a re-stashed draft.
- Ctrl+S over a held stash destroys the older one: neither Ctrl+Y nor Meta+Y brings it back.
- The kill ring holds several cuts: Ctrl+Y pastes the newest, Meta+Y steps to older ones.
  Ctrl+_ undoes a cut. Ctrl+L, though bound to `chat:clearInput`, doesn't clear the input.
- An unsent `[Pasted text #N]` exists only in the Claude process's memory; Ctrl+X Ctrl+E
  writes the draft with pastes expanded to `/tmp/claude-host-<uid>/claude-prompt-*.md` for
  `$VISUAL`/`$EDITOR`. `[Image #N]` stays a placeholder there.

Portkey shows the draft before a send: every transcript payload (full and `unchanged`)
carries `macDraft` — the box's real draft text, whether a stash is held, and whether the
text sits on a shell-mode prompt — read from one styled capture with no keys sent
(`macDraft`). It leaves out a message the bridge is mid-sending (`isOutgoingEcho`): a busy
session's hook events push between the typed text and Claude clearing the box after Enter,
and that capture would show the phone's own message as a Mac draft. It refreshes with the
payload, not on each Mac-side keystroke. The composer renders it as one row
(`MacDraftRow`; its docblock has when "use" shows); a stash alone shows a notice that the
next send cuts it — over-warning for a stash `cutHeldStash` keeps, since its text isn't on screen. "use"
marks the copied text (`claude0-mac-used`) and a send carries it as `usedDraft`, so
`prepareInput` cuts the Mac's copy rather than stashing it. Whether the phone may copy a
draft at all is the bridge's call (`MacDraft.macOnly`, "Mac only" on the row): the capture
holds a paste or image only as its placeholder, a scrolled draft only in part and a shell draft
only as its `!` row. The capture can't
mark a wrapped row, so `draftText` tells a typed newline
from a wrap by row width; its docblock has the rule.

## Where keys go wrong

The hazards behind each pre-flight step — `Down` into the footer, notification rows
eating keystrokes, the row-scoped `C-u`, the kill-ring chain, the cursor cell hidden while
the terminal is unfocused — are in the docblocks of `releaseAgentList`, `NOTIFICATION_ROW`,
`killInput` and `stashInput`, and the never-do rules in CLAUDE.md's "Sending keys to a
Claude pane". Lab-verified on 2.1.263–2.1.285.

Keys that don't help, so don't reach for them: Ctrl+End, Meta+>, Ctrl+Down, PageDown and
Meta+Down don't move the input's cursor (Ctrl+End scrolls the transcript, Ctrl+Down steps
the diff file list); End reaches only the row end; Ctrl+L doesn't clear the input (2.1.337 too).

Pinned by styled lab captures in `test/fixtures/viewport/` (`input-cursor-top`,
`input-cursor-wrapped`, `footer-focused`, `footer-focused-draft`, `stash-marker`, `stash-marker-draft` (2.1.326),
`shell-details`). Recapture a fixture when a Claude release changes the rendering.

## Interrupts (Claude Code ~2.1.x)

What Escape does to a running turn depends on whether any API bytes had arrived and
whether the input box was occupied:

| Condition at Escape                    | TUI shows                                                      | JSONL signature                                                                                  | Branch fate                              |
| -------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| Pre-stream + empty input               | **revert** — text moves back into the input box, nothing drawn | prompt record left as a childless **bare leaf, no marker**                                       | next send forks past it                  |
| Pre-stream + occupied input            | **keep** — message + `⎿ Interrupted` line; draft untouched     | prompt + `[Request interrupted by user]` marker, `interruptedMessageId: null`                    | stays; next send chains after the marker |
| Stream started (thinking deltas count) | **keep** — plus any partial text                               | marker with `interruptedMessageId` set; a thinking-only partial persists **no assistant record** | stays                                    |

- Escape with queued mid-turn messages interrupts the turn and the queue **auto-submits**
  as the next prompt. A second Escape changes nothing. Interrupted partial text persists
  with `isAbortedMidStream: true`. The auto-submitted records (2.1.327, one per queued
  message, linked through attachments) chain after the interrupt marker when Escape lands
  mid-stream — so until the reply starts the last one is the revert's bare-leaf shape.
  When Escape lands mid-tool, a write-order race (3 of 4 lab runs) hangs them off the
  interrupted tool_use instead, beside the rejected tool result and off the active branch.
  The live process still holds them (terminal and `/rewind` list them), but a resume
  rebuilds from the parent chain and drops them. So `parseActiveBranch`
  (`withInterruptSubmissions`) splices them in after the marker only while the session's
  live process started before the interrupt (`liveProcessStartedAt`, `core/session-state.ts`).
  That start time is part of the transcript `rev`, so the next read after a resume re-ships
  the thread. A resume writes no transcript line and logs no hook event, so an open phone
  only refetches on its next poll or push.
- `/interrupt` answers what the Escape did to the turn (`EscapeOutcome`, `types.ts`), and the
  phone acts on that alone. The thread can't tell it: a first answer has no record until its
  first block ends, so a turn that is still being written ends in the prompt, like a revert.
  `interruptSession` (`core/interrupt.ts`) settles it in this order:
  - `queued`: Claude's queue held messages at the Escape (`queuedAtEscape`: the queue up to a
    byte mark taken just before it, or the user's enqueue written right after it — Claude
    sometimes flushes the enqueue only with the Escape's auto-submit). The queue auto-submits,
    so nothing comes back and the session keeps running.
  - `kept`: the interrupt marker landed past the mark. It lands up to ~100ms after Claude's own
    status goes idle (2.1.x), so idle without a marker counts only after a settle time.
  - `reverted`: no marker, the prompt is the newest main-thread record, and either the input
    box holds it again or Claude is idle (`escapeOutcome`). It takes both signs: a background
    agent keeps Claude's status `busy` after the turn stopped, and a paste comes back as its
    placeholder. The reply names the prompt's text and
    timestamp.
  - Claude still running 3s later: the request fails with `still-running`, so a Stop that
    didn't take is never silent.
- `/interrupt` waits for a send still typing into the pane (`sendTracked`, `server.ts`), so an
  Escape never splits one. The phone sends nothing else to the pane until the answer: keys
  typed right behind an Escape made Claude miss it, and it went on writing.
- Escape during a compaction cancels it ("Compaction canceled.") and a queued message
  auto-submits ~0.3s later (2.1.329, lab run). A message queued during a compaction is
  enqueued with no text, so `queuedAtMark` can't see it; `queuedAtEscape` answers queued
  on the dequeue plus the "Compaction canceled." record the Escape writes past the mark
  (`userEnqueueAfter`). A cancel with nothing queued writes no dequeue.
- `/rewind` lists every sent prompt, including several submitted together with no reply
  in between and back-to-back `!cmd` turns. It never lists a prompt followed only by an
  interrupt marker before the next prompt (`promptCheckpointIndices`, `transcript.js`).
- On a revert of the message this phone sent last, the client prefills the composer, hides the
  bare leaf by its timestamp (`hiddenInterrupts`, `state.js`), and calls
  `POST /sessions/:id/clear-input` (`clearPaneInput` → `killInput`). A prompt typed at the Mac
  stays in the Mac's box.
