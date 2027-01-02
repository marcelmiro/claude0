# Inbox

How the inbox behaves and where each part lives: the store, the daemon, the tmux sidebar,
and portkey's Home. The behavior below is the spec the code implements; the named
docblocks carry the implementation detail. Decisions:
[ADR 13](adr/0013-inbox-lifecycle-model.md). Code: `core/inbox-*.ts`, `src/sidebar/`.

## Store and sections

- **Store.** `inbox.db` (SQLite) under `~/.config/claude0/` holds the authored facts
  (`dispositions`, `archived`, provenance `links`, pending `handoffs`), an `events` log, and the
  daemon's activity `snapshot`. Verbs write facts; discovery owns the snapshot (the bridge
  may only seed an absent row, `seedSnapshotRow`).
- **Sections** (`sectionOf` → `deriveSections`, `core/inbox-model.ts`). Every
  non-running, non-parked, non-archived live session is Needs You. Observed status
  edges are written as `transition` events, for history only. A due snooze also lands in Needs You.
- **Sort.** Needs You: oldest-ignored first, one band, shared by every surface. Running: a
  session joins at the bottom and keeps its place (`runFrom`) while it runs, though a script
  wait or a prompt typed mid-run restarts its age; after a question or an approval it goes back to
  that place. Portkey knows a status seconds before the daemon files the row, so it gives the row its
  coming section, age and place itself (`withSections`, `session-format.js`). Parked:
  snoozed before blocked; snoozed by soonest wake, blocked by least time blocked. The two
  stay separate groups because a future wake time and a past block start share no sort key.
- **Ages are time-in-state, stamped by observation.** A transition the poller witnesses
  stamps `now`; only first sight falls back to transcript timestamps, which can lie. Needs
  You ages from when the session handed you the turn (>1d renders loud). Running ages from
  the user's last prompt when that prompt started the run; a run a skill command, a `!`
  command, a peer message or a task notification started ages from the observed edge
  (`promptStartedRun`, `core/inbox-discovery.ts`). An approval or an answer resumes the
  run's age (`runFrom`, carried through the waiting stretch). A prompt typed while the row
  already reads running restarts the age too (`typedPromptAfter`, `core/hook-events.ts`):
  an idle stretch the status sources miss would otherwise age a fresh run from days back.
  Every observed status edge lands in the event log as a `transition` with the `source`
  that called it (native, event, scraper, script-wait, or unknown). Script-wait (`⏳`) is
  a running mode aged from the turn→script handover, because "is this wait normal or wedged" is the question it answers. Parked
  ages from when it was parked (`Disposition.at`; portkey shows it, the sidebar shows the
  wake or the note instead). Both surfaces label ages through `shared/time-ago.js`.
- **A wait holds Running; a service doesn't.** A `ready` session with a live background
  script stays in Running while that script is something Claude waits on (CI, a deploy, a
  review). When every live script is a service it merely started (a dev server, a tunnel,
  judged by label and command: `isServiceScript`), the session files under Needs You with
  `⏳`: an endless server must not hide a session that is asking you something. A wait
  holds Running for at most 12h (`SCRIPT_WAIT_CAP_MS`, `core/inbox-discovery.ts`), which
  catches a service the check misses; the released row ages from when the wait began. Two
  things file it under Needs You whatever its wait: an unread ⚡, and a turn whose text hands
  the turn back (`handsBack` over `lastReply`, `core/turn-hold.ts`): a question, a
  `Needs you` line or a closing `Done:` line. The second still counts after you've read
  it, so a leftover page can't hide a finished session, nor a CI wait an open question.
- **`/clear`** hands a pane to a new session id; the daemon tick archives the old one into
  Recent (`replacedInPane`, `core/inbox-discovery.ts`). One that discovery reads as
  id-less is not a replacement — that's a lost pane→session mapping
  (`reconcilePaneFiles`, `core/state.ts`), not a new session.
