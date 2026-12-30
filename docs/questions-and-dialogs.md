# Questions, approvals and dialogs

Portkey can answer a held AskUserQuestion, approve a tool, or respond to a Claude Code
dialog covering the input box. [ADR 8](adr/0008-question-hold-not-send-keys.md) explains
the question hold and [ADR 31](adr/0031-dialogs-covering-the-input-box.md) covers terminal
dialogs. See [pane-input.md](pane-input.md) for the framed-row and digit hazards.

## Where the prompt appears

`Detail` puts the active question, approval or terminal dialog after the report in the same scroll region.
The changes and PR cards sit above the live row during a decision so the agent’s explanation
stays immediately above the choices.
`QuestionCard`, `ApprovalCard`, `DialogCard` and `HandoffCard` in `bridge/public/cards.js` have one shape: whose move it
is, in peach; the question; a grey line; rows with a line over each, whose first 28px hold what marks them (a number,
a box to tick, the pencil); the command, when there is one, in a dark block; the buttons last, the one that goes on in white. An approval's question is what
the tool would do (`mayI`: "Slack: send message?"), and an app's tool lists every argument whole.
`QuestionCard` and `ApprovalCard` keep selections and command
expansion local to that tool call. Changing question steps or expanding a command asks
`showDecision` to bring the heading back into view. A command shows one line, the
one that makes it dangerous when there is one, and opens to the whole. Above the command, in red, stands what it can
break and which files (`risksOf`, `risks.js`, over the whole command): "Overwrites /srv/gen.ts". Writing over a file under `/tmp` is no risk. The model-switch confirm is one sentence and two
buttons (`DialogCard`), so `y` and `n` answer it.

The dock keeps its navigation and shows `PendingComposer` in place of the editor. It reads
the session's saved draft and has no input handlers. “Answer in your own words…” (the picker's "Chat about this") declines the whole
question, including any unsubmitted choices. It opens the editor with the caret after
the restored draft. Answering or deciding also restores the editor, without focusing it.
A dialog's card lists the pane's lines under its title and Dismiss (Esc) as its last row; the dock says “Dialog pending”.

## Which prompt a session gets

The bridge checks these in order, so each blocked session gets exactly one kind
(`pendingKind`, `bridge/server.ts`):

1. **Question:** an open AskUserQuestion in the hook event log (`pendingToolCall`).
2. **Approval:** a pending-file approval, or a permission prompt on the pane asking about the
   pending tool call (`isAttachedApproval`, `promptIsFor`). Either way the phone gets the
   call's full logged input (`loggedToolInput`): a command or file path, else the tool's
   arguments (an MCP call's, a Slack send's message). A `snooze-self` call shows its wake
   time and prompt in place of the command, so `snoozeSelfRequest` parses only a fully
   literal command; anything that would expand on Allow shows raw. Allowing it leaves the session as a
   snooze from the menu does (`allowSnooze`); the toast and its Undo wait for the command to have done it.
3. **Dialog:** neither of the above, and `liveDialog` accepts what `parseDialog` reads off
   the pane (`resolveDialog`). A subagent's permission prompt always lands here: the
   approval hook and the event log skip subagents' tools, so the card can only show what
   the pane shows. Its command gets the same destructive-command check as an approval.

The Home badge and the conversation use the same predicates, so they agree on which
prompt to show. They differ in when they look. Home evaluates dialogs only for
`waiting` sessions. The open conversation recomposes its payload, dialog included, on every
JSONL append (the transcript watcher), on the 2.5s poll while a send or queue is in flight,
and on the 15s poll while background work is live. A dialog opened at the terminal
mid-turn fires no hook event and changes no status, so the card appears at the next of
those, not instantly.

The dialog card doesn't poll. A tap hides it optimistically (`decidingDialog`). The hide
lifts when a payload arrives without that dialog, when the post fails, or after 5s, so a
dialog still on the pane comes back.

