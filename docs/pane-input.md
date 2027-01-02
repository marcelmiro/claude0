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

## Pre-flight (`clearForInput`)

`sendMessage`, `setSessionModelEffort` and `rewindSession` all run it before any key. The
order matters — each step clears a widget that would swallow the next step's keys:

| #   | Step                                                               | Function                                                 | Refuses with                               |
| --- | ------------------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------ |
| 1   | A framed input box is on screen, no card over it (else ⇒ a dialog) | `inputBox`                                               | `no-input-box`                             |
| 2   | Hand focus back from the agent list / footer task item             | `releaseAgentList` (`agentListFocused`, `footerFocused`) | `agent-list-focused`                       |
| 3   | Dismiss background-task notification rows                          | `clearNotificationRows`                                  | `notification-clear-failed`                |
| 4   | Cut what a shell prompt holds, then leave shell mode               | `shellModeInput`, `cutShellInput`                        | `draft-clear-failed`, `shell-clear-failed` |
| 5   | Cut whatever else is in the box, ghost text ignored                | `flattenStyled`, `inputPending`, `killInput`             | `draft-clear-failed`                       |

After the keys, `boxTookKeys` looks for them in the box before the Enter that submits them, and refuses with
`not-typed` when they went elsewhere: a screen the pre-flight doesn't know, or a lone `?`, which opens
Claude's shortcuts.

Claude scrolls a box taller than `height / 2 - 5` rows (15 in a 40-row pane) and counts the hidden rows
on its rules, `─── ↑ 46 more ───` above and `─── ↓ 13 more ───` below; its first row in view then has no
`❯` (2.1.358, full-screen, Claude's default). A capture holds only part of such text.
In Claude's old non-full-screen mode a box taller than the pane has no top rule on screen, and step 1
refuses the send.

The bridge runs everything that types into one session's pane in the order it was asked for
(`inOrder`, `bridge/key-queue.ts`), Stop included. And a pane is a session's only while its Claude
runs there (`pickPane`): after an exit, Claude's last frame still shows an input box over the shell.

Portkey is where prompts are written, so text left in Claude's own box is never kept for the desk: a send, a
model switch and a rewind all cut it first, or it would be sent along with theirs. Ctrl+Y in that terminal
brings the cut back.

A stash someone made there with Claude's own Ctrl+S is left alone, but Claude puts it back in the box on every
submit. The next send cuts it from there like any other text. It matters once more: an image submit is retried
when its Enter seems dropped, and a box refilled with the stash looks like that. A retry there would send the
stash as a second message, so `clearForInput` reports it (`held`) and the `submit` step takes the marker going
away as the submit taking. An image submit still in the box after eight tries, about 4s, answers `not-typed`.

While the bridge works through Claude's `/rewind` picker, Claude reports that it waits on the user and the
picker reads as a dialog. `isRewinding` (`core/rewind.ts`) keeps both off the phone.

Claude Code 2.1.337, lab-verified 2026-12-06:

- Ctrl+S on an empty box pops the stash back; on a shell draft it stashes it and leaves
  shell mode, and the pop returns it in shell mode.
- After a submit, or an enqueue mid-turn, a held stash is back in the box within 150ms.
- The kill ring holds several cuts: Ctrl+Y pastes the newest, Meta+Y steps to older ones.
  Ctrl+_ undoes a cut. Ctrl+L, though bound to `chat:clearInput`, doesn't clear the input.

## Where keys go wrong

The hazards behind each pre-flight step — `Down` into the footer, notification rows
eating keystrokes, the row-scoped `C-u`, the kill-ring chain, the cursor cell hidden while
the terminal is unfocused — are in the docblocks of `releaseAgentList`, `NOTIFICATION_ROW` and
`killInput`, and the never-do rules in CLAUDE.md's "Sending keys to a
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
- On a revert of the message this phone sent last, the client prefills the composer and calls
  `POST /sessions/:id/clear-input` (`clearPaneInput` → `killInput`), which also takes the message
  back (below). A prompt typed at the Mac stays in the Mac's box, and in the thread.

## Messages taken back

A rewind and a revert leave Claude without the prompt and the transcript with it: Claude writes
nothing until the next prompt, which starts a branch from before it (2.1.358). Its `/rewind`
picker leaves the prompt out at once, so the next rewind has to count without it.

- The bridge writes the prompt's timestamp to `taken-back/<session id>.json` (`core/taken-back.ts`)
  once the rewind or `clear-input` worked. `getTranscript` ends the thread before that prompt, and
  the record is part of `rev`, so every device fetches the shorter thread.
- It counts only for the Claude process that dropped the prompt (`liveProcessStartedAt`). Archived
  before the next prompt, a session resumes from the file, and Claude has the prompt back (lab run,
  2.1.358). After the next prompt the record matches nothing on the branch.
- No hook reports the end of a tool an Escape stopped, so `pendingToolCall` ignores a call from
  before the record. Without that the app shows the tool still running once its message is gone.
- The page ends the thread before the bridge has done it (`takenBack`, `state.js`): driving the
  picker takes a second or two.
- A rewind made in Claude's own terminal leaves no trace, so the thread keeps the message until the
  next prompt.