- **Closing a pane by hand archives its session into Recent** (`closedPanes`,
  `core/inbox-discovery.ts`), ADR 13's done verb. The test is that the pane id itself is gone
  from tmux, never that the session went missing from discovery (a lost mapping again). A
  parked row is exempt (its park verb killed the pane), and a pane-closed archive is
  undone when the session shows up live again without a resume verb: tmux-resurrect
  re-hosts every session under new pane ids, and those would otherwise sit in Recent while
  running. Portkey keeps a pane-less archived row out of Needs You even with a question
  left open in its hook log.
- **An archived session that never got a prompt skips Recent** (`empty`, `sectionOf`):
  Claude writes no transcript before the first prompt, so there's nothing to reread or
  resume.

## Linked sessions

The sidebar’s `f` and Portkey’s fork route record the new ID and the selected
session’s ID. A parked job may supply the transcript, but the selected row is
the parent ([ADR 25](adr/0025-fork-transcript-seeding.md)). Forks claude0
didn't launch (Claude's in-app branch, a typed `--fork-session`) are linked by
discovery once their first reply lands: Claude marks each assistant record a
fork copies with the session that produced it (`forkParent`). Forks made before
Claude wrote that marker (Claude Code builds from before mid-November 2026) stay
unlinked. `sessionGroups`
follows these links and handoffs to a common origin across repositories.
Status, age, parking and archiving stay independent. The white current-pane
marker stays beside the colored stripe. With the sidebar focused on a grouped
row, the line above the hints names the group in its color, in place of the
`↓` overflow count (`renderView`).

In standalone Claude Code, `/handoff` passes the context to `origin.sh`. The helper
writes a private file with the session ID, native reply address (or `unavailable`)
and handback decision. In tmux it calls `claude0 handoff`. A `/handoff` the user
typed is the approval: the receiver launches at once, once per `/handoff`, as long
as it is among their last two inputs, so answering the handback question still
counts (`authorizeLaunch`). Otherwise it registers one offer per origin. If
registration is unavailable, it returns just the manual kickoff.
A new offer or a launch replaces the last. Offers expire after a day or when the origin is
archived. Handback consent only covers the completion message.

- Decide in Portkey or submit `approve handoff <code>` or `decline handoff <code>`
  in the idle origin. A queued input consumed inside a tool loop can skip
  `UserPromptSubmit`. The hook passes the decision result to Claude to acknowledge.
- `decideHandoff` claims the offer once across processes. It checks the content,
  destination directory and live origin ID, then gives the new detached
  window a private copy of the document as its kickoff. Registration confirms
  startup. Neither a rename nor a missing inbox invalidates approval.
  Claude’s folder trust prompt blocks registration. The user decides in tmux,
  then the kickoff hook links the session if they accept. Check the window
  before retrying an unconfirmed launch.
- To start manually, paste the exact kickoff or just its file path into a fresh
  session. `linkManualKickoff` refuses one with earlier input or replies in any project directory,
  links by ID and retires the matching offer. A path by itself grants no handback.
  The manual route never starts a second window.

`claude0 spawn` starts a linked session because the user's own message asked for
separate sessions; sessions learn it from `src/session-context.md`, and how to call it from the
command run bare. The kickoff comes on stdin; the child gets it in the handoff
document format, with handback approved when the origin has a reply address. The
session judges what the user meant; `authorizeLaunch` proves only who asked:

- The call must be the main conversation's newest tool call in the hook log, a
  Bash call still open in the current turn. Subagents share the parent's session
  ID, environment, pane and socket; while one runs, the main thread's newest call
  is its Agent call, so nothing matches (`openLaunchCall`).
- The newest input of the call's turn (`prompt_id`) must be the user's own
  (`origin.kind: human`: typed, sent from Portkey or queued mid-turn) and contain
  the `--because` words. Compaction summaries and `!` output carry no origin.
  Handoff kickoffs and snooze wake prompts, which claude0 types in, are refused
  by their text.
- Six launches per message, claimed in one statement (`claimLaunch`).

Every launch reports registered, unconfirmed or failed, and an unconfirmed one is
never retried. The check guards against a session misreading the user or running
away, not against a hostile one: any session with Bash can open windows itself.

### Replies to the origin