| Concern                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Where                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Subagent tool events are kept out of the event log, except AskUserQuestion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | event logger in `src/cli.ts`, `pendingToolCall` (`core/hook-events.ts`)              |
| A question denied from the hook ("Chat about this") gets no PostToolUse from Claude, so the question hook logs one; otherwise it would read as held until the turn's Stop. A question declined at the picker ("Chat about this" once the hook's hold has run out, or an Escape) logs nothing: its result in the transcript ends it, since Claude writes the call and the result together only once the user has decided. The next turn's `UserPromptSubmit` ends the walk too. A later tool is no sign it was answered: AskUserQuestion is concurrency-safe (2.1.327), so a Read can run beside a held question. A plan rejected with feedback logs no PostToolUse either and the turn goes on, so a main-thread ExitPlanMode with a newer main-thread call after it is over | `logQuestionClosed`, `pendingToolCall`, `resultInTranscript` (`core/hook-events.ts`) |
| The question hold is its own matcher-scoped hook with a 4h window, so a hung approval stays killable at ~10 min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `src/cli.ts` (question intercept script, hook registration), `QUESTION_HOLD_MS`      |
| Hold release when the user is back at the pane, and why its failure polarity is the opposite of the intercept gate's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `atDeskFocus` (`core/tmux.ts`)                                                       |
| Un-held clarify: the picker's own "Chat about this" digit, pre-flighted, falling back to Escape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `clarifyQuestion`, `chatRowKey` (`core/tmux.ts`)                                     |
| The phone shows a question from the hook log, some 0.5s before the hook that holds it has started: until then there is neither a hold nor a picker to take an answer, so an early one waits up to 3s for whichever comes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `onceAsked` (`core/answers.ts`)                                                      |
| Un-held answer/clarify scroll a fullscreen pane to its bottom first: a picker that arrives while the user is scrolled up is off-screen, so the pre-flight would refuse it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `scrollToBottom` (`core/tmux.ts`)                                                    |
| Dialog parse: border, options, cursor; an empty region (caught mid-paint) is no dialog. A permission prompt's text runs from its header through the command framed in dashed rules; one taller than the pane keeps its visible `│` gutter rows and is marked `clipped`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `parseDialog` (`core/dialogs.ts`)                                                    |
| A permission prompt is the pending tool's only when its header names no subagent and every framed command row is part of the pending command (under a clipped prompt, a tool with no command is matched by what it was given: a long chat message); otherwise the approval card would show one tool while Enter approves another, so `/decision` refuses it as `stale-approval`                                                                                                                                                                                                                                                                                                                                                                                              | `promptIsFor` (`core/dialogs.ts`), `decideAttachedApproval`                          |
| Dialogs over a running turn count only with options (mid-turn Ctrl+O also hides the box)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `liveDialog` (`core/dialogs.ts`)                                                     |
| Answering: a label-pinned cursor walk, or Escape to dismiss; either is refused (`stale-dialog`) when the card's dialog text (whitespace-normalized: a resize re-wraps it) isn't the dialog up now, checked again after the walk right before Enter (a desk answer mid-walk can raise another dialog with the same label), and the card refetches                                                                                                                                                                                                                                                                                                                                                                                                                             | `POST /sessions/:id/dialog` → `answerDialog`, `staleDialog`, `landedOnChoice`        |
| A parked job's dialog isn't surfaced (its native record is `kind: "bg"`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `core/session-state.ts`                                                              |
| The model switcher accepts its own switch confirm and polls for it; other dialogs go to the card                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | [model-effort-switcher.md](model-effort-switcher.md)                                 |

## Claude Code facts the code doesn't record

- **Native status** (`~/.claude/sessions/<pid>.json`) reports every blocking state as
  `waiting`, with a `waitingFor` label that is only a coarse bucket: "permission prompt"
  (also plan approval), "input needed" (also MCP elicitations), "dialog open" (the model
  switch confirm, the `/model` picker, and a dozen others). Claude0 doesn't read it.
- **A card over the input box (2.1.358).** Claude draws some offers between the conversation and an input
  box that stays on screen, empty, and reports `idle`. The card has the keys: typed letters vanish, and a
  digit or Enter answers it. The one seen is "Teach auto mode about your environment?", after a turn in auto
  mode, when auto mode has refused a few things and no `autoMode` settings exist. Its "Yes" starts
  `/auto-mode-setup`. `cardOverBox` recognizes one by its "esc to …" row on the box's top rule.
- **Over a running turn**, Claude reports `busy` until the turn ends. Escape on a dialog
  over a running turn closes it without interrupting the turn. Ctrl+R's history search
  left open mid-turn shows as a card (Dismiss closes it). The slash menu, Ctrl+T, the agent
  list and Ctrl+G's editor don't.
- **The picker (2.1.217)** no longer times out. It has "Type something." and "Chat about
  this" as numbered rows after the real options. A lone digit submits a single-select
  option. multiSelect digits toggle, and submitting goes through a review screen where the
  wrong digit cancels the call.
- **Fullscreen mode** (`CLAUDE_CODE_NO_FLICKER=1`, alt-screen) keeps the input box and
  the `/model` dialog pinned while the conversation scrolls, but the AskUserQuestion picker
  renders inside the scrolled conversation. A picker that arrives while the user is scrolled
  up is off-screen and only a `Waiting for your answer (ctrl+End) ↓` pill shows. Ctrl+End
  (`scroll:bottom`) brings it back.

- **Permission prompts (2.1.339).** The header names the tool, plus "· from the <type>
  agent" when a subagent asks. The command or file content sits between dashed `╌` rules.
  A prompt taller than the pane scrolls its header off and shows the rest of the command
  in a `│` gutter. A background subagent's prompt can come up while the main thread's own
  tool is still running, or after its turn has ended (the lab's subagents always ran in
  the background, even when asked not to).

Scrape shapes are pinned by `test/fixtures/viewport/`: `model-switch-dialog`,
`model-switch-dialog-running`, `model-picker`, `trust-gate`, `ask-user-question`,
`permission-prompt` (and its `-ask-rule`, `-main-rule`, `-subagent`, `-subagent-write`,
`-subagent-over-tool`, `-subagent-tall` and `-message-tall` variants), `transcript-view-running`,
`effort-toast-running`.