Claude exports `CLAUDE_CODE_MESSAGING_SOCKET` to Bash. The kickoff supplies
`uds:<path>` so the receiver can use native `SendMessage` directly. The address
survives renames. Claude handles permissions, delivery, replies and inbound holds.
The session ID identifies the origin across restarts but Claude cannot send to
an ID directly (tested on 2.1.353).

`linkHandoff` remembers the kickoff address for the receiver in the inbox's
`kv` table. For that pair, `handoffRefusal` checks the direct link and live
inbox before the ordinary peer wake below. A parked, archived, closed or
ambiguous origin stays untouched. The receiver gives the user the message
to relay. If the same origin resumed on a different socket, the hook stops
the stale send and supplies the verified address for a fresh call. Auto mode
can reject a hook rewrite after reviewing the original destination. The fresh
call goes through the same checks, including a new check for parking.

## Daemon and wakes

The daemon (`claude0 daemon`; `claude0-daemon.service` with `BindsTo=tmux.service` on a
Linux host, launchd `com.claude0.daemon` on darwin; installed by `claude0 setup`) owns the
wake pass and the snapshot; the status-right monitor keeps prefixes and window naming. Its
tmux calls follow CLAUDE.md's "tmux, from a tty-less process" gotchas.

| Concern                                                                                                                                                                                                                                                                                                                                                                      | Where                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Discovery is a fresh child per pass (an in-process loop leaked memory JSC never returned)                                                                                                                                                                                                                                                                                    | `core/inbox-discovery.ts` header, `claude0 daemon --discover-once`               |
| A pass starts ~100ms after Claude rewrites a status file (`~/.claude/sessions/*.json`, watched), else 3s after the last one; passes start ≥500ms apart                                                                                                                                                                                                                       | `daemon` (`src/cli.ts`), `wakeLatch` (`core/wake-latch.ts`)                      |
| The snapshot is saved before the PR refresh (`gh`, up to ~1s), and again after it                                                                                                                                                                                                                                                                                            | `discoveryTick` (`core/inbox-discovery.ts`)                                      |
| Due snooze → detached `claude -r` in a `⚡` window, claimed atomically (and only the stretch that came due, never a re-snooze) so no double-spawn                                                                                                                                                                                                                            | `wakePass` (`core/inbox-wake.ts`), `markAutoResumed` (`core/inbox-store.ts`)     |
| The wake's ⚡ waits for status `ready` (the boot spinner reads as running), then for its push: only one that went out counts as sent                                                                                                                                                                                                                                         | `comesUp`, `stampWakeAttention` (`core/inbox-wake.ts`)                           |
| Wake alert: push to the device used last; on a Mac host, a banner unless a device set the snooze                                                                                                                                                                                                                                                                             | `core/inbox-wake.ts`                                                             |
| A snooze with a wake prompt (an agent parking its own session through `POST /sessions/:id/snooze` `{until, prompt}`, i.e. `snooze-self`) also schedules the prompt as a check (`checks` table, below in Peer messages) that wakes it instead of `wakePass`. No ⚡ and no wake alert: the session works the prompt, and its own turn-complete attention alerts when it's done | `snooze` (`core/inbox-store.ts`), `dueWakes`, `checkPass` (`core/inbox-wake.ts`) |
| A verb landing mid-tick survives the snapshot replace; a bridge seed can't mask a dead daemon                                                                                                                                                                                                                                                                                | `saveSnapshot`, `seedSnapshotRow` (`core/inbox-store.ts`)                        |
| Reply observed: disposition + archive cleared in one transaction. A disposition made after discovery last saw the session stays: the observed run made it (an approved `snooze-self` parks its session ~0.5s before its pane is killed)                                                                                                                                      | `replyObserved` (`core/inbox-store.ts`)                                          |
| What counts as a reply: the edge into `running` from `waiting`, on first sight, or from `ready` with input typed since (a prompt or a skill command, `readLastInputAt`). A local command (`/model` from portkey, a hand `/rename`) flashes `running` with no input and once un-parked a woken snooze                                                                         | `replyEdge` (`core/inbox-discovery.ts`)                                          |
| Pane-less rows resume via the restore target (deleted worktrees land in the base repo)                                                                                                                                                                                                                                                                                       | `resolveRestoreTarget` (`core/resurrect.ts`)                                     |

Moving hosts: `inbox.db` rides the state copy (WAL checkpointed, daemon stopped) so a
pending snooze wakes on the new host; the snapshot rebuilds on the first tick
(`docs/history/vm-cutover-runbook.md`).

### Peer messages wake sessions

Parking, blocking and archiving file the session, then kill its pane, from the phone and the
sidebar alike (`closeOut`, `core/inbox-verbs.ts`). In the other order, discovery can archive the
closed pane first, and a snooze or block is refused on an archived session. Outside the handoff return path,
`SendMessage` can wake an exited session. Native delivery preserves the sender's
name, reply address and the receiver's peer-trust rules.
Typing the message into the pane, or passing it as a resume prompt, would make it arrive as
the user's own words.

Claude Code facts this rests on (2.1.351, probed live):

- The address is the process: `uds:/run/user/<uid>/cc-socks/<pid>.sock`, or the `name` in
  `~/.claude/sessions/<pid>.json`. Exit deletes both. A send to either then fails
  (`success:false`), and so does the session id. A resume is a new process, so it gets a new socket.
- A PreToolUse hook on SendMessage sees the raw `to` before Claude resolves it. `tool_input`
  carries `recipient_kind`: `"session"` for a `uds:` address, `"name"` for any bare name,
  live or not, so a dead session's name can't be told from a subagent's by that field.
- `updatedInput` alone, with no `permissionDecision`, rewrites `to` and the send goes through,
  even when `to` was a name (`recipient_kind` is not re-checked) and another hook answers `allow`.
- An idle session acts on a peer message at once; no typing needed.

| Concern                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Where                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Each discovery pass copies every live session's address (`<pid>.json`'s pid, session id, cwd, name, socket) to `peers/<pid>.json`; a dead one is pruned 30 days after it was last seen live (an unchanged record is touched, not rewritten)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `recordPeerAddresses` (`core/peer-wake.ts`), called from `discoveryTick` after the title sync |
| The hook leaves `to` alone when a live session answers to it, or when no record names it (subagents, teammates, typos). A name several dead sessions held goes to the one that held it last                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `resolvePeerTarget` (`core/peer-wake.ts`)                                                     |
| A session already live under a new process is routed to its new socket with no wake                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `resolvePeerTarget`                                                                           |
| The wake resumes as a portkey message to a closed session does (detached window, trust prompt cleared), one waker per session (`peers/waking-<id>`, held until the socket appears so a slow boot is never resumed twice; a session found live on a re-read under the claim is waited on, not resumed), then clears the snooze, block or archive with reason `peer-message` (`InboxStore.reopen`); no ⚡ and no wake alert, the turn the message starts alerts when it ends                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `wake`, `peerHook` (`core/peer-wake.ts`)                                                      |
| A check is a snooze's wake prompt, kept apart from the snooze: a reply, reopening the session (Enter in its preview, a portkey message) or a peer wake clears the snooze and leaves the check. Each daemon pass delivers due checks once a tmux server has run for a minute (until then they wait, so a resurrect restore still typing `claude --resume` isn't raced). A session claude runs (counting only records whose pid is a claude, `claudeRecords`: a killed claude's `<pid>.json` survives a reboot) gets it through its messaging socket, the channel SendMessage uses, trying each socket the session has a record for, wrapped like a SendMessage delivery, so portkey never reads it as a message you queued, and framed as its own note (`checkMessage`); one still booting has no socket yet and gets it on a later pass. Otherwise the session is resumed as `claude -r <id> '<prompt>'` (after a fresh liveness read, since an earlier send in the pass can take seconds; claimed first; in its snapshot directory, else its peer record's) and unarchived; a failed resume is logged, not retried. Delivery marks a standing snooze auto-resumed, so `wakePass` never reopens it again. A newer snooze or block, an explicit unpark (portkey's Restore on a parked row, the sidebar's `b` on a parked row) or an explicit Done (sidebar, portkey) drops the check; closing its window or a `/clear` in its pane doesn't (discovery archives those with reason `pane-closed` / `replaced`). Refusals (when the reason changes), unconfirmed sends and resume failures go to `peer-wake.log` | `snooze`, `clearCheck` (`core/inbox-store.ts`), `checkPass` (`core/inbox-wake.ts`)            |
| The socket protocol (2.1.352, probed live): one JSON line `{msgV:1, msg_id, type:"user", message:{role:"user", content}, priority:"next"}`, then the session closes the connection; no `from` is needed, and no permission mode holds it for approval. It queues for the next turn, or the next tool round of a running one, and the input box and its draft are untouched. The session writes a `queue-operation` `enqueue` record holding the text to its transcript as it arrives: a send with no such record within 5s is logged and not resent, since it may have landed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `sendToSession` (`core/session-socket.ts`)                                                    |
| The hook (`peer-pretooluse.sh`, matcher `SendMessage`, 60s timeout) waits ≤45s for the new socket; a failed wake leaves `to` unchanged, so the send fails as it would have. Every wake and reroute is logged to `peer-wake.log`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `peerHook`                                                                                    |

## Sidebar

### Chassis

One renderer process inside the daemon writes ANSI to every sidebar pane's tty; the panes
run shell-line stubs (`STUB_CMD`, ~1 MB each, versus ~30 MB for a bun process). The
renderer's 1s tick stands sidebars up while `claude0 setup`'s autostart marker exists and
no hide marker does. A commit to `inbox.db` runs the tick early: a 150ms `data_version`
poll wakes it rather than painting on its own, because only the tick re-reads topology
before painting (a killed window's tty can be reused by a new pane at once).

| Concern                                                                                                               | Where (`src/sidebar/`)                                 |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Stub relays respawn at stand-up                                                                                       | `respawnRelays` (`topology.ts`)                        |
| tmux wiring self-installs at stand-up and every ~30 ticks (no tmux.conf dependency)                                   | `installTmuxWiring` (`tmux-wiring.ts`)                 |
| Per-window heal: missing, mispositioned or mis-sized sidebars; a window left with only its sidebar is killed after 3s | `ensure` (`topology.ts`)                               |
| Resurrect-restored corpse panes are reclaimed                                                                         | `reclaimCorpses` (`topology.ts`)                       |
| Alternate screen first, because tmux forwards a double-click only when `#{alternate_on}`                              | `paint` (`paint.ts`)                                   |
| Hidden windows are pre-sized to the client, because tmux resizes a window only while shown                            | `prewarmHidden` (`topology.ts`), `window-resized` hook |

### Interaction grammar

- **Scroll.** The list stays where it is, scrolling just far enough to keep a row in view:
  the selection when focused, with a row of margin either side so j/k shows where it lands
  next; else the pinned session (this window's), no margin. Every sidebar shows the same
  list, so the window you arrive in takes the scroll of the one you left (`arrive`, before
  the window you leave repaints unfocused). The margin is dropped when
  the window can't fit the rows either side. A wheel scroll holds wherever it lands until
  the next key, click or focus change, or unfocused, 10s without a wheel event
  (`GLANCE_WHEEL_HOLD_MS`). A click selects with no margin, so the row stays under the
  pointer for the commit click (`scrollHold`) — unless the click focuses the sidebar and
  the window shrinks by the `↓` line or a detail row: then the row shifts up and you
  click the highlight. An overflowing list never shows half a two-line row; a `↓` line
  counts the Needs you and Running sessions hidden below (hidden parked and recent rows go
  unannounced) — the bottom row unfocused (a flash takes it over), the list's last line
  focused, above the detail row and hints. That line exists only while it holds a
  count, a flash or the selected row's group; otherwise the list runs into it
  (`renderView`).
- **Unfocused**, the sidebar is a glance surface (no chrome). Leaving it, whichever way, takes back
  whatever was open in it: a menu, a note, a mode, the question before `e` closes a running session
  (`blur`). **Focus**
  (`sidebarFocus`, default `M-s`) is instant: the toggle signals the renderer directly, and
  the selector lands on the session of the pane you came from — and if that row leaves
  Needs You before you press a key or click (you just submitted, so it turns Running), the
  selector drops to the next Needs You row instead of following it (`seedFallback`); once
  you've navigated, the selector follows its session wherever it goes. On a hidden sidebar it shows
  it first (`ctlFocus` → `ctlToggle`), since the sidebar is the only way into search and
  new session ([ADR 34](adr/0034-sidebar-is-the-only-desk-surface.md)). **Visibility**
  (`sidebarToggle`, default `M-S`) is global: hide kills every sidebar pane and stands
  down self-heal until shown; the state survives server restarts.
- **Two marks.** The _pin_ (`▎`, white — location, deliberately not a status color) on the
  session in this window's active pane (with the sidebar itself active and no remembered
  pane — a daemon restart — a window's only work pane); the _selector_ (row background) only while focused.
- **Clicks and Enter are select-then-commit.** A click on an unfocused sidebar focuses and
  highlights the row hit (no row → the window's active session); a focused click on another
  row moves the highlight; a click on the highlighted row navigates. Either closes an open
  menu, note or `e`'s question, which was about the row it was opened on. Enter (or Space — the
  same action, for a thumb-on-space j/k grip) on a row in
  another window shows that window and lands focused in _its_ sidebar with the row
  selected; Enter on the current window's row commits into the session pane. A pane-less
  Parked or Recent row opens the [preview](preview.md) instead; any other pane-less
  row resumes into a new window beside this one with focus in its claude pane — reopening
  means typing next — and the new window's sidebar shows the row selected, unfocused; a
  second Enter before discovery stamps the pane commits into the spawned window
  (`resumedWindows`) instead of double-spawning. A double-click
  commits with the session _pane_ focused (`switchTo`).
- **Verbs** are section-scoped; `J`/`K` jump sections; Recent takes only `e`. `e` archives
  and, on a Recent row, un-archives back into Needs You. `b` on Parked and `e` on Recent
  both reopen: the session resumes in a new window, shown with its sidebar focused on the
  row (`reopenInSidebar`). Archiving a
  _running_ session is a double-tap confirm (killing a mid-turn Claude throws away
  in-flight work). Snooze is hidden on Running rows.
- **Dispositions walk the view.** Every disposition moves the selector to the row under
  (else above) the disposed one. When the disposed session lived in the window you're
  viewing, the display also switches to the next session's window, focused in its
  sidebar, before the old window dies. The closed pane is dropped from its row at once (`killedPanes`),
  ahead of discovery, so an undo or a preview a moment later finds the session closed.
- **Preview, not peek** ([ADR 35](adr/0035-enter-never-refiles-a-parked-or-recent-row.md)).
  Enter or a double-click on a pane-less Parked/Recent row opens the read-only
  [preview popup](preview.md); `J`/`K` there flip through the Parked and Recent rows and
  the selector follows. Reopening is always explicit: `b` unparks, `e` on Recent restores,
  and Enter inside the preview opens the session the way search's Enter does.
- **Fork** (`f`) places the new window beside the parent and shares portkey's fork
  (`openFork`, `core/launch-session.ts`), so it lists and reads before its first turn.
- **Copy id** (`y`) puts the row's session id on the clipboard of the client that pressed
  it: `set-buffer -w` → OSC 52 (`copyToClipboard`). Works on any row, Recent included.

### Search and new session

`/` and `n` turn the focused sidebar into a full-pane mode (`src/sidebar/modes.ts`): a
query line on top, a cursor list, hints at the bottom. Letters are query text, so the
list moves with `^j`/`^k` or ↑/↓; `^u` clears, `^w` or Option+Backspace (ESC DEL) deletes a word, Esc (or
focus loss) returns to the inbox. A click selects, a click on the selected row opens.
Enter arrives as CR in the raw-mode stub, so LF is free to be `^j` (`input.ts`). In new
session, Ctrl+Shift+J/K skips worktrees to the next / previous repo (`jumpRepo`). Legacy
bytes can't tell it from `^j`/`^k`, so it needs tmux `extended-keys on` (claude0's
`tmux.conf`), the sidebar's modifyOtherKeys request, and an outer terminal that sends the
key as an extended sequence (CSI u); without that, it is a plain `^j`/`^k` move.

- **Search** (`/`) covers every session Claude retains, live ones included, except those a program
  started ([search](search.md)); an empty query
  lists them newest first. Words match the name, first prompt, branch and repo,
  and the whole conversation through the search index ([search](search.md)); while the
  index's first build runs, the query line shows `indexing N%` instead of the count. The list stops at 50 rows with a "+N more — keep typing" line
  (past ~20 rows typing narrows faster than scrolling). Rows show a state glyph (● needs you / running, ☾ snoozed with
  its wake, ✗ blocked, ✓ recent), and where the words matched
  ([search](search.md#what-a-row-shows)), else `repo/branch`. **Enter previews** the selected result
  ([preview](preview.md)) with find seeded from the words it matched; the search stays as it was
  when the popup closes. **Enter in the preview opens whatever the state**
  ([ADR 35](adr/0035-enter-never-refiles-a-parked-or-recent-row.md)): a live session's
  pane; a parked one is unparked, an archived one unarchived — each clear written only once
  the new window exists (`openSession`'s callback into `resumeOrRevisit`), so a failed spawn
  keeps the snooze or block, and the new window's sidebar flashes what was cleared. The
  explicit unarchive matters: an archive older than RECENT would otherwise keep the
  restored session off the sidebar.
- **The engine runs in `claude0 search-worker`**, spawned on the first query and exiting
  after 10 min idle (`search-worker.ts`): loading every session's entry (a tail read per
  transcript) plateaus near 210MB RSS, about three times the daemon's own. It answers from its current entries
  and reloads after 15s in the background; only the newest request of a burst is answered,
  and the renderer drops responses older than the window's latest (`SearchMode.asked`).
- **New session** (`n`) filters repos — `discoverRepos` order, worktrees under their base,
  a matching worktree keeping its base row as context; repos whose own row matches rank
  above those matched only through a worktree — and Enter starts plain `claude` in
  a new window right of this one, focus in it. `N` does the same in the base checkout
  of the cursor row's repo, even when that session runs in a worktree: a fresh session
  dropped onto another PR's branch can commit unrelated work there, and dies with the
  worktree at cleanup (`f` forks into the same worktree). No branch or worktree creation:
  agents make their own worktrees.

### Snooze form

- `s` opens a two-line mini-form: a unit row (`t 8am`, `d day`, `h hr`; Tab cycles, the
  unit letter selects) above an amount field with a live resolved-wake preview. The amount
  starts as a dim overwritable `1`, so a bare Enter is a 1-unit snooze. Enter commits, Esc
  cancels, stray keys are inert, unfocus cancels. Nothing commits until Enter — a snooze
  kills the pane, so a mistyped key must not be destructive.
- Units resolve in `wakeAt` (`shared/wake-abs.js`): `h`/`d` exact relative, `t` 8AM local
  on the +N calendar day. The phone's day presets share it (`presetWakeAt`).
- Every absolute wake time — form preview, parked detail line, commit flash, the phone's
  snooze toast — renders through `shared/wake-abs.js`.

### Visual language

- Section headers carry the tier color: Needs You peach when non-empty, Running mint,
  Parked/Recent dim. Names are white in Needs You and Running, muted below. Within rows,
  peach marks only signal (reason glyphs, ⚡, stale ages). Rows are two-line (name + dim
  repo/PR) in Needs You and Running, one-line elsewhere.
- **Recent lists its 5 newest** (`RECENT_SHOWN`, `src/sidebar/rows.ts`); its header
  counts the whole 24h window, and a dim `+N more · / to search` line, not a row (j/k
  skip it), stands for the rest. Search reaches them: its empty query lists the 50 most
  recently active sessions, and a word finds any. A sixth row shows outright rather than
  as `+1 more`, and a focused selection keeps its row past the cap — an archive elsewhere
  shifts Recent down, and the renderer's keys act only on visible rows. Portkey's Home is
  unaffected.
- Emoji are allowed in the sidebar: the renderer writes raw SGR and clears each line before
  repainting, and tmux 3.4 and `Bun.stringWidth` both measure them as two cells.
- **Right slot.** `⚡` = unread (the monitor's `needsAttention` flag for the row's pane —
  the same flag behind the window prefix and portkey's unread dot, so all three clear
  together; overlaid per sidebar tick by `overlayAttention`). Then the reply due: `❓` question,
  `✋` approval, `⏰` snooze wake; marks stack, left-most = most important (`⚡✋⏰` = unread,
  on a permission prompt, and woken from a snooze); a plain ready session shows only its age, and `⏳` follows
  the marks while a service still runs. Running rows show `⏳` for script-wait; an unread
  one files under Needs You (`⚡⏳`) from the next discovery pass, because a ⚡ that got past
  the turn-end hold is meant to be seen
  ([notifications § Held turn ends](notifications.md#held-turn-ends)). `e` on any `⏳` row needs a second
  press, because the script dies with the pane.
  `⏰` holds from the wake until your first reply after it; a prompted wake's own run is
  not a reply, so its finished turn keeps `⏰` until you answer it. Portkey says
  "snooze ended" by the same rule (`showsWokeMark`, `isWakePromptRun`).
  Parked keeps one-cell `☾` (snoozed) and `✗` (blocked) so parked rows stay light.
- **Status-right** renders `⚡ N 🔄 N` only (a `✓N` cleared-today counter was tried and
  removed).

## Portkey Home

- Home is the sectioned inbox, a count beside each section's name. The
  bridge serves sections pre-derived from the store (`composeSessions` →
  `deriveSections`); its own discovery adds row detail only (pending, unread, scripts,
  names), joined by id.
- **Verbs** live in the long-press menu: snooze presets `1h / 4h / tmrw (8AM) / 3d / 7d`,
  block with a free-text note (empty allowed; the form asks "Waiting on: who or what?", because a
  reason is read in a list row: the note is stored bare, `legal`, and shown as "waiting on legal",
  `waitingOn` in `rows.js`, there and in the open session's header), and Restore on a parked or
  recent row. Disposing
  from an open thread returns to the list on the iPhone and opens the next session on a wide screen. In the menu and by key,
  on every device, archiving, snoozing or blocking a session with work to lose (`losesWork`) has to be held; `/snooze`
  returns `wakeAt` for the toast.
- **Two ways back, one of them starts Claude.** Restore (`putBack`, `actions.js`: `u` in the menu
  and the list, `e`/⌘E on a recent row) only refiles the row into Needs you, at once, with an
  Undo that parks it again until the same time, with its wake prompt, or on the same note. By touch
  it is a swipe: Restore and Archive on a parked row, Restore alone on a recent one. A message to a session with no
  pane resumes it and is then typed, in one request (`restore` on `POST message`), so it lands even
  if the phone sleeps meanwhile. The clear comes once the window exists, so a failed resume keeps
  the snooze or block and the message waits for a retry. The page asks for `restore` only when it
  showed the session closed; otherwise the send refuses `no-pane`. Requests for one session share
  one resume (`bringBack`, `bridge/server.ts`): two Claudes would write to one transcript.
- **Done, snooze and block refuse `no-pane`**, filing nothing, when discovery lists the session
  on a pane that can't be found (`closeSession`, `bridge/server.ts`): filed anyway, it would
  look closed while its Claude ran on. A row with no pane files as usual.
- Recently done ("Recent" there) keeps its 24h window; search is the windowless archive.

### Freshness around the snapshot

| Concern                                                                                                            | Where                                             |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| A row renders under the section its live status implies (never rerouting parked/done)                              | `displaySection` (`shared/sync.js`)               |
| While stream clients are connected, the bridge polls `data_version` every 1s and pushes when the daemon commits    | `bridge/server.ts`, `core/inbox-store.ts`         |
| `inboxStale` (snapshot >10s old) is a banner, not a blocker: verbs still work                                      | `/sessions` payload, `bridge/inbox-payload.ts`    |
| A discovery-only newborn gets a stable age anchor, or the change-push cycle never settles while the daemon is down | `DiscoverySeen.since` (`bridge/inbox-payload.ts`) |
