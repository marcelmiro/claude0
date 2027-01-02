# Portkey

Mechanism notes for the phone client (`src/bridge/public/`). Driving it in a real
browser: [portkey-design-loop.md](portkey-design-loop.md). Home is the inbox:
[inbox.md](inbox.md). The app shell and its updates: [ADR 38](adr/0038-portkey-shell-is-cache-first-with-explicit-updates.md) (cache-first) and [ADR 21](adr/0021-offline-app-shell.md) (fetch timeouts, resync).

## Modules

Unbuilt ES modules, typechecked as JS by `tsconfig.web.json` (§ Typed bridge responses). Each file opens with what it
owns. Listed roughly in import order, lowest first (`modules.test.ts` fails on an import cycle).

| Layer        | Modules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundations  | `trace.js` (`traceCatch`, caught errors to the host's debug.log, § Caught errors), `bridge-json.js` (the one trusted read of a bridge body, § Typed bridge responses), `table-layout.js` (markdown tables sized to the bubble, § Tables), `charts.js` (marked tables drawn as charts, § Charts), `drawing.js` (what Claude draws, § Drawings), `markup.js` (the `html` tag, markdown), `icons.js`, `hold.js` (how long a press is held, and a key's), `reload.js` (§ A reload), `state.js` (signals shared across modules), `repos.js`, `transcript.js` (pure turn reads), `exchanges.js`, `search-jump.js`, `reading-position.js`, `failed-sends.js`, `drafts.js` (unsent text, per session), `session-format.js` (titles, sections, ordering), `row-moves.js` (where an action puts a row before the bridge has), `pages.js` (§ Pages), `dictation.js`                                                                |
| Network      | `net.js` (patched fetch, net trace, wait timings), `crash.js` and `client-errors.js` (uncaught errors to the bridge log, § Client errors), `feedback.js` (toasts), `request.js` (every POST, § Typed bridge requests)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Server state | `in-use.js` (whether someone is at this screen), `data.js` (session list, open thread, read clears, `open`/`back`), `push.js`, `stream.js` (SSE, resync, goodbye)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Verbs        | `actions.js` (session POSTs), `deliver.js` (a message to the bridge, with the bubble that stands for it), `prepare-attachment.js`, `clipboard.js`, `press.js` (long-press, tap-to-copy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Views        | `images.js`, `lightbox.js`, `find.js` (§ Find), `turn.js`, `report-parts.js`, `report-document.js`, `report.js` (the turn list, § The thread as reports), `waiting.js`, `risks.js` (what an approval card warns of), `cards.js`, `send-failures.js`, `dictation-take.js`, `slash-menu.js`, `composer-button.js`, `take-row.js` (the waves while it records), `quick-answer.js` (§ Swipe to answer), `links.js` (§ Links out), `press-menu.js` (§ Menus), `session-menu.js` (what a session's or a message's menu offers), `lists.js` (§ Lists), `composer.js` (the message box, from the seven before it), `files.js`, `next-page.js` (§ Pages), `sheets.js`, `agents.js`, `outgoing.js` (sends that aren't turns yet), `dock-banner.js`, then the screens `rows.js` (the list's bar and rows), `swipe-actions.js`, `pr.js`, `history.js`, `new-session.js`, `detail.js`, `wide.js` (Home, and what stands beside what) |
| Entry        | `app.js` (`App`, toasts, boot)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

- A call that would point up a layer is inverted instead: `net.js` runs the image pump
  through `onRequestSettled`, which `images.js` registers.
- A module's `let` can only be assigned inside that module, so a writer elsewhere calls
  the owner's function (`markUnconfirmed`, `paintSavedSessions`, `noteForeground`).
- A signal one module owns lives in that module; `state.js` holds only shared ones.
- A new module needs an entry in the server's `STATIC` map, in `SHELL_PATHS` in `sw.js`,
  and a `modulepreload` link in `index.html`; `sw.test.ts` fails without any of them.

## Typed bridge responses

What the bridge sends the phone is typed once, in `src/types.ts` (§ What the bridge sends
portkey): `SessionsPayload`/`SessionRow` for `/sessions`, `TranscriptResponse` for
`/sessions/:id/transcript` (a full `TranscriptPayload`, a `TranscriptUnchanged` for a held
`?rev=`, or a `TranscriptAppend`), `TranscriptEvent` for the stream's `transcript` frame,
`HistoryPayload` for `/history`, `ReportResponse`/`ReportImages` for `/reports/:id`,
`DictateResponse`/`DictateRefusal` for `POST /sessions/:id/dictate`, and one type for every other route the phone reads (`/repos`,
`/push/*`, dictation, the composer's skills and pins, the changes, diff and PR
cards). Two cover many routes:

- `Refusal` (`{ ok: false, reason }`) is what any route answers when it refuses. `reason` is a
  `RefusalCode`, the one vocabulary of codes the bridge sends (core's `SendRefusalCode` among
  them), so a misspelled code fails where it is sent. `Refusal<R>` narrows it to one route's
  codes, and a reader that compares `reason` takes its route's type (`GuardRefusal`,
  `DictateRefusal`, `AnswerReply`, `ClarifyReply`): comparing against a code
  that route never sends fails. `feedback.js`'s `REASON_TEXT` words every code not in its
  `RawReason` list, so a new code fails there until it gets words or joins the list. The
  handoff refuses with sentences portkey shows as they are (`HandoffRefusalText`), not codes.
- `ActionReply` is what every session verb answers (`/sessions/new`, `/sessions/:id/<verb>`).
  It is one flat shape, not a union per verb, because `actions.js`'s `action()` reads every
  verb through one reader; `core/`'s `SendResult` is a `Pick` of it, and a verb whose reader
  compares its codes declares them (`answerSessionQuestion` returns `SendResult<AnswerRefusalCode>`).

Both sides read the same declarations:

- `server.ts` builds each response as its type (`projectSession`, `computeSessionsPayload`,
  `composeTranscriptPayload`, the `?rev=` fast path's `satisfies TranscriptUnchanged`,
  `historyPayload`, `reposPayload`, and `satisfies` on each
  literal body the phone reads, refusals included), and `stream.ts` builds the delta GET
  body and the pushed frames from them (`transcriptGetBody`, `pushTranscript`,
  `pushSessions`), so a field that drifts from the type fails `bun check`. Write an optional
  key as `key: cond ? value : undefined` (JSON drops the undefined), never
  `...(cond ? { key } : {})`: a spread skips the excess-property check, so a renamed key
  would pass.
- `fixtures.ts` builds the fixtures bridge's canned bodies as the same types
  (`fixtureSessions`, `fixtureTranscript`, and `fixtureData`'s union of route bodies), so a
  renamed field fails there too. A fixture that doesn't fit its type is fixed in the fixture,
  never by widening `src/types.ts`.
- Portkey's JS imports the types through JSDoc (`@typedef {import("../../types").SessionRow}`)
  at every `await bridgeJson(r)`, plus what holds or renders a response past it: the signals and
  caches (`state.js`'s `sessions`, `transcript` and `historySession`, `history.js`'s
  `history`, `files.js`'s caches), component state (`files.js`'s
  `/changes` and `/diff` screens, typed as the body or the client's `{ error: true }`/
  `{ offline: true }` placeholder and narrowed by the placeholder's key), and every
  component's props and helper's parameters through `@param`.
- `src/types.ts` imports nothing, so `tsconfig.web.json` can load it: a type the phone reads
  lives there, never in a server module (importing one drags its Bun and Node code into the
  browser check).

`JSON.parse` and `Response.json()` return `unknown` in portkey
(`src/bridge/web-types/portkey-globals.d.ts`), so nothing parsed flows into typed code
unchecked. A bridge body goes through `bridgeJson(r)` (`bridge-json.js`): the one cast in portkey, typed at the
`/** @type {X} */ const body = await bridgeJson(r)` that receives it and never cast deeper
in. A body the page keeps for a later launch (the session list, repos, saved threads) is
written with `saveBody` and read with `savedBody`, which stamp it with the shell build and drop a
copy another build saved: a shell update starts from a fresh fetch. What the page itself stores (drafts, failed sends, the net trace, the last-open stamp,
the worker's tap stash) is read field by field, each record of another shape dropped.
`jsdoc-casts.test.ts` fails on any other JSDoc cast but a literal start value
(`/** @type {X | null} */ (null)`). A body the server may refuse is typed as the union it sends (`X | Refusal`)
and narrowed by the refusal's side (`"reason" in body`, `body.ok === false`), never by the
success field's name: `"key" in body` on a key the type no longer has narrows to `unknown`
instead of failing, so a renamed field would pass. The client's own fallback for a body that isn't JSON goes
through `try { x = await bridgeJson(r) } catch { x = {} }` with `x` typed to allow it, never
`bridgeJson(r).catch(() => fallback)`: the body type can't be inferred through `.catch`, so it
reads as `unknown`. A response type that the client builds a
stand-in for (a just-launched thread, a History row opened as a session) fills the fields it
lacks with their empty values instead of loosening the type.

**All of portkey is strict.** `tsconfig.web.json` runs `strict` with `noImplicitReturns`,
`noUncheckedIndexedAccess` and `noFallthroughCasesInSwitch`, and `tsconfig.sw.json` checks
`sw.js` the same way against the WebWorker lib (`src/bridge/web-types/sw-globals.d.ts` gives
its scope the service-worker members), so an unannotated parameter, an untyped `useRef(null)` or
`useState(null)`, or a nullable value read unchecked fails `bun run typecheck`. htm templates
are untyped: the check never compares the props an `html` call passes with a component's
`@param`, nor a handler bound there with the event it gets, so those annotations are what
the component's body is checked against, not its callers. The conventions:

- A handler bound in a template takes `ElementEvent<E, T>` (`markup.js`): the event with its
  `target` an element and its `currentTarget` the element it is bound to (`T`, for an input
  that reads its own value). A listener added with
  `addEventListener` narrows `e.target` itself (`instanceof Element`).
- An element ref is typed at its `useRef(/** @type {HTMLDivElement | null} */ (null))` and
  read behind a check, even where the element is always mounted.
- A tool call's raw arguments (a hook's `tool_input`, the approval card's `input`) are
  `ToolInput` (`src/types.ts`): every field `unknown`, read behind `typeof`. The thread's
  turns are `SlimTurn`s, whose tool inputs `slimTurns` cut to string `ToolArgs`.
- `beginSend` returns `message is SendableMessage` (`failed-sends.js`): past it, every file
  of the message is in memory, which `deliver` needs to upload them.

## Typed bridge requests

Every JSON body the phone POSTs is typed once too, in `src/types.ts` (§ What portkey sends
the bridge): `MessageRequest`, `AnswerRequest`, `DecisionRequest`, `RewindRequest` and one
per other route. Request bodies are untrusted network input, so the two sides hold them
differently:

- Portkey POSTs through `request.js` only: `postVerb(id, verb, body)` for a session verb,
  `post(path, body)` for the rest. `SessionVerbBodies` and `BridgePosts` (`src/types.ts`) give
  each its body and its reply, so a field, verb or path that changed on one side fails the
  typecheck. Neither rejects: a failure comes back as `{ ok: false }` with what to show
  (`reason`), the bridge's own `code`, the HTTP `status` (0: no response) and whether it may
  have landed anyway (`uncertain`). Only the bridge's `ok: true` is a success. `action()`
  (`actions.js`) adds the refresh and the failure flash. The diagnostics (net trace, client and
  caught errors, `dtrace`) and the goodbye beacon send on their own.
- `server.ts` must have a route for every session verb and fixed path: `SESSION_ROUTES` and
  `ROUTES` are keyed by the same two types, so every other POST carries its id in the body: a
  path with an id in it matches a pattern, which no type checks (`PATTERN_ROUTES`, reads only).
  The dispatcher decodes the path once and refuses a malformed escape or an id without a
  session id's shape (`bad-args`), so a session route gets a checked id. A search param arrives decoded already: decoding it again breaks a file name holding a `%`.
- A route reads its body through `jsonBody<X>(req)`, typed `Untrusted<X>`: `X`'s keys (of
  every member, for a union), each value `unknown`. A body that isn't a JSON object is refused
  (`bad-request`) before the route sees it. A route narrows each field with its own
  `typeof`/`isValidSessionId`/`isRecord` check before use, so reading a field the type no
  longer has, or passing one on unchecked, fails `bun check`. An array field is pinned to
  `unknown[]` first (`Array.isArray` alone narrows to `any[]`). Never type a body as an
  already-valid `X`.
- A field drawn from an allowlist is a literal union in `src/types.ts` (`WakePreset`,
  `ModelArg`, `EffortArg`). Core's runtime list (`WAKE_PRESETS`, `MODEL_ARGS`, `EFFORT_ARGS`)
  `satisfies` it, with a completeness assertion beside it, and the route still narrows through
  the list's guard, so the type, the list and the page's options (`sheets.js`) can't drift.

## Screens and back

There is no router: each screen is a signal, `App` draws those that are set over one another (§ Pages), and back
clears the top one. Search and the new-session picker take the list's place under its bar, so an open
session stands over them: one opened by a notification tap shows at once, and back returns to where the list was.
From an empty search that is the list itself (`leaveSearch`); from
[results](search.md#opening-a-result), the same results. Every exit from a session,
archive/snooze/block included, goes through `back` (`data.js`). The open session also survives a relaunch: `open`, `back`
and every hide stamp it in `localStorage`, and boot reopens it if the stamp is under 10
minutes old (however old where the list stands beside it) and the list still has the session, or a reload was showing it (`restoreLastOpen` in `data.js`; its `open`
wait trace carries `restored`). A notification tap or deep link at boot opens after it,
so the tap wins. Swipe-back belongs to the page on top.

### A reload

Going from one session to another opens each where it is most useful (§ Reading position); a reload changes nothing. As the page
goes, or is hidden, since iOS drops a hidden page without a word, each part says what it shows (`overReload`, `reload.js`),
and takes it back as it is first drawn (`shownBefore`):

- **The conversation**: the element at the top of the view, as its exchange and the way down to it (`spotOf`), held there
  until the reader moves, while figures load and the confirmed copy replaces the saved one. It wins over an unread reply, a
  search match and a card. The open folds come back with it.
- **Over it**: changed files, a diff, background work, an agent, and how far each was scrolled.
- **The list**: how far it was scrolled, a search with its repo, the new-session picker.
- **The keys**, on a Mac: the message box, the messages or the row.

It is kept in `sessionStorage` for 10 minutes. Menus, an open image and the white mark don't come back.

## Thread rendering

| Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Where (`src/bridge/public/`)                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| A long thread normally draws its newest 100 turns (drawing all 2,400 turns of the longest session froze the page ~300ms): the last 20 as it opens, or as many as fill the screen and 700px above it, and the rest 10 at a time once the page has slid in and scrolling has paused, each part added above without moving what is on screen; an empty trigger above them adds 200 more whenever it comes within 600px of view, once scrolling has paused 150ms — the growth rewrites `scrollTop` to keep the turn being read in place, which would stop a fling mid-way. The window's start is an absolute turn index set once per session, so turns arriving at the bottom never remove history above a reader; it never splits an exchange, so it starts where one opens (`startsExchange`). K with no earlier message drawn scrolls to the window's top, which grows it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `Detail` (`THREAD_WINDOW`, `THREAD_WINDOW_FIRST`, `moveByPrompt` (`keys.js`)), `EarlierTurns` (`detail.js`)                         |
| One working indicator: the live row (§ The thread as reports) once the current turn's prompt is in the thread; until then (a send not yet landed) the live tool chip while a tool runs, else the same row drawn by `SendState`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `LiveWork`, `liveOwned`, `RunningTool`, `SendState`                                                                                 |
| A compaction is one card. In flight (Claude writes nothing to the transcript until it ends): a steady mint border, the pulsing dot, "Compacting" and m:ss on tabular digits, over one line naming the tokens being summarized (the context's tokens, below); no bar, because one fill beside a ticking clock reads as progress and nothing in it moves. That line holds the bar's height, so the landed card replaces it without moving. It stands in for the working line and for a `/compact` sent from here; the bridge's `compacting` is the PreCompact hook edge AND-ed with a running native status, and `compactingSince` is when event.sh logged that edge (`logged_at`). Landed: "Compacted" or "Auto-compacted", the context before → after as percents of the session's window (the header's percent, below; token counts and no bar when the window is unknown), and a bar of the same: a faint before fill, a mint after fill, and a tick where autocompaction fires — Claude Code's `autoCompactWindow` user setting, which the bridge ships on every transcript payload (`core/auto-compact.ts`), ticked only when it's inside the window. A `/compact` with arguments adds them under the bar. Tap for the summary without the wrapper Claude Code addresses to the model (`compactSummaryBody`, `shared/message-text.js`); open, the card's top pins at the top like the Worked fold's header and closing puts it back where it was (`anchorFold`), except inside an open Worked fold (a compaction mid-turn), where the fold's header holds that spot and the card stays in flow. The parser folds the `/compact` turn(s) into the summary turn and attaches the boundary's `compactMetadata` (`foldCompactCommands`, `core/transcript.ts`): Claude Code writes the command record after the summary and any replies it kept, sometimes linked to the pre-compaction tip instead (`parseActiveBranch` rejoins it by `promptId`), and a queued `/compact` as bare text before it too | `CompactRow`, `CompactingRow` (`turn.js`), `compactionInFlight` (`core/hook-events.ts`)                                             |
| The context percent, in the header from 30% and on a compaction card, is tokens over the session's window. Tokens: the last real reply's `usage` (input + cache creation + cache read, the sum Claude Code's statusline input documents; a reply whose usage is all zeros is skipped: Claude Code's `<synthetic>` replies (an API error, "No response requested.") and the replies it re-writes after a compaction), or a newer compaction's `postTokens` — no reply has measured the context yet, and Claude Code's own statusline reads 0 until one does. In real transcripts `postTokens` runs ~30–70k below the next reply's measure, so the percent reads low for that one gap and jumps when the reply lands. Window: `context_window.context_window_size` on the session's newest main-thread tool or Stop event. Nothing else records it per session — the model id and the logged API params read the same at 200k and 1M — and Claude Code sends it on tool, Stop and SubagentStop events, not SessionStart. The hooks reference doesn't document it (the statusline input does), so `claude0 doctor`'s `context-window` check warns when a finished turn comes without it. When that event lacks it (a Claude Code that stopped sending it) or none is logged (no tool call or turn end since the session started, or a log the reaper removed), the window is the `/<size> (N%)` of a statusline that renders one; else the percent is omitted and a compaction card shows token counts. `contextWindow` is a volatile payload field: it moves without the transcript                                                                                                                                                                                                                                                                                                                                                                                                                     | `usageReader` (`core/session-transcript.ts`), `contextWindow` (`core/model-effort.ts`), `contextWindowSize` (`core/hook-events.ts`) |
| Slash-command turns are a normal user bubble with the `/name` in mono; long-press is copy-only. Queued and sending bubbles of a command render the same way. A queued command's bare-text record (written at dequeue, before its runner record) parses as a command turn too (`core/transcript.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `Turn`, `commandBody`                                                                                                               |
| An optimistic send bubble has its final look from the tap, full strength or, while Claude works, the queue's dashed outline: the bridge confirms it reached the pane (the `/message` answer, `ackMs`) in 0.37s at the median. It is drawn as the thread's last exchange (`going`, `Thread`), so it stands from the first frame where it will stand once Claude Code records it, and any send scrolls the thread to its end. The line under it keeps its place empty until then, since Claude hasn't heard of it; then it says "Working". It says "Sending" from 1s unconfirmed (3% of sends), counting m:ss from 10s (`sendingLabel`, `SendState`), and in red what went wrong once it failed (`FailedSend`), all in the same place, or that the session is being restored: never the bubble, which would grow and shrink (a delivered `!cmd` shows "Running · <elapsed>", a delivered `/command` a plain sent bubble — Claude Code writes both only when they finish); a server-confirmed queue entry is full-strength text in a dashed grey outline with a clock and "Claude reads this next" (Claude Code takes a queued message between two steps, not at the end of the turn; a queued `!cmd` says "Runs when Claude is done") — they never share a look. A send the bridge saw Claude queue (`queued` on the `/message` answer) takes the queued look itself: one queued during a compaction has an enqueue record with no text, so it reaches `queuedPending` only when the bridge typed it, named from the send it confirmed queued (`namedQueued`, `core/message-queue.ts`); one typed in the terminal stays out. A queued `!cmd` IS enqueued with text, but without its "!" — `withBangPrefix` (`shared/sync.js`) restores it for commands sent from here so it renders and dedupes as the bash command                                                                                                                                                                                     | `SendState`, `QueuedTag`, `.bubble.queued`, the `pendingSends` comment                                                              |
| A history image is a thumbnail read back from the JSONL: the transcript payload carries only a byte-free marker with a `ref` (record uuid + block index, `toBlock` in `core/transcript.ts`), and `GET /sessions/:id/image/:ref` decodes that block (`core/transcript-image.ts`). Images load last: a skeleton until the full transcript is in and no API request has been in flight for 400ms, then newest-first, two at a time; an unreadable one reads "Image unavailable". The thumbnail is one square before and after it loads. Whatever else changes height above the reader (figures, earlier turns), `readingMark` and `drift` (`reading-position.js`) keep the first thing that starts on screen where it is. Tapping any image (history, a sending message, composer tray) opens it framed and inset over the blurred thread with a × (so a screenshot of portkey itself still reads as a preview), easing in and out. A user turn draws its images first, side by side, three to a line or four as two and two (`Attached`), then 📎 file chips, then the caption, though Claude Code records the text block before the images; an attachment send renders in that same layout, as one `.turn.sending`, its file chips under the name the bridge saves them as (`safeUploadName`), until the real turn retires it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `TranscriptImage`, `pumpImages`, `Lightbox`, `pendingImageSends`                                                                    |

## The thread as reports

[ADR 39](adr/0039-portkey-threads-read-as-reports.md). The turn list is a list of exchanges: a message from the user and everything until the next one, `!` command, slash command or `/compact` (`exchanges`, `startsExchange`, `exchanges.js`). A message sent while Claude works opens one too, so each stands over what Claude wrote knowing it; grouped under the first, 113 of 139 such messages in 14 days hid something written before them. Cut short that way, an exchange has no reply and shows Claude's last note before the message in its place (`lastWords`), folded. Inside one, each Claude turn is a `Seg`: a background task finishing on an idle session, or a peer message waking it, starts a further turn of the same exchange, not an exchange of its own.

- **Turns**: Claude Code stamps `turnPosition.turnIndex` on each record that starts a turn: a typed prompt, a notice, a peer message. A compaction summary carries one too, but it can't place the compaction: Claude Code stamps it with the running turn's number, or the one before when it fires as a turn starts (39 of 423 autocompactions on this host), idle or not. The parser carries it as `turnIndex` (`recordToTurn`, `core/transcript.ts`; `slimTurns` keeps it). Notices and peer messages delivered together start one turn, and only the batch's last record carries the label, so `labelBatches` copies it back onto the rest. A turn begins at a numbered record whose number differs from the current turn's, and none yet (after a slash command or a `!` command, which run no numbered turn) counts as different, so a notice waking the session after an idle `/model` dates its turn from itself (`startsSeg`). On a transcript older than the field, a notice arriving after Claude has spoken starts one, and an unnumbered teammate delivery opens an exchange as before. So a compaction is placed by its neighbours, not its number: a `/compact` (`compact.command`, folded in by `foldCompactCommands`) or an unnumbered compaction opens an exchange; a numbered autocompaction right after a finished reply (the session sat idle) is a turn of its own, so the reply stays a document and the wait isn't work; any other is a divider inside the running turn (`startsSeg`). Peer messages stay `queued` either way (Claude's /rewind picker doesn't list them), so the grouping never reads `queued` to find a turn.
- **Finished**: the prompt in full, then its replies as documents (`Replies`, `Doc`), the newest under one row, its heading: "Worked 1m · 7 steps" (`WorkFold`; no failed count: a finished turn's failed calls are mostly routine, and its reply says what went wrong; tap opens every turn's work as steps, below). A turn's reply is the trailing run of its text-only assistant turns. Its answered questions and every user turn with content (a teammate report, an interrupt marker, a compaction, a notice whose `<status>` is failed or stopped (`taskFailed`)) stay visible above its reply; routine notices fold. A turn with no reply (interrupted, or it ended on a tool call) shows only what stayed visible. Claude often replies again when something else wakes it (a background task finishing, a peer message): of 762 prompts in 250 sessions 155 got two or more replies, half of those five or more, and in 44 the longest was not the newest. Only the newest shows: it is nearly always the one that matters. The turns before it fold into one row where they stood: "3 earlier replies · reviewer · 14:17–14:55 ›" (`replyRuns` in `exchanges.js`, `Earlier`; the count is of replies, and turns without one never fold on their own), the senders of the peer messages inside it named. What the user said or answered between them never folds. A reply being read (the thread's end out of view) as a newer one comes stays until you leave the session (`noteNewest`, `report.js`). The row opens in place, a little dimmer than the replies around it, and behaves like the Worked row (§ Toggles hold their place). A turn after the first opens on what woke it (`Woke`): "Task · <the task's summary> 15:12", or, for a peer message, a bare rule with the time on the message's card (`stamp` on `Turn`); a failed notice draws its own line, so its turn gets the bare rule. The newest reply's rule is `--dim`, a step above the table hairlines in a reply. While the exchange started background work that is still live (scripts and workflows Claude launched by their launching call; running agents, and scripts an agent launched, by a start inside the exchange, so one started while a later prompt's exchange is the newest counts there, even when that exchange made no tool calls; services excluded: `waitingOn`, fed by `Detail` from `bgParts`), the row reads "Waiting on 2 background tasks · 1m · …", the time held still. This is display only: like ⏳ it raises nothing ([ADR 26](adr/0026-background-work-is-visibility-only.md)).
- **Older reports fold** (`Replies`, `Folded`, `reportFold`, `report.js`; the newest finished one never does): to an opening paragraph, cut at three lines, and the closing `Needs you:`, `Running:` or `Done:` line in grey (`gist`, `report-parts.js`), with the Worked row away. Of several replies the closing line is the newest's, but the opening is the first's unless that one ended on `Running:` (`answerOf`): later ones, woken by a background task, tend to speak of something else. In 14 days an older exchange's first finished reply wasn't the newest in 58 of 980; of 30 of those read, the earlier one fit the message in about 17 and the newest in about 6. Opened, that first reply stands whole over the later ones, so its first line doesn't move. A tap anywhere on it opens it; the arrows at its first and last line fold it again, and folding from the end keeps the last line in place. Their room at the line's end is kept in the newest report too, so a newer one arriving breaks no line anew. One being read as a newer comes stays whole until it is out of view and the thread has been still for 600ms (`useReadWhole`). Which are open lasts as long as the session is on screen, and over a reload. A note Claude was cut short at (`lastWords`) folds the same way from the start, in grey: it was on the way to an answer, not one.
- **Running**: the finished turns' replies stand and fold as when finished; under it, the running turn's visible conversation, then the live row and, under it, that turn's latest note in full (`LiveWork`), where the Worked row and the reply will stand, so that when the turn ends nothing moves: "Working", the exchange's active time, its latest call (no failed count: mid-run, a failed call is usually routine, and red would read as trouble). The list can say Claude is done before the reply is in the thread: the row stays for it (`useHeldLive`). Closed, it says what Claude is running, or ran last, in place of the step count (`latestWork`), except during the first command after a note, which the note under the row has just announced (over 160 sessions half of those repeated it, against one in seven later); opened, the steps so far come between the row and the note, which becomes the card's last step; with the thread at its end the note holds its place on screen and the row goes up, else the row does. With no steps yet the row doesn't open. Waiting on you, it reads "Worked". It owns the last exchange while a turn runs or waits on you (`liveOwned`), but not while a prompt sent from here to an idle session is still landing (the send marks itself `fresh`; the running-tool chip and `SendState` stand in) and not while only a dialog such as `/model` holds an idle session (a dialog while the hook's pending call has no result in the thread is the turn's own: a permission prompt too tall for the pane arrives as one).
- **Time**: the Worked row and the live timer count active time: each turn from its first record to its last (`workedMs`), with the idle gaps between turns left out, and no total when the exchange's prompt isn't drawn (a tail slice). They also leave out the stretches spent waiting on a question or plan approval (`waitSpans`, `waitedWithin`): an answered one from its call to `answeredAt`, the result's timestamp (`slimTurns`, `core/slim-turns.ts`), and the open one, which isn't in the transcript until answered, from when the hook logged its call (`pendingTool.waitingSince`, `pendingToolCall` in `core/hook-events.ts`; both sides read the tool list `WAITS_ON_USER` in `core/jsonl-reader.ts`) to now. A plan rejected with feedback logs no PostToolUse, so the hook would keep reporting it open while Claude works on: `pendingToolCall` drops an ExitPlanMode once a newer main-thread call opens, and the live row drops a pending call whose result is already in the thread. A permission prompt or a phone approval hold counts as work: Claude Code records no moment of approval, and the result lands only after the approved tool has run. Claude Code's own `turn_duration` records aren't used: they're missing from most turn ends and from every interrupted turn, and some measure from an earlier prompt.
- **Steps**: an opened Worked or Working row is one card under it, a row for each thing Claude did (`buildSteps` in `exchanges.js`; `Steps`, `Step` in `report.js`). Each note starts a step holding the calls after it, until the next note. A note is what Claude says between calls: its text, or a `thinking` block of up to 800 characters, which is how Claude Code logs most of them after a turn's first (`lightTurn`, `core/slim-turns.ts`: 2,959 in 30 days, none drawn before; an empty or longer one is a thought and stays out). A thinking block is never part of a reply. A step never crosses a Claude turn, and its time runs to the next step's start, or its turn's last record, minus waits on you; it shows from 1m. Closed, a step is its note, cut at four lines and a little dimmer than a reply, and one grey line of what it ran: "Ran 6 commands, read 5 files and more · 6m" (`workWords`, `shared/tool-label.js`: the two kinds it did most). In the running step that line is the call running now, in mint, with its time from 5s. Failed calls are not counted: mostly routine, Claude tries again. Every step starts closed; one with no calls opens only when its note is cut. Open, it shows the note in full, then its calls, indented and greyer: rows led by what each did in plain words ("Ran", "Edited": `toolWord`), a Bash call by its `description` with the command in its tap detail, a file by its name with the path a tap away, and a failed call's first error line under it (`StepRows`, `ToolChip`). Calls before any note make a step of the grey line alone, or a lone call's own description or file; a lone described command opens straight to the command. A step of notices only (a background task finishing) is an event line, not a toggle. ToolSearch calls are left out. The subagent view still draws calls as chips.
- **Toggles hold their place**: opening a row or a step keeps its header where it was on screen, and closing puts it back where it was when opened (`anchorToggle`, `anchorFold`). `Detail`'s resize pin restores the header's position for up to a second, or until you touch, scroll or press a key, and stops following live output, which would otherwise throw you to the end of what just opened. An open row's header pins to the top of the thread while its body is on screen (`--thread-top` is the thread's own padding, which sticky insets count from), and an open step's one-line bar takes over from its note's first line under it, the two at fixed heights with nothing showing between them, so a long note can be closed from anywhere in it; a tap on either closes it. Open state lasts while you stay in the session, through the live row becoming its Worked row, and is cleared when you leave it (`openByKey`, `Thread`).
- **A subagent's thread** (`SubagentView`) is this same view of its transcript, with its first prompt folded as "What it was asked" (`agent`, `brief`).
- **Left out**: a teammate's idle ping draws nothing, and an interrupt marker reads "You stopped Claude here" (`turn.js`).
- **Document**: full width, 15px body, white headings on a 21/18/16px scale (16 and 23/19/17 on the report page), open tables with hairline rows and right-aligned numbers (`alignNumbers`), code and links in the text colours rather than mint and peach, the status colours. Text selects natively, and a selection in a reply document blocks the back-swipe (`taken`, `pages.js`); a tap still copies a code span or block. There is no whole-message copy sheet.
- **Spacing**: 8px within one thing, 16 from a message to its answer, 32 to the next turn. The Worked row is the heading of the answer under it (`index.html`, above `.reports .ex .bubble.md.doc > :last-child`).
- **A row's question**: a session that ended on a `Needs you` line shows that line's bold words (`askOf`, `core/reply-line.ts`; its first sentence when it has none; the same words as its notification), before any background work and in white while unread (`stateOf`, `rows.js`).
- **What Claude is told**: `session-start.sh` cats the copy of `src/session-context.md` that every `claude0 setup` writes to `~/.config/claude0/` (a later setup from a checkout without the file leaves the copy in place), for a claude in a tmux pane (not a nested tty-less `claude -p`), and Claude Code adds a SessionStart hook's stdout to the session's context on start, resume, `/clear` and compaction. An edit reaches new sessions after `claude0 setup`, with no HOOK_VERSION bump. Each rule maps to a part of this view: the note before a wait shows in full under "Needs you" in the live row, only the text after the last tool call becomes the document, every reply before the newest folds so each one says again what the user still needs from those (an answer, the outcome of something approved, a correction, an open question), `#`/`##` draw large and a table too wide for the phone turns into records (§ Tables), so it is told to keep to about 4 short columns, plus how to mark a table for a chart (§ Charts) and how to draw anything else (§ Drawings). One rule serves the alerts instead of the view: the `Running:` or `Needs you` line that ends a turn left open, which the held-turn-end rule parses ([notifications § Held turn ends](notifications.md#held-turn-ends)); the swipe reads its recommendation and the `Also possible` line (§ Swipe to answer). Its last paragraph serves neither: how to delegate (subagents by default, `claude0 spawn` when the user asks for separate sessions, a `/handoff` suggestion for unrelated work), which is how sessions learn the command ([inbox § Linked sessions](inbox.md#linked-sessions)). A command few sessions use explains itself instead of taking room in every one: `claude0 spawn` run bare prints how to call it, and a launch prints what to do with the handback (`spawnSession`, `core/handoff.ts`); `c0 image` prints how to caption and link the images when it runs (`publishImages`, `core/report-images.ts`). `scripts/reply-shape.ts` measures how replies follow the rules, one column per version of the file, reading each transcript through `parseActiveBranch`, `slimTurns` and this view's `exchanges`, so it scores the reply this view shows.

### Reading position

`Detail` follows live output until you scroll up, and a session opens at the end. One opened
unread opens instead at the first paragraph of its newest reply, with the end of what's above
it still in view (`reportBounds`), or at the end when everything from there down fits. A session left while its newest reply was
being read, away from the thread's end, opens at that place in it (`keepPlace`, `openingBounds`; kept in memory, until a
newer reply comes). Left further up, it opens at the end. A reload comes back to the very place instead (§ A reload). Until you
move, that start holds while figures load under it (`pin`). The unread flag is read only from a bridge-confirmed list, since the list a cold
open paints from storage can predate the turn, and only until the thread is confirmed too or
you scroll off the bottom. Returning to the open session (a foreground, or a notification tap
on it) runs the check again, but only against the confirmed thread, since the one on screen is
the one you left, and it moves only to a reply that became unread: with none, you stay where
you were. A pending decision, failed-send review or search match takes priority.

The jump-to-latest button sits over the text's right edge, so
off the bottom it shows only while you scroll (a touch or wheel scroll, not content growing)
and fades 1.8s after you stop (`syncFloat`). Nothing steps from message to message by touch: with older
reports folded, several fit on a screen.

### Find

Find, in an open session's menu or ⌘F, takes the message box's place, where the keyboard and the thumb are, and gives it back with its draft (`find.js`; the card is
a child of the dock, so it follows the iOS keyboard as the box does). It searches everything the thread can show, in folds too: messages,
replies, the notes and calls of the Worked steps, agents' reports, answered questions and `!` commands. Not a compaction's summary, which
only repeats what is above it. `allSaid` lists them from the turns, and each name (`data-said`) is on the element that draws it, so a new
kind of row needs both. A call counts once however often its command has the word.

It starts at the latest match that isn't below the screen among the messages and replies, and only without one there in the work: a word like
"test" is in hundreds of commands. Then it goes through all of them, back in time: Enter, ↑ or ⌃K for an older one,
⇧Enter, ↓ or ⌃J for a newer. The match drives the thread's window as a search result does (`searchHit`, `detail.js`) and opens every fold it is
in, down to the call or report (`found.open`). They stay open while Find looks, so that the row a match is in isn't gone at the next, and fold as the word changes or Find closes, except those it was closed on. What folds and unfolds
moves the page for some frames, so the match is held in place for `HOLD_FRAMES`. Matches are painted with CSS custom highlights
(`found`, `found-now`), so the reply's own elements stay as they are. Closing it leaves the keys on the match, lit until the next key or press.

It closes by itself as soon as anything else takes its cursor, iOS's keyboard going down too, so the message box is never away for long; only
leaving the app keeps it (`focusout`). A click or a tap outside the card closes it as well: Safari leaves the cursor in the field for a click
on much of the page. Opening and folding something in the thread (`UNFOLDS`) keeps it, since that is looking too, and so does a finger that scrolls. A reload
closes it.

## Report images

The SessionStart instruction in `src/session-context.md` tells Claude to run `c0 image FILE [FILE ...]` once per illustrated reply. The CLI uses `CLAUDE_CODE_SESSION_ID` and the host’s Tailscale Serve mapping. It prints one private portkey URL after the bridge can read the saved report. Each caption is a one-line paragraph `Figure N. label` right after the sentence it illustrates, and the bare URL sits on its own line. The label is short (under 50 characters) and only names what the image shows and what sets it apart; the prose carries the explanation. A caption is required for placement, must stay on one line (`reportParts` reads a wrapped one as prose) and is shown as plain text. `reportParts` recognizes that URL only on the same host, whatever the port, outside code, quotes and lists. `Illustrated` puts each numbered image where its caption paragraph was and appends any uncaptioned images in file order. Every image has a 1px frame, since a dark screenshot on the dark thread has no edge of its own, and a line under it, "**Figure N** · caption" in muted italic (the number alone when uncaptioned), 28px from the next figure, so stacked images read as separate figures and captions read apart from the prose.

- **Storage.** `saveReport` in `core/report-images.ts` decodes up to 12 PNG, JPEG or WebP files (16 MiB and 32 megapixels each) and copies their original bytes into a private directory under `~/.config/claude0/reports/`. The manifest records the session, URL, dimensions and media types. The source files can disappear. Access expires after 90 days, and a device keeps an image it has shown that long (`cache-control`), so a conversation opened again draws it with the page. `pruneReports` removes old directories at bridge startup and daily.
- **Reading.** In the thread, the transcript has the images' dimensions (`reports`), else `GET /reports/:id?images` does. The terminal link `/?r=<id>` opens a read-only page with the same document renderer and room for adjacent images side by side. `GET /reports/:id` searches every reply under each prompt (one per Claude turn, the thread's exchange boundaries) in the saved session’s active transcript for the first that carries that report link. It returns that prompt’s text and that reply with the image metadata. In the thread, `reportBounds` measures an illustrated reply as one block, and Detail re-runs its opening position as the thread's height changes (`pin`). If the reply is missing or has been rewound, the page shows the saved images alone. `GET /reports/:id/:number` serves individual images, and with `?small` a WebP at most 1,400px wide (`smaller`): what a figure draws, since a screenshot's PNG is up to several MB and a phone is often on a Tailscale relay (60 real ones went from 27 MB to 3.5). `Lightbox` opens on the small one and swaps in the original once it is there, at the same size on screen. All three requests use the [bridge guard](adr/0033-bridge-access-is-identity-not-a-token.md) and bypass the shell cache.
- **Isolation.** `index.html` boots `openReport` directly for report links. Importing the inbox’s data and stream modules would install page-hide handlers that change the last open session and push routing. The service worker also skips report tabs when focusing a notification. The report page has no back control, so `md` (`markup.js`) gives any `/?r=` link left in prose `target="_blank"`: tapping it in the installed app opens the report beside the thread instead of replacing it. `modules.test.ts` fails if the report page's import graph reaches `data.js`, `net.js`, `push.js` or `stream.js`.
- **Viewing.** In the thread and on the report page, every figure gets about the area of a square 42% of the screen's height on a side, its shape deciding how that splits into width and height, and is never taller than 60% of the screen, wider than the column, or wider than half its pixel width (a 2x screenshot's own size). `Figure` sets `--ar`, `--sar` and `--w` on its button; the CSS takes the smallest width. Figures of any shape read at a similar weight, and a tap opens one full size. Report images and sent attachments share `Lightbox`. It opens with the whole image inset, a figure with its caption line at the bottom of the screen (`FigureCaption`, the same line as in the reply), over the image when it is zoomed. Pinch around the detail to inspect, drag while zoomed. A tap on the image or backdrop closes it, or while zoomed goes back to the whole image; × always closes. On a Mac a click on the image zooms where it points and the next one shows it whole again, a trackpad pinches (Safari and Chrome report that differently, `lightbox.js`), the wheel or a drag moves it, and + − 0 and h j k l do the same by key (`lightboxKey`). Reopening or rotating restores the fit.

## Charts

A GFM table directly under a `<!-- chart: bar|hbar|line|timeline [stacked] -->` line draws as a chart, with the table behind a "Table" disclosure; the hint renders as nothing anywhere in portkey (`markup.js`). Portkey draws it, so Claude writes only the numbers, and the chart takes the reply's whole width on every device. It is drawn while the markdown renders, at the width `md(text, width)` gets — none yet means the plain table (`chartedTables`, `charts.js`).

- **Which cells**: labels from the first column, as Claude is told (the second when the first is a 1, 2, 3… rank beside a column with no numbers); every other all-numeric column is a series (`num`: whole-cell numbers with optional separators, currency, k/K/M/B, %; a lowercase m or b is minutes or bytes, so not a number). A total row stays out. A negative value, no numeric column, a stacked hint with a column that isn't all numbers, fewer than two rows, or more than four series on one scale (the palette has four, and a dropped column would make a stack's totals wrong) leaves the table as it is (`chartSpecs`).
- **A timeline** reads label, start and end (`timelineSpec`); a row that isn't two numbers, or ends before it starts, leaves the table as it is. Each bar carries its name and length. The start column's header gives the unit, and when it says what 0 is, as in `Start (min after 22:04)`, that is the chart's title.
- **One axis per chart**: series whose maxima differ more than 5×, or a % column beside a count column, draw as one chart each in the same frame; a stacked hint never splits on scale alone; only a bar stacks (on the others the word is ignored). A % unit belongs to its own column's chart. hbar ranks largest first.
- **Marks**: four categorical colours in fixed order, none of them a status colour, validated with the dataviz skill's palette checker on the card surface (`SERIES`). Gridlines on 1/2/5 steps (`scale`). Values keep a decimal below 100 and every digit to 99,999, ticks are abbreviated (`fmt`). Labels are fitted with canvas text metrics: a long hbar label keeps its file name, x labels space by their real width.
- **Values show wherever they fit.** A stack names its parts inside them and its total on top; of several lines, the highest value goes over its point and the lowest under. Where one has no room, a bar chart keeps its peak and latest, and so does a single line; a tap or a passing mouse shows the rest at that place, with its x label, in the legend when there is one (`pointable`, `showValues`). A tap anywhere else on the chart hides them again. A place with nothing hidden reacts to neither.

## Drawings

A fenced block marked `drawing` that holds one `<svg>` with a viewBox shows as a picture on a dark card (`drawingHtml`, `drawing.js`). Claude draws what isn't numbers this way, a flow, a layout or a screen sketch, as `src/session-context.md` tells it. The fence isn't `svg`, which is how a reply quotes an icon's source.

- **An image, never markup.** It goes into the page as an `<img>` with a data URL. A browser runs no script in an SVG shown as an image, loads nothing it points at and gives it no taps, so nothing Claude copies into one can act in an app that approves commands, and swipes and scrolling go on through it. It also has its height from its viewBox before it is drawn, so the thread doesn't move. An HTML frame gives neither: its height comes after it loads, and it takes the touches.
- **Its look** comes with it, since an image can't see the page's stylesheet: `THEME` holds the variables Claude is told to colour with, and the app's font, which beats one Claude names. A viewBox 342 wide is an iPhone's size one to one; a wider screen enlarges it up to 410px, centred, since stretching it across an iPad would only make the words huge. The file declares twice that size, because the full-screen viewer never shows an image larger than it is. Text in an SVG doesn't wrap, so Claude is given a width per character.
- **What wouldn't draw** (no viewBox, broken XML) shows its source as a code block. A bare `&` is repaired.
- A tap, or Enter on it, opens it full size (`Lightbox`).
- The terminal shows the source.

## Code blocks

A code block in an assistant bubble or a reply document wraps, whether it holds prose, a command or code. The wrapped part of a line hangs 2 characters past that line's own indent, so it doesn't read as a new line. A short hyphenated word (`--flag`, a date) never splits at its hyphen (`wholeWords`). Each source line is its own element (`codeBlock` in `markup.js`), with its newline kept in the text, so a tap or a selection copies the source without the wraps.

A block laid out in columns keeps its lines and pans sideways, because wrapping garbles it: box drawing, or two lines whose words line up after a gap of 2+ spaces (`inColumns`). Its right edge fades, so a cut between two columns doesn't look like the end. Over 30 days of real transcripts, 468 of 511 blocks had a line too wide for the phone, and 57 of those were in columns.

## Tables

A markdown table in an assistant bubble or a reply document never pans sideways. It renders in one of two forms, picked for the bubble's width while the markdown renders, so the first paint is final:

- **Sized grid** — every column starts at its longest word (at least 72px, or its one-line width if that's less) and the spare width goes, 4px at a time, to the column that saves the most wrapped lines. Columns that fit stay on one line. Used when that grid fits the bubble and no body cell wraps past 4 lines (header cells are exempt).
- **Records** — otherwise, one framed block per row, in the grid's frame and header fill. The row's first cell is a header strip (its column label above it, the value bold; a `#`-style first column of ≤3 characters joins the second: "1 · Zaro…"). Each other cell is a field: its label sits in a shared column beside the value, or above it at full width when any value in that column won't fit beside it — decided per column, so every record lines up alike.

Widths come from text metrics, not the DOM: canvas widths per character in the CSS's own fonts, calibrated once against a hidden probe (`browserMetrics`), then a simulated greedy wrap. Measuring rendered tables instead cost ~50ms of forced layout per pass on a 71-table thread; the metrics cost ~0.2ms per table cold. Over 1,922 tables from 30 days of real transcripts at a 390px phone, 861 render as grids and 1,059 as records, and none of the grids overflows the bubble or wraps a body cell past 4 lines in the browser's own rendering.

| Concern                                                                                                                                                  | Where (`src/bridge/public/`)                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Form, column widths, label placement                                                                                                                     | `layoutTable` (`table-layout.js`)                                      |
| HTML for each form                                                                                                                                       | `tableHtml` (`table-layout.js`)                                        |
| Width the bubble gives a table: a probe bubble read before paint and again when the thread's width changes (rotation); `md(text, width)` caches by width | `bubbleWidth` (`state.js`), `Detail` (`detail.js`), `md` (`markup.js`) |
| marked wiring: only a top-level table is sized — one inside a list item or quote sits in a narrower box and keeps marked's plain `<table>`, which pans   | `sizedTables` (`table-layout.js`)                                      |
| Other markdown surfaces (approve card, teammate messages, compact summary) call `md(text)` with no width: marked's plain `<table>`                       | `md` (`markup.js`)                                                     |

## Linked sessions

Home marks a grouped row with a short bar in the group's color on the list's left
edge, clear of its words. The family's original shows its title in that color (`Row`, `rows.js`).
[Inbox](inbox.md#linked-sessions) describes where links come from.

An explicit handoff offer arrives with the origin’s inbox row. `HandoffCard`
stays in the thread so the composer and Claude’s native questions remain usable.
The phone posts an offer ID and a decision. The server owns the document, task,
destination and kickoff. A push can remove the claimed offer before the new
window registers, so the card keeps its pending state until the request settles.
Approving leaves the current session open. The result uses a separate notice
so it can follow the user to another thread without clearing the composer’s Undo.

## New session picker

One list of names under the list's own bar, whose field searches it (`pickerField`): the repos used last first,
because the thumb is already at the top after tapping +, then the others A–Z (`NewSession`).

- **Used last** is up to 6 base repos ranked by transcripts touched in the last 14 days,
  counting each repo's project folder in `~/.claude/projects` plus its managed worktrees'
  (`recentRepos`, `core/recent-repos.ts`). It is stat-only and runs inside the `/repos`
  cache, which sets `recent` (rank) on those base rows. Search's list of repos uses the same
  rank (`repoRank`) until a search orders them by matches. There is no config pin: it replaced `repositories.priority`.
- **A repo's name launches its base checkout in one tap.** A trailing "N worktrees" is a
  target of its own that opens them in place. They are newest HEAD commit first
  (`discoverRepos` → `commitTimes`), each launchable. A detached worktree is named by its
  folder. A leading segment every named branch in the group shares ("marcelmiro/") is left
  out, except for screen readers (`sharedPrefix`).
- **The only warning** is a base checkout off main/master ("on <branch>" beside its name): a
  session started there lands on someone's branch.
- **Search:** every word must match. A query the repo name answers alone keeps worktrees
  folded; otherwise worktrees match on repo + branch + folder + short sha, under their repo.
  Results rank name-prefix, then used last, then A–Z. Return launches a lone target, or the top
  repo when its name starts a one-word query (`enterTarget`).
- **Launch** keeps the picker open: the tapped row shows a spinner, and every other row is
  disabled so a second tap can't launch twice. A failure shows on the row and a tap retries
  it (`launchSession`, `pickerLaunch`). If the picker was left meanwhile, the session is not
  auto-opened: Home shows "Starting…", then one line at its top that opens it, or retries
  (`launchNotice`). The phone mints the
  session id and sends it with `/sessions/new`, so when the response is lost (timeout or a
  dropped tunnel) it looks for that id in the list before calling the launch failed — the
  bridge may have opened the pane anyway, and a blind retry would start a second session.
- The sidebar's `n` mode is a separate surface: it keeps `discoverRepos` order (repos with a
  live session, then A–Z).

## Message box

One bubble with the conversation fading out under it (`.composerwrap` in `index.html`): the text, and one button at
its right (§ Composer button). The box's corners are the button's plus the padding, so the gap round it is even.

Longer than the box, the text scrolls with no scrollbar: its last visible line fades on each side it goes on past
(`.dock textarea:not(.fits)`, `wide.css`), and is clear at the top and the end. `grow` (`composer.js`) says whether it fits.

The thread runs under the box by a fixed `--lap`, not by the box's height: the box still takes its own room in
the page, so following output, the keyboard's ride and every "at the end" test work as if nothing overlapped.
Code that measures what can be read of the thread takes the lap off (`underBox`, `reading-position.js`). A note
above the box, or a card with a draft kept under it, turns the lap off, since both need plain ground.

### Lists

Typing `- ` at the start of a line draws a bullet, `•`, which says the list is on (`dashToBullet`); it is sent as drawn.
Return on a line that starts with `1. ` or a bullet starts the next one (`returnInList`, `lists.js`). Over 60 days 97%
of the owner's next numbers were one more than the line above; the rest skip, because the numbers are references to
Claude's points. So:

- The next number is this line's plus one, and no line already written is ever renumbered.
- One Backspace takes the whole number back (`nextItem`, `composer.js`).
- Return on an empty item ends the list, and Return again sends, as after any line. Send with an empty item last
  leaves it out.

On a real keyboard it is Shift+Return that starts a line, so that is what goes on with a list; Return alone keeps its
meaning.

## Composer button

One button right of the textarea (`ComposerButton`). A **tap** does what is wanted then: it dictates while the box is
empty and sends once there is a draft. Everything else is in the menu it pulls up, which the handle on it shows.

- **Dictating** (§ Dictation). Without an OpenAI key on the host (`GET /dictation`) the empty box's face is
  `＋` and a tap opens the menu with its rows tappable instead. `GET /dictation` and
  `GET /composer` are re-fetched on every stream open (`refreshComposerConfig`): a launch
  whose fetches failed would otherwise keep the `＋` face and no pins until a reload.
  A dictate tap closes the keyboard: left up, iOS laid the page out as if it were down and
  the keyboard covered half the thread. iOS also sometimes raised it on a dictate tap (cause
  unconfirmed — no code focuses the box). For 600ms after a dictate tap, a text field that
  takes focus is blurred and logged as `dictation-trace: dictate-tap-focus` with the element
  (`keepKeyboardDown`).
- **Sending.** A tap within 400ms of the box emptying is the second half of a double tap, and starts no recording.
- **Hold (260ms) or a drag with any upward lean** (past the 10px that separates it from a tap)
  opens the menu above the button, the drag without the wait. Slide onto a row and lift to
  fire it; lifting anywhere else cancels, so a hold released in place does nothing (a quick tap whose thumb slid still
  counts as the tap). Off the
  menu the rows fade (`muted`) to say a lift will cancel. Top to bottom: **Stop** while Claude works and the box is
  empty, else **Clear**; **Attach**, **All skills**, the pinned skills; and **Dictate** nearest the thumb, to add to a
  draft. Stop is furthest, so a slip can't reach it. With a draft it takes a Clear first: with
  one, the owner always sends instead. Holding Escape stops it either way, and fills a Stop drawn over the button.
  If a gesture's `pointerup` never arrives (seen on iOS, cause unconfirmed), the hold timer
  opens the menu after a plain tap with no finger down. A new tap on its full-screen layer
  closes it, on `click` so the tap can't fall through to Send. Each one logs
  `dictation-trace: cbmenu-rescue`: `heldMs` since the lost touch went down, its pointer
  `type`, the element it landed `on`, and whether the hidden haptic switch toggled.
- **Pins** are config `ui.composerSkills` (default `["/compact"]`, served by `GET /composer`); the row's icon is their `/`.
- **The slash menu** lists the repo's, the user's and the plugins' skills, and of Claude Code's own commands those that work
  from here (`BUILTIN_COMMANDS`, `core/skills.ts`).
  A skill picked here replaces the `/` and letters typed, where they stand; a pinned one goes to the
  front of the draft and replaces any leading `/command`. The rest of the
  draft becomes its arguments (`withSkill`, `shared/message-text.js`). It never sends. **All
  skills** puts a `/` at the front with the cursor behind it and the keyboard up, which opens the
  repo-scoped slash menu as typing the `/` does: letters narrow it, and a pick replaces them.
  A touch outside that menu and the textarea closes it.
- **Clear** empties text, attachments and bash mode; the "Cleared" notice's Undo puts all
  three back for 5s. With nothing to clear the row stays, dimmed and inert, so the menu keeps
  its shape.
- **Bash mode.** Any action leaves it and keeps the typed command as plain text: a skill,
  dictation or attachment has no meaning in a shell command.
- **Attachments.** Images are downscaled to JPEG and pasted as image paths, as before. Any
  other file goes up as a multipart `file`, is saved as `uploads/<uuid>/<name>` (`saveUploadedFile`,
  `safeUploadName`) and rides in the message as a `[File: <path>]` ref (`withFileRefs`).
  History renders the refs as 📎 marks. A bare path would do for Claude, but a message that
  starts with one is read by Claude Code as a slash command. Files go up at full size, so a
  send with files gets a 5-minute timeout instead of 30s: the bridge types the message once
  the upload lands. A premature timeout makes it unclear whether the message arrived. A file over 30MB is refused when attached (`MAX_FILE_BYTES`), under the bridge's
  32MB `maxRequestBodySize`, which otherwise answers a bare 413.
- **Failed sends.** `beginSend` saves the message and attachment names before clearing the editor.
  A session can have one outstanding message request. Delivery clears that copy. A refusal or
  lost response makes it available for review at the end of the original thread. A notice on
  Home, History or another session opens it there. For a session outside discovery, View
  looks it up by exact ID in History before pagination. Its restore state belongs to the
  review so Back can return to a different archived result. Background work waits for that
  lookup so an archived transcript can't show a dead agent as running. Restore never sends
  the message. In its own thread its bubble stays where it was sent, and the line under it
  turns red: "Not sent" ("May not have arrived" when nothing answered). A tap opens the message menu (`FailedSend`, `askAbout`): Send again uses the saved copy and leaves the
  current draft alone, Edit puts text and files back in the box above that draft. The menu warns of sending
  twice if any attempt was unconfirmed; once a matching entry appeared after the original send it offers Remove
  instead. A refused retry cannot rule out earlier delivery. Nobody has to look for a message in doubt:
  it carries an id (`x-send-id`), the bridge keeps the last 200 with what became of them (`withReceipt`), and once
  it can be reached again the phone asks (`confirm-sends.js`). Sent, the bubble goes; refused, or never seen by a bridge
  that has been up since before it, it reads "Not sent", which is safe to send again. Only a bridge restarted
  meanwhile leaves it to the conversation, and what that can't show stays in doubt. Nothing is resent by itself.
  File bytes stay in memory across navigation. After a reload, the user must reattach missing
  files before sending again. Archive, snooze and block failures also surface on Home and History.
  Only a definite refusal offers Retry. On a server error, Portkey requires both
  `ok: false` and `applied: false`. The bridge makes that guarantee when it cannot open
  the inbox store before a write. An unknown result refreshes the session list and
  leaves a dismissible notice. Repeating the action requires opening the session menu again
  because repeating a relative snooze moves its wake time.
- **Swipe-back**, and the pull that brings in the next session, ignore touches that start in the box.
- **The home-bar edge.** A swipe up that starts too near the screen's bottom edge is iOS's
  app-switcher gesture, and a web page can't claim it. `--dock-gap` is the room under the box: 22px on an
  iPhone, 12 less than the home-indicator inset, with the button 5px further up. Native iOS inputs keep all 34.
  If pulling the menu up opens the app switcher, this is the value to raise. With
  the keyboard up (`html.kb`, set in `index.html`: a text field focused and the visible height
  150px+ under the page's, `100dvh`) the keyboard covers the home bar, but iOS still reports
  the inset, so the gap drops to 8px.

iOS facts this is built on, each measured on an iPhone (Safari 27) and an iPad:

- **Only a tap opens a file picker.** WebKit's file input needs a fresh user activation
  (`FileInputType::handleDOMActivateEvent`), and on iOS a swipe, a still hold or a hold-and-drag
  grants none — tested with every earlier touch more than 5s (the activation window) back.
  So lifting on Attach doesn't open the picker; it shows a large **Attach** button where the
  finger lifted, and that one tap opens it.
- **The picker always starts with iOS's menu** (Photo Library / Take Photo / Choose File) for
  any `accept` that allows images, and no attribute or API reaches the Photos picker directly
  (WebKit `WKFileUploadPanel`). With no `accept`, Choose File allows any type.
- **Haptics come only from a real switch moved by the finger.** Safari has no Vibration API,
  and a scripted click on an `<input type="checkbox" switch>` never ticks (the toggle path
  handles trusted clicks only). An invisible switch, rotated so a swipe up slides its thumb,
  sits over the button (`.cbswitch`): the swipe that opens the menu ticks. It's clipped to the
  button: scaled and rotated, it stood past it and took taps meant for the
  back button just above. A hold-to-open and
  moving between rows can't tick. With the keyboard up (`html.kb`) the switch is hidden and
  the swipe doesn't tick: a touch on it then held back the gesture's pointer events, so the
  menu opened late on the hold timer, no row lit under the finger, and the lift was lost
  (inferred from the symptom and the keyboard-up `cbmenu-rescue` traces, all `on: INPUT`;
  a keyboard-up rescue `on: BUTTON` would mean the switch wasn't the cause).

## Menus

A session's menu, its pull requests, a message's menu and the repos to search are one thing on every device. `session-menu.js`
says what is in them, `history.js` for the repos; `press-menu.js` draws them, for a finger, a mouse and a keyboard. What differs is who asked (`Host.by`):

- **A finger** dims the page around what it pressed. **A mouse** opens it at the pointer (right-click) or under the
  button, on the press, and can go on to a row and let go. **A key** opens it at the row or button it acts on.
  Neither of these two dims, moves in, or turns the order round.
- **The letters** (`Action.key`) show once a keyboard is known (`html.keys`, § A real keyboard). Arrows or j and k move, l
  opens and h goes back, Enter or Space runs. A setting picked by key closes the menu; by finger or mouse it stays,
  for the other one. In the efforts E goes on to the next, round to the first, and only Enter picks: on the way there it
  would have switched Max and Ultra on. Peach stays on the one Claude runs on until then.
- **A Mac has 32px rows** (`html.desk`), touch 44. Every menu takes its row, card and highlight from the same `--menu-*`
  values (`index.html`, a Mac's in `wide.css`): this one, the "/" menu and the message box's own, whose gesture is apart
  (§ Composer button).
- **The pull requests have one list** (`prList`, `pr.js`: open ones oldest first, then merged, and what is said of each).
  The menu shows all of it. Changed files shows the open ones, and merged ones as one line ("20 merged") that opens that
  menu, so the files stay near the top; a single merged one has its own line.
- **A field that was being typed in keeps the cursor**, and with it iOS's keyboard: a press in the menu never takes it
  (`typing`), and Block, which has a field of its own, gives it back.

What holds for all of them:

- **It opens where it was asked for, not at the bottom.** Under a finger, what was pressed shows through a hole in the
  dimming, and the first action, Archive, is beside it. Over a low row the menu opens upward and its order turns round, so Archive
  stays the nearest. A drawer was built and compared: from ••• Archive was 445px away in it, 55px here.
- **One touch.** ••• opens once the finger rests on it or heads down (`landProps`), and the same finger slides onto a
  row and lets go; a long press on a row or a bubble goes on the same way. A finger that leaves ••• sideways swipes
  the header. Resting on Snooze opens its times in its row.
- **A page of it (Block, Model and effort) takes the same box**: same side, same width, and only its height changes
  (`turn`). The page behind doesn't move for Block's keyboard (`keyboard.js` leaves a menu's own field alone). Block
  over a low row goes up to clear the keyboard, and then names the session, whose row it hides.
- **In a menu that already stands, a press belongs to the row it came down on.** A drag there chooses nothing.
- **What closes something is held** (`losesWork`: a turn, an open question, a background script; Archive, Snooze and
  Block all close the window): 500ms, filling the row, also by touch, and also when the sliding finger rests on it.
  An early release says why, a click too. A touch that iOS takes away (`touchcancel`) runs nothing. ⌘E can't be held: a
  Mac never reports the release of a letter while ⌘ is down, so it opens the menu on Archive (`holdLit`).
- **A tap runs from its `click`, not from `touchend`**: iOS 27 is reported to raise the keyboard (Block) only for a
  focus made there. A finger that slid gets no click, so Block opened that way may need a tap on its field.
- iOS can take a long press for a scroll and send `pointercancel` while the finger is still down: the choosing then goes on
  from the touch events. The menu keeps `touchmove` from the page and the rows under it, which would follow the finger.

### One's own message

Its menu (a long press, or a right-click, a trackpad's on an iPad too) is Copy, "Edit from here" and, when files can be put back too, "Edit, and undo file changes". Those two have to be held: each
removes everything after the message, and there is no undo. Let go early it says so; no note stands under the menu. It isn't
offered while Claude works, nor in a parked or archived session, which has no Claude to take the message back; the note then says
what would help. Both work on the words alone, without the `[File: …]` and `[Image #N]` Claude was given (`stripAttachmentPrefix`).
Editing reads the files back into the box: images from the transcript, others from `GET /uploads/<uuid>/<name>` for the 24 hours the
bridge keeps them (`bringFiles`, `actions.js`). On a Mac the words select like any text; by touch a long press is taken. macOS selects the word under a right-click before the
page hears of the click, so the menu gives way only to text selected before the button went down (`onSelection`, `press.js`).

## Links out

A link leaves in a new window, except one to GitHub from the app on an iPhone or iPad, which is followed in place
(`links.js`). There the window is made before the link is looked at: the GitHub app took it and the window stayed
behind, blank, over Portkey. Not documented by Apple.

## Swipe to answer

When a report ends the way one is usually answered, the empty box shows that answer as its
placeholder, and a right swipe across the box sends it (`quick-answer.js`). Over two weeks of
replies, a third of the "Needs you" endings that carried a recommendation got a bare yes, each
costing the keyboard and 5–15s.

At rest the box's left end is tinted: it is the start of what the finger then draws, so there is no arrow, which
would look like a second Send. It comes in the way the swipe goes: its words slide in
from the left with their colour behind them, and it leaves the way it came, 0.25s each (0.4s felt slow). What takes its place (typed text, a
recording, the sent message) removes it at once. As a session opens
with it already known (`opening`: within 150ms, while the page still slides), it is in place without moving: the page
brings it in. Later, it takes the placeholder's place.
With the cursor in the box it steps aside for an ordinary empty box, which has to look ready to type in; with a
keyboard a hint of it stays at the right, "go with your recommendation Tab" (`hint`).
It leaves 64px up from the end, and comes in again within 16px of it.

- **What it offers** (`answerFor`, from the last four lines of the thread's closing reply): "go with
  your recommendation" for a `Needs you` line with a recommendation, "do also possible" for an
  `Also possible` line, "check progress" for a last line of `Running:` once the report is 15 minutes
  old. Never "yes": it is wrong when Claude recommends no, picks an option or asks several things.
  When the user has to do, check or tell Claude something first, there is nothing to accept:
  `session-context.md` has Claude leave the recommendation out, and the box stays empty. Claude decides, since the
  words don't show it: "Check the new photo" can take a yes, "Check your settings" can't. Of 96 real reports, 23 of the 24
  that needed the user first had carried one; with closing lines rewritten under that rule, 1 did, and 58 of 63
  approvals and choices kept theirs.
  `session-context.md` asks Claude for these wordings, and `quick-answer.test.ts` fails when the two
  drift apart.
- **Why 15 minutes**: over 30 days of `Running` reports, 2 of the 64 messages typed sooner asked for
  progress, and 11 of the 19 typed later.
- **When**: the turn is finished, the thread is current (confirmed by the bridge, or its newest turn is the confirmed
  list's `lastTurn`: another copy can end on a question already answered) and scrolled to its end (`endInView`), so the
  question is on screen, and the box has no draft, attachment or dictation. Many of these answers approve a merge.
- **The gesture**: the fill follows the finger, and past half the box (170px at most) it turns solid, the mic turns
  into Send (`onReady`) and letting go sends; less, a second finger or a mostly vertical move does nothing. The touch never becomes a
  click, so the keyboard stays down.
- **What takes the touch**: `AnswerSwipe` lies over the text field, because a touch that starts on
  editable text is also iOS's to use for its caret and selection. A tap on it focuses the box, which
  ends the offer until the box loses focus.
- **The cursor**: on iOS 27 a touch that starts near the text cursor can arrive without its moves: after a
  Clear, an iPad's log showed the swipe's `touchstart`, no `touchmove`, and its `touchend` only as the next
  touch began. That matches [WebKit bug 322561](https://bugs.webkit.org/show_bug.cgi?id=322561), though that
  one needs a text selection and here there was only a cursor. So an answer is on offer only while the
  box has no focus. Focus can outlast the keyboard: the iPad's hide key leaves the cursor in the box,
  through trips out of the app too, so `updateKeyboard` (`index.html`) takes focus out of an empty field
  whose keyboard closed. It reads the height every 300ms as well, since iOS doesn't report every change. A
  field with a draft keeps its focus, or the keyboard wouldn't come back with you after a trip out of the
  app. The menu's Clear takes focus out whenever the report has a usual answer.
- **Swipe-back** can't start here: it leaves the box alone (`taken`, `pages.js`).

## Dictation

Why it records in the app instead of using the iOS keyboard or Web Speech:
[ADR 37](adr/0037-dictation-records-in-the-app-and-transcribes-on-the-host.md). A tap on the
composer button dictates when the host has `~/.config/claude0/openai-key` (`GET /dictation`).

Order of one dictation:

1. **Tap.** A tap on the empty box's button, or Dictate in its menu, starts recording, and a tap on ✓ stops it (`micTap`); so does Return on a keyboard, which
   sends nothing until the words are in the box. It's a click
   handler, so a hardware keyboard's Space/Enter and VoiceOver work too. The tap blurs the
   textarea, so the keyboard closes and stays closed for the take. One mic stream lives for the page's lifetime
   (`ensureMic`): iOS asks permission once per app launch and re-prompts sooner for a
   stopped stream. iOS can mute that kept stream, which happened after the app sat in the
   background, and leave it muted. The track still reads "live" but records silence (0-byte
   takes) with no orange mic dot, so a muted track is replaced with a fresh one before
   recording. A track that mutes or ends mid-take finishes the take. iOS can also leave the
   kept track live and unmuted while it delivers nothing (0 chunks). Every run of such takes
   (1 on 12-05, 3 in a row twice on 12-20) began within ~1s of the app returning to the
   foreground, and the muted check above can't see them. So the first tap after the app was
   hidden always acquires a fresh stream: iOS had already muted or ended the kept one on most
   returns (109 times by 11-21), so this rarely adds a re-acquire. An empty take also drops
   the kept stream, so the next tap acquires a fresh one. It uses the built-in mic whenever one is listed: dictating through a
   Bluetooth earbud came out badly garbled ("The urgency that is. Calculate." for "new
   incidents in better stack"), because earbud mics record narrowband call audio.
2. **Speak on the waves.** The button shows a grey spinner only while the mic stream is being
   (re)acquired, which took ~1.7s after the stream had died. Nothing records then. The
   waves come up the moment the recorder starts. Don't add an AnalyserNode "audio is
   flowing" gate: in the iOS PWA it read pure silence for 8s while MediaRecorder captured
   every word. In the test, counting aloud, 1–18 were all transcribed, and the gate only
   opened on its timeout at "fifteen".
   They stand where the text goes, or in a row under a draft, with the time, ✕ to throw the take away and ✓ to write
   it out (`TakeRow`), and follow the voice level (`startMeter`). The meter is display only, for the same reason. Each take gets a fresh
   AudioContext, made and resumed inside the tap, since iOS runs one only from a gesture. A
   context kept for the page's life kept reporting "running" while its analyser read zeros,
   in streaks of takes until a reload (peak 0 on 42 of 82 takes). A take the meter heard
   nothing of logs `dictation-trace: meter-silent`. Picked from the menu, the take starts from a slide, which iOS
   doesn't count as a gesture, so `startMeter` resumes the context again once the mic is open (unproven on a device).
   A live mic doesn't hold off iOS auto-lock, since only touches reset it, so the tap takes a
   screen wake lock until the take ends (`holdScreenAwake`). It's requested only once the mic
   is acquired. Requested first in the same tap, both of the first wake locks were followed
   by iOS refusing the mic (`NotAllowedError`), and refusals then ran at ~1 in 8 takes,
   lasting until a relaunch: 8 taps over 31 minutes on 11-29. None of the 115 taps on 11-19
   and 11-20, before the wake lock, had one. A refused wake lock logs `dictation-trace: wake-lock-failed`;
   a refused mic logs `mic-error` with the permission state, visibility, the kept track and
   the listed inputs (`micState`), and its flash says to reopen Portkey.

   Only rare failures go to `dictation-trace:` (`dtrace`): mic errors, a failed switch to
   the built-in mic, a take on a non-built-in mic with none listed to switch to
   (`no-built-in-mic`), an empty recording, retries, a silent meter, a refused wake lock,
   and the composer menu rescue. The per-step trace that found the muted-mic bug was removed once 97 takes after
   109 iOS mutes and ends of the kept stream all recorded.

3. **Transcribe.** `POST /sessions/:id/dictate` (multipart `audio`) sends the recording to
   OpenAI `gpt-transcribe` with a vocabulary hint and the language pinned to English (a
   two-word "Deploy now." once came back as Vietnamese), and returns the raw text in about 1s. A
   5xx is retried with the same recording, up to 3 attempts. No response at all (offline, a
   tailnet blip) keeps retrying for 5 minutes, backing off to 15s, with a "No connection —
   the recording is kept and retried" notice after the third failure. Before that, a 4s
   outage threw the recording away. The
   recorder is timesliced (`start(1000)`), and the container is sniffed from the bytes
   (`audioExt`). An un-sliced Safari WebM recording once arrived as just its 5-byte tail,
   with an empty MIME type.
4. **Insert.** The raw text is appended to the end of the box, never at the caret: a caret
   left mid-message put dictations in the middle of the draft (`insertDictation`). A take belongs to the session it was started in. Leaving the
   thread or backgrounding the app finishes the take; back never waits on it. Its text lands
   in whichever composer shows that session when the transcript arrives (`liveComposer`),
   since the one that recorded it may have unmounted. Otherwise it's appended to that
   session's saved draft. Writing only the draft lost takes: going back mid-take and
   re-opening the thread before the transcript arrived left the box empty, and its next
   keystroke saved over the draft. Starting a take leaves bash mode, and a
   take can always be stopped, even with the composer disabled.
5. **Clean.** `POST /dictation/clean` runs `claude -p` (haiku) with the session's terms,
   its recent prose, the personal vocabulary and the learned mis-hearings (`cleanDictation`
   in `core/dictation.ts`). It took a median 3.9s and up to 10.7s over 51 takes. The time is
   mostly the model, not CLI start-up: pre-starting the process while you talk saved only
   ~0.3s median, so it isn't done. Haiku thinks adaptively on long takes (up to ~2K thinking
   tokens), and neither `--effort low`, `MAX_THINKING_TOKENS` nor
   `CLAUDE_CODE_DISABLE_THINKING` turns that off. What `claudePrint` does cut is the tool,
   MCP and skill definitions (`--tools ""`, `--strict-mcp-config`, `--disable-slash-commands`),
   about 22K of ~32K input tokens. On 5 long takes
   that halved the mean, ~8.0s to ~4.7s, with the same fixes. A backtest of 131 logged
   takes against the sent messages kept it that way: with thinking mostly skipped the
   median fell 3.0s → 1.7s with no more rule breaks, but spoken lists converted less
   reliably. Examples of answers to numbered points ("number one, I'd say… Number two,
   yes.") closed that in the prompt; thinking wasn't brought back for it.

   Haiku, not Sonnet, though Sonnet is ~1.5s faster. On a 48-clip benchmark Sonnet turned
   correct words into vocabulary terms 4–7 times per run ("CSM", "local Claude", "Camp One"
   → "claude0"). Haiku did it at most once ("twoe" → "tmux" for a spoken "TUI") and fixed
   about as many real mis-hearings. A prompt that spelled out "keep the speaker's grammar"
   stopped Sonnet's grammar edits but not its term rewrites.

   The prompt turns the dictation into the message as you'd have typed it. It removes
   fillers and false starts, turns spoken lists into numbered lists, and writes spoken
   symbols as typed (`claude -p`, UI/UX, "iff"), and writes a number that points at something
   (a list item, PR, code) in digits ("do 1 and 2"); counts in prose stay words. Digits are
   joined only when read out as one code ("2104"): "Two, one, two, three." came out "2123". It fixes
   mis-heard terms and leaves every other word as said. That target came from your hand
   edits of real dictations. A looser prompt polished fluent sentences and doubled word
   error against typed prompts. A list item keeps the number you said for it: numbered by
   position, "Agree on doing two and three. And four." became items "2. Agree on doing 2
   and 3." and "3. And 4."

   **Tuning the prompt.** `bun scripts/dictation-backtest.ts head=HEAD work=working --runs 3`
   replays every logged take through each prompt with the production call and context (the
   session's transcript up to the take), and scores it against what you sent. The score
   covers rule breaks, guard rejections, your hand edits it reproduces, and learned
   mis-hearings applied. Run 3 times per take: one run is too noisy to compare prompts.
   Judge on the takes whose cleanup wasn't in the box when you sent: elsewhere the sent text
   is the old prompt's output, so the comparison leans toward it. One more example of
   a bare "one, ship. Two, …" list made every score worse.

   The client swaps the cleaned text in only if the raw text is still in the box exactly as
   inserted, so an edit you make meanwhile wins. While cleanup runs, a light
   runs along the button's handle. Each outcome then flashes: the swapped words ("Fixed: myatron
   → Maestro"), punctuation and layout only, "nothing to fix", kept as dictated (guard or
   failure) or not applied (edited). A cleanup that returns after the message was sent, or
   after you left the session, is dropped without a flash. Before this, 8 of 17 changed
   cleanups landed after the message was sent.

6. **Guard.** Cleanup once deleted a whole sentence. So every raw sentence with 3+ real
   words must keep 40%+ of them, the message overall 60%+, and few may be added; otherwise the raw text
   is kept (`guardCleanup`). It checks per sentence, not by word count or longest run:
   legitimate edits drop ~16% of words, and a repeated false start makes word alignment
   ambiguous.
7. **Log and learn.** `dictation-log.jsonl` gets a `take` line per cleanup: the transcript,
   the model's output (even when the guard or your edit kept it out of the box), whether
   it was guarded, its latency and the mic used. On send, `POST /dictation/outcome` adds a
   `sent` line: each dictation's take id, what it left in the box, and the message you
   sent. The recording is kept apart as `dictation-audio/<take id>.<ext>`, newest 200 only
   (`keepDictationAudio`), so a transcription change can be replayed against real takes.
   Short swaps you typed over the dictation ("Betsec" → "betterstack") are kept in
   `dictation-learned.json` (`corrections`, `learnFromOutcome`). The corrected terms lead the
   next transcription prompt, and cleanup gets the pairs as known mis-hearings. Rare terms
   need this: history mining keeps only words used 15+ times, and "betterstack" had 6.
   A pair learned from a send comes back in the `/dictation/outcome` response, and portkey
   shows it as "Learned: Betsec → betterstack" with an Undo (`POST /dictation/forget`,
   `forgetCorrections`): you review each rule the moment it's made, not in a later audit.

   A learned pair is a rule applied to every later dictation, so a swap is kept only when:
   - it isn't an addition, a case-only edit, a tense or plural change, a prefix added, or a
     rewrite over three words. The `claude -p` check below passed "works" → "worked" and
     "loading" → "pre-loading";
   - it looks like its replacement (character-bigram overlap); and
   - a one-word `claude -p` check (run as the send is logged; the reply waits on it) confirms it's a mangled name or term.

   Restructuring a message ("Number one is" → "1", "for" → "as") was otherwise being
   learned.

**Vocabulary.** The transcription prompt is length-limited. It gets the session's repo,
branch, non-builtin skills and recently touched files, then the top 120 personal terms
(`buildContext`). Cleanup gets everything.

The personal terms come from every prompt you've sent Claude Code. Session context alone
missed "DNC", "Maestro" and "EmailBison" whenever you dictated about another topic.

- **Where it runs.** `claude0 dictation-vocab` mines them. The installed bridge (never a `c0 dev` bridge) launches it in the
  background when `dictation-vocab.json` is missing or more than a day old
  (`refreshVocabIfStale`).
- **Memory.** Mining reads every top-level transcript (~4.4GB), so it uses `completeLines`
  with a 64KB cap, which skips longer lines without decoding them. Decoding every line, as `jsonlLines`
  does, peaks at ~500MB RSS; skipping them takes ~120MB.
- **Kept by shape.** Acronyms used mostly in caps, and identifier-shaped words. The
  identifier spelling is canonical ("CustomerOS", not the "customeros" you type).
- **Judged by Claude.** The remaining frequent words go to batched `claude -p` calls that
  keep the domain terms. Their output is matched back against the batch, so a hallucinated
  term can't enter.

## Wait states

One place on each screen speaks about the connection: `ConnPill`, in the session's title
row and in the list's bar, which stays put as the list scrolls (search and the new-session picker have the
bottom banner). A list the bridge
pushed from a cache over 30s old (sync.md) is shown but stays unconfirmed, so it reads
as "syncing" like any other unconfirmed list (`applySessionsPush`). The rules are
`connectionState` in `shared/wait-state.js`:

- Nothing for the first 1.5s a screen's data is unconfirmed (opened, foregrounded, cold
  launch painting the saved list, or the stream dropped): a normal open confirms well
  inside that (wait-trace, 2026-11-30: iPhone median 0.56s, iPad p90 0.44s).
- Then a grey "syncing" pill, held as long as the link still answers — a slow link is
  not an outage (iPhone launches took 10-13s with no outage).
- Red "offline" only on evidence: a request that got no response at all with nothing
  answered since (`linkDeadSince`, set in the patched `fetch` when a request rejects in a
  way the network trace records, an iOS timeout rejected as AbortError included; a 5xx is
  an answer and clears it, as does any stream frame), or the stream down 12s from its
  first error (`streamLostAt`). A foreground clears both, and a request started before it, or
  before the last answer, doesn't count, so neither time spent hidden nor an old request running out does.
- For the first 30s after a launch or a return (`WAKE_MS`) it stays "syncing" all the same: 15 of 101 returns
  after 2+ minutes took over 8s, most of them the device's Tailscale waking, and "offline" came seconds
  before they connected (twice the app was left one second after it). Only two requests in a row failing within
  1s say "offline" then (`linkRefused`): one alone mostly passes, two came right by themselves in 7 of 45.
  Home adds how old the list is ("offline · 10m ago", from `claude0-sessions-at`); the session row has no room for it.
- While the word shows, the context % steps aside so the session name keeps its place.
- An open thread that nothing answered for asks again by itself, 1s to 4s apart, until something does
  (`subscribeFresh`): a stream can outlive the outage, and then no reconnect would ask.
- A thread with nothing loaded shows a few still lines where the end of the reply will be (`ThreadSkeleton`, after 300ms) — the
  same slow or offline; it never says anything about the connection. A session just
  launched from portkey (the picker, or Home's "is ready" notice) opens on an empty thread
  instead: there is nothing to load (`open`'s `blank`).

No motion anywhere: the word doesn't pulse or fade, the lines don't shimmer.

## Network trace

"no response (network)" (the bottom banner on screens without a `ConnPill`; Home and a
session say "offline" in the pill) means a request got no HTTP response at all: it timed out
(`TimeoutError`, 12s; 30s for slow endpoints) or the connection failed (`TypeError`). That
is the path between the device and the VM — usually the device's Tailscale tunnel, which
iOS suspends in the background and which can take minutes to carry traffic again. A dead
bridge is different: Tailscale serve still answers, with a 502.

The patched `fetch` records every such failure, and every 5xx, with its path (no query),
duration, and whether the page was hidden, how long since it was foregrounded, and
`navigator.onLine`. The stream records a gap when it stayed down for 3s+ with the app on
screen (`visibleMs`). Entries can't be sent while the network is down, so they queue in
localStorage (`claude0-net-trace`, newest 50) and flush to `POST /net/trace` on the next
request that gets a non-5xx response (`fetchFailure`, `streamGap`, `shared/net-trace.js`).
The first saved-thread storage failure per page life is a `kind: "storage"` entry naming the
operation (`open`/`save`/`load`/`prune`) and the error name (`traceSavedFailure`, `data.js`).

Reading an outage: `journalctl --user -u claude0-bridge | grep net-trace`. The journal time
is when the network came back; each entry's `at` is when its request started. Then compare
with the VM's Tailscale side: `sudo journalctl -u tailscaled | grep "new contact"` shows a
check-in from an active peer about every 5s, so a gap there covering the failures means
nothing from the device reached the VM. Failures with no such gap point at the bridge.

Since 2026-12-14 the installed iOS app often comes back from even 10s in the background with
every request rejected as `TypeError` in 10–50ms, `navigator.onLine` true, until it is
force-quit; the relaunch connects at once. A page reload does not clear it (PR #51 shipped a
self-reload to test this: on 12-17 14:03 the reloaded page's first requests failed the same
way, until a force-quit 51s later), so the broken state lives in the app's process, which only
the user can kill. The cause is unknown. From 2026-12-20 to 24 one iPhone was stuck like this 11 times, ten
of them over within seconds of a fresh page. The Mac app was too on 12-29 12:39: SSH from that Mac got
through five times in the 30s in which every request here failed. `message` on an entry is the browser's
own reason, recorded since 12-29.

A return that takes 10–25s, with timeouts and not instant failures, is a different thing: the device's
Tailscale waking. Compare tailscaled's `adding connection to derp` (its first packet reaching the VM), or an
SSH session of the same Mac: on 12-27 and 12-29 both came in only as the page connected.

## Client errors

iOS gives the installed app no console, so an uncaught error or unhandled promise rejection
on the phone would otherwise leave no trace. `crash.js` listens for both (window `error` and
`unhandledrejection`, installed by `app.js` before the first render; a Preact re-render runs
from a promise callback, so its throw arrives as a rejection, and the first render's own
try/catch in `app.js` reports what it catches; the browser's "ResizeObserver loop completed" notice, an
`error` event with no error object, is skipped). Each becomes a `ClientError` (`src/types.ts`): `Name: message`,
the stack (2,000 chars), `path:line:col` for an error event, the screen on top, the shell
build and when it was thrown. The same error again within 10s is a repeat, not a report, and
a page life reports at most 20, so a render loop stays one line. Reports queue in
localStorage (`claude0-client-errors`, newest 20) and post to `POST /client/errors` at once,
and again, at most every 10s, after any request settles while some are still queued. A 2xx,
or a 400 (a body the bridge refused, which a resend can't change), clears what was sent; a 403,
a 404 from a bridge not yet restarted onto this route, a 5xx or no answer keeps it for the next try.

The bridge logs one `client-error:` line per entry, each field capped, with the device id:
`journalctl --user -u claude0-bridge | grep client-error`. The journal time is when the
report got through; `at` is when it was thrown. A phone that "did nothing" on a tap is the
first place to look: a thrown handler shows here, a request that never got an answer under
`grep net-trace`.

## Caught errors

A catch in portkey's page modules that carries on calls `traceCatch(err)` (`trace.js`), the
phone's side of the host's tracing (`core/debug.ts`): while `~/.config/claude0/debug.log`
exists, each lands there as a `caught phone <device> <file:line fn ← caller>` line. The call
site and error text come from `src/shared/error-text.js`, the same code the host's lines use,
so both read WebKit's and V8's stacks alike. `bun run lint` fails a page module's catch that
drops its error (`scripts/quiet-catches.ts`).

- **Switch.** The bridge says whether debug.log exists in the `x-claude0-trace` header of
  every JSON answer and in each 15 s stream `ping` (`{ trace }`). Until the first answer the
  phone holds up to 50 entries; tracing off drops them and holds nothing more; on sends them.
- **Apart from crash reports.** Entries live in memory, with their own limit: one per site
  and error name a minute (the next carries how many it held back), and at most 200 sites a
  page life, so a catch that fails every render still gets its line a minute. They
  never touch § Client errors' queue or its cap, so routine misses can't hide a crash.
- **Skipped:** a fetch failure `net.js` already traced (§ Network trace marks every rejection
  it passes on, the app's own cancels included). A body read that times out never reached it,
  so it is traced here.
- **Sending.** `POST /client/caught` through the unwrapped fetch, so a trace post is never
  timed or traced itself. A batch the bridge answered is done whatever the status; one with
  no answer waits for the next `on`. The report page, which loads without `net.js`, sets up
  its own sender.
- **The service worker** is a classic script and can't import `trace.js`: `sw.js` has its own
  `traceCatch` that posts each one straight to `POST /client/caught` (one per site and error
  name a minute), and the bridge writes it only while debug.log exists.
- **Not covered:** `src/shared/` (the bridge imports it too; it rethrows instead).

## Load timing

Every wait the user sits through rides the same queue as a `kind: "wait"` entry
(`waitEntry`, `shared/net-trace.js`; the tracker is `startWait`/`endWait` in `net.js`), and
the bridge logs it as `wait-trace:` so `grep net-trace` stays failures only:

| `what`   | starts                    | ends `ok`                                                   | extra                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------- | ------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `boot`   | navigation start          | first session list applied                                  | `snapshot`: the cached list painted first; `loadedHidden`: iOS loaded the page in the background, so `ms` includes unwatched time — measure those from `sinceForegroundMs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `resume` | back on screen (`resync`) | session list (home), or the full transcript drawn (session) | `away` ms backgrounded, `screen`, `session`, `preloaded` = what it shows came with a notification; mark `stream` = the stream reopened; on a session screen, as `open` below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `open`   | tapping a session         | full transcript drawn (the frame after it applied)          | `cached`; `unread` = the row had ⚡; `prefetched` = the copy painted came from the prefetch (`get: unchanged` then means the prefetch was current); `saved` = nothing in memory, so the copy painted was read back from the saved threads; `preloaded` = that copy came with its notification; `tap` = from a notification (`sinceForegroundMs` is then tap-to-open); mark `paint` = the tail slice landed, `applied` = the full transcript applied (`ms − applied` = drawing); `turns`; `get` = the `?rev` GET's answer (`unchanged` / `delta` / `changed` / `full`; `changed` = nothing the page holds still fits, so the whole thread came back) and `getBytes` (compressed), `deltaTurns` = the turns a `delta` shipped; `push` (`append`/`snapshot`) and `pushTurns` = the first stream push |
| `send`   | tapping send              | the bubble retires into the thread                          | `sort` prompt/command/bash, `queued`; mark `ack` = bridge typed it; on `left`, `miss` (`sendMiss`) says why it never retired: `landed` null when its text never matched a turn, `near` where the closest landed text parts from it, as codepoints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`outcome` is `ok`, `queued` (a send retired into Claude's queue), `left` (another screen
replaced the wait) or `hidden` (backgrounded mid-wait; sends keep running, so a send's
`ms` can include time in the background). Abandoned waits are the point: a stall the user
gave up on shows up as `left`/`hidden` with a large `ms`, not as nothing.

```sh
journalctl --user -u claude0-bridge -o cat --since -3d | sed -n 's/^wait-trace: //p' |
  jq -r '.entry | [.at, .what, .outcome, .ms, (.marks // {} | tostring), .sinceForegroundMs] | @tsv'
```

## App shell and updates

Only the installed bridge's app has the caching worker (`initPush` registers it when the page reads
as installed); a browser tab always loads live code. A dev link does too, however it is opened: a
link tapped inside the home-screen app also reads as installed, so dev bridges serve `sw-dev.js` as `/sw.js`, which removes any worker and
its cached builds. A `--live` one serves `sw.js` with no build id instead: it takes pushes and caches
nothing. A stopped dev link therefore fails to load instead of showing an old copy as "offline". A tab or a dev link still says "Portkey updated", from
the heartbeat alone. In the installed app:

| Step                                                                                                                     | Where                                     |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| Build id: hash of the `STATIC` files but `sw.js`, re-derived on any mtime/size change                                    | `shellBuild` (`server.ts`)                |
| Stamped into `sw.js` (`BUILD`) and `index.html` (`meta[name=claude0-build]`); `x-claude0-build` on every shell file      | `staticResponse` (`server.ts`)            |
| Install all-or-nothing into `claude0-shell-<build>`, then take over and prune other builds                               | `install`/`activate` (`sw.js`)            |
| Every launch and shell file from that cache; the network only for a file it lacks                                        | `fetch` (`sw.js`)                         |
| Every module asked for at an address of its build (`/app.js?b=<build>`), the modules' own imports through the import map | `stampPage` (`server.ts`)                 |
| Page build vs worker build → "Portkey updated" with a Reload button, on every return to the app                          | `watchShellUpdates` (`update.js`)         |
| The same while it stays on screen: the 15s heartbeat names the build the bridge serves                                   | `noteServedBuild` (`update.js`)           |
| The tap first installs the bridge's current build (≤5s), since edits can land after the banner appeared, then reloads    | `applyUpdate` (`update.js`)               |
| A build that never mounts (broken JS) checks for a newer worker and reloads into it                                      | inline script after `#app` (`index.html`) |

The build is in each module's address because WebKit, after the banner's reload, runs a module it still
holds in memory without asking the worker: the page was new, its code old, and the banner gone. No cache
header changes that (`no-store` tried). Chrome doesn't do it, so `src/e2e/app-shell.test.ts` can't catch it:
to check, drive two updates in a Playwright WebKit and compare what each module says.

Is a change what the owner is looking at: `c0 version` prints the commit the bridge loaded and
which of the files it loaded have changed since (`changedSinceStart`, `server.ts`), the build it serves, and the build each device had when it last
connected (`src/version.ts`). A page reports its build each time its stream opens, and the bridge
logs it as `page-open:` (`core/page-builds.ts`). A page keeps its build until it reloads, so a
device marked OLD shows the old screen until then. Current means the device had it at that time,
not that it is on screen now. A banner that never comes after a
deploy means the install keeps failing, usually a shell file changing while it downloads;
the next return to the app retries.

## iOS status bar (installed PWA, iOS 27)

The fix is the `.status-bar-background` strip (`index.html`; its comment explains the
sampling rule) with `apple-mobile-web-app-status-bar-style=default`.
`--app-top-clearance` is just the safe-area inset. On the iPhone PWA (`.iphone-pwa`, set
before first paint) each page clears it itself.

On the iPad the page starts below the status bar instead: iPadOS keeps the top 32px (the
page gets 992 of 1024) and the safe-area inset is 0. No installed web app gets that strip back: Safari ignores the
manifest's `fullscreen`. So the header there is 42px with its words near its top (`--head`, `--lift` in
`wide.css`), and the strip above serves as its air.

Verifying: changing the status-bar meta needs the app removed and re-added from Safari;
CSS changes need only a reachable reload. Browser layout checks can't reproduce the
effect — check on-device after a cold relaunch.

What was tried and doesn't work (2026-09-19 → 29; ten strategies compared on-device,
branch `prototype/ios-top-blur`): under `black-translucent` nothing removed the blur (about
90px) — opaque strips up to the safe-area height, scroll kicks at launch, a `theme-color`
nudge. An opaque 11px strip removes it but hides the top 11px of content; a fixed panel
slid across at launch works but the slide is visible; scrolling the document or inner list
at launch changes nothing. A fixed clearance allowance below the blur (24px, then 12px,
then 16px) was tuned on-device and then removed once the strip worked.

## Pages

`Pages` (`pages.js`) is given what is open now, bottom to top, and works out the motion from what
changed. There are three: the app's on a phone (list, session, files, diff, background work, agent), the
conversation's on a wide screen, and the list's own (inbox, search, new session).

- The page below stays mounted, hidden and `inert`, so going back finds its scroll and its state.
  Look things up with that in mind: the first `.frow` in the document can be one nobody sees.
- State changes at once and the motion follows. A page that closed is out of the app already; its old
  DOM node is put back, inert, to slide away (the same for menus and toasts, `leave`). Nothing waits
  for an animation, and a tap during one acts on what is open.
- A finger moves the same two pages. On release `back()` runs, and the page leaves from where it was
  let go, at about the finger's speed.
- Give a page a new `key` when it should slide in over its predecessor (the next session, `goneOn`).
- On the iPhone a finger to the left, anywhere on a session, pulls the next one in over it (`onward`,
  `next-page.js`), and the header's `›` does the same with a tap. "Next" is `upNext`: what is new, else
  the next down Needs you. What the finger pulls is a picture of that session drawn from its prefetched
  thread ([sync](sync.md)); on release the real page takes its place.

## What Claude stopped to ask

The card stands at the end of the conversation, in place of the message box, and never pulls down someone reading
further up. While it is off the screen a line where the box was says what it asks (`askBelow`, `detail.js`); a tap
goes to it, and so does the first `y`, `n` or number, which answers only a card that can be seen (`pressCard`).

## Toasts

Every short message is the one `toast` signal, drawn by `Toast` (`app.js`) 10px above the message box, or where
that is over an empty one on a screen that has none; a new one replaces the last. `feedback.js` has a function for each kind. One about the
open session (`here`) goes when another opens.

Archiving, snoozing and blocking each offer **Undo** (`undoDispose`), unless Claude or a script was stopped for it. On a
wide screen, doing it to the open session opens the last one viewed that is still in Needs you or Running, else the
row under it, else the one above (`afterLeaving`); Undo opens it again. The row itself moves at once, both ways, and goes
back with the reason when it is refused (`moveRow`).

## A real keyboard

`keys.js` takes every key on a wide screen (Mac, or an iPad with a keyboard) before the page does, and a
letter does what the place it lands in says: the list, the messages or the message box. In a window under 900px only two
work (`closesOrFills`): Escape closes a menu, an image or a page over the conversation, and Tab takes the offered answer.

- **Escape** closes what is open; from the list it then goes back to the conversation, where ⌘B had left it; there, with
  nothing open, it stops Claude, held until the Stop button fills (a tap says so); with Claude stopped it leaves the box. It
  never goes to the list: ⌘B does.
- **The white mark** in the messages (`data-cur`) comes only from the keys that move through them. Opening a
  session, the menu, Escape and ⌘ combinations put the keys there unmarked. It stands on one part of a
  reply at a time (`partsOf`: a paragraph, list, table, code block, quote or figure, a heading with what is
  under it). h and l pick the code, links and images inside it (`data-aim`). Enter does what a click would,
  ⌘C or y copies it.
  With no mark on screen, the first of these keys puts it on what is there (`onScreen`): what was last clicked,
  else the first block in full view, or the last when going up. It never scrolls back to an old one.
- **Going far in the messages**: K and J go from one of the user's messages to the next, and on while held. ⌃U and ⌃D scroll half a screen,
  g and G go to either end. l on a message or its folded report opens the report and h, from anywhere in it, folds it. ⌃O goes back to what was being read before
  K, J, g, G or Find (`before`), and again to return.
- **⌘V** outside a field puts the cursor in the message box before the browser pastes, so text, files and images land there.
- **From the message box** ⌃⇧K and ⌃⇧J do what K and J do, and ⌃O comes back: while Claude works, Escape is Stop, so the box
  can't be left by it. ⌃ with h, j, k and l moves the mark while the cursor stays in the box (`boxKey`).
  Typing takes the mark away; Enter acts on it only while the box is empty.
- **In search** ⌃L opens the repos and ⌃H closes them; ⌃H, macOS's backspace, never edits the words.
- **In the list** a row takes its own menu's letters (`runLetter`, as ⌘ does: what a letter does and when is only in
  `actionsOf`): e archive, s snooze, b block, f fork, y copy ID,
  u restore.
- **⌘ with a letter does what that letter does in the session's menu**, from anywhere: E, S, U and Y to the highlighted row or
  else the open session, G (changed files), W (background work) and M (model and effort) to the open one. Three have another use: ⌘F is
  Find (§ Find), in an open menu too, where the letter F is Fork; ⌘B is the
  list and back, and ⌘D dictation, which is used some forty times as often as Fork; Fork has its letter only.
- **⌘[ and ⌘]** go back and forward through the sessions opened (`past`, `ahead`). One archived since it was opened is
  skipped, as finished with; one that was archived already when it was opened, from the list or a search, is not.
- **⇧⌘G is its pull request**: it opens the only one, or the list of them (`showPrs`, as a press on the header does).
- **In an open menu ⌘ with one of its letters is that letter** (`menuTakes`).
- **Which of macOS's and the browser's keys are ours to take.** The owner's Mac app is a Safari web app, where ⌘M reaches the
  page before the system's menu (seen on the owner's Mac, 2026-12-30). An installed Chrome app reserves none either
  (`BrowserCommandController::IsReservedCommandOrKey`); a normal Chrome tab keeps ⌘N, ⌘T and ⌘W. `browsersOwn` swallows
  those an app has no use for, wherever we do nothing with them, ⌘W too: only ⌘Q closes the app. Left alone, since they do
  what one expects: ⌘Q, ⌘H, ⌘comma, ⌘R, zoom and text editing.

## Nothing moves by itself

What is on screen moves only when the user moved it, or because something happened: a message came, a row
changed section. Nothing moves because an answer was slow. What keeps it so:

- **A row comes with its words.** What a session asks is in its row (`SessionRow.ask`), so the list saved for the
  next cold open has it too. The pull requests are asked for separately, since GitHub is slow: the last answers
  are saved (`claude0-prs`, `pr.js`).
- **The iPhone header's second line comes whole.** The pull request, or the branch's size, stands left of what
  is running, which would be pushed along. So `PrLink` holds that until both are known, 2s at most.
- **A figure has its height before its image.** The transcript carries the image sizes of each report it links to
  (`reports`); `/reports/:id?images` is asked only when one is missing there.
- **A turn ends in one step.** The reply can come before the status or after it. Claude's closing words
  (`closing`, from `stop_reason`) take the live row away though the status still says running; the other way
  round the row waits for the words, 1s at most (`useHeldLive`), and so it does for a stopped message to go
  back to the box.
- **The list opens where it stays.** It scrolls to the open session's row before the first paint.

## iOS keyboard

iOS shortens only the visual viewport, in one `resize` as the keyboard starts to rise. The page keeps its
height (`dvh` stays 992 on the iPad), and iOS pans all of it up to keep the focused field in view: 498px
there and 396 on the iPhone. That took the header and the top of the list off the
screen, and moved the list along with the keyboard. `keyboard.js` avoids both:

- **No pan.** WebKit skips it for a field focused with `focus({ preventScroll: true })`
  (`_zoomToRevealFocusedElement`, WKContentViewInteraction.mm). A tap into a low field is therefore taken
  over on `touchend` and focused that way, which costs the tapped caret position: the cursor goes to the
  end. Focus a field from code with `preventScroll` too. A long press stays iOS's, for its paste menu; the
  pan it causes is undone by the `scroll` listener in `index.html`.
- **The message box rides.** The thread and its box slide up over about the keyboard's own time while the
  app is still full height, then the app is laid out in what is left (`html.kbfit`, `--visible`). Laid out
  first, everything the keyboard hasn't covered yet would go black. Going down it is the other way round.
- **No pan by hand either.** With the keyboard up a finger on anything that doesn't scroll (beside the
  message box, the header) pans the page, and the listener that puts it back runs a frame late, so the box
  shook until the fling ended. `touch-action: none` on those (`html.kb` in `wide.css`) stops the pan before
  it starts.
- What is `position: fixed` to the bottom subtracts `--visible` under `html.kbfit` (`.toast`, `wide.css`), or it is behind the keyboard.
- A session opened unread starts at its first unread reply, and stays there while its figures and cards arrive. Not
  once the reader types or the keyboard is up (`writing`, `detail.js`): a reply that fitted the screen no longer
  does, and the thread would leave its end for that reply's start.
- **A visible height of 0 or less means nothing is covered.** After a trip out of the app iOS can report -32 on
  the iPad and -59 or 0 on the iPhone whenever the keyboard is down, for hours, and pan the page up by as
  much as 960px for it. Taken as a
  keyboard, it laid the app out in 42px and left the rest black, until a tap took the focus out of the box.
  A real keyboard left 101px or more every time in ten days of the owner's use (20–29 December 2026).
- `html.kb` is the keyboard being up, from the first moment; `html.kbfit` is the app laid out for it.

## iOS bottom safe area (installed PWA)

Back from the app switcher, iOS can report `env(safe-area-inset-bottom)` as 0 while the home
indicator is still there (seen 2026-11-21 on an iPhone: 34 at launch, 0 after a switcher
round-trip, and still 0 on the readings after it). Everything that clears the home indicator would then
drop onto the screen's bottom edge, the composer included. Layout CSS therefore uses
`--safe-bottom`, never the raw `env()`: `keepSafeBottom` (inline script in `index.html`)
pins it to the largest inset seen per orientation, persisted in localStorage, so a lower
reading never shrinks it. Browser tabs keep the raw `env()` value.

Back in portrait from landscape, iOS can leave the page itself scrolled by the status bar's
height (seen 2026-11-29 on an iPhone: `scroll=0,59`, `#app` at -59..734 in a 793px viewport,
twice in a row), which lifts the whole app and opens a gap under the dock until something
resets it. The app is full-height, so the page itself never
scrolls: the inline script in `index.html` puts it back to 0 on any page scroll, with the
keyboard up too.

## Which checkout the bridge runs

The installed bridge runs the base checkout. Use [the design loop](portkey-design-loop.md#the-loop)
to run a worktree's bridge and frontend alongside it. `GET /checkout` reports the
loaded root, HEAD at process start and the loaded files changed since. Static assets come from disk on each request.

On the Linux host `c0 dev up` starts one transient user service per checkout and mode.
`src/dev/cli.ts` resolves the caller's git root even when the installed CLI lives
elsewhere. The checkout must contain the dev entry point. The service owns its
runtime directory, bridge and foreground Tailscale Serve process. `src/dev/serve.ts`
reports ready after verifying the HTTPS mapping. Stopping the service removes the
mapping and metadata. It expires 12 hours after start or restart (`--live` 14 days) and checks for a
removed checkout every 30 seconds. The owner and same-origin checks still apply.

- **Live** (`--live`) uses the real inbox, sessions and tmux. Only the installed bridge
  does background naming, dictation vocabulary and report cleanup; a live one also takes
  push subscriptions and records which device is in use.
  Live dev bridges check the existing inbox schema without migrating it. Sends from a
  browser tab target that tab's device ID, so don't expect installed-app pushes
  for those turns. Use the installed app to check notification and update behavior.
- **Fixture mode** (`--fixtures`, the default) uses a temporary home. Unimplemented fixture routes return 404.
  Stream subscriptions and diagnostics still work. Live and fixture ports come
  from separate ranges so an old fixture tab cannot reconnect to a live dev bridge.
- **Sandbox** (`--sandbox`) runs a real Claude in a second unit, `<unit>-claude`
  (`src/dev/sandbox.ts`), and points the bridge's `HOME` at the `home/` folder in that unit's directory. It
  owns that home like the installed bridge owns the real one: phone markers, `panes/`
  and the inbox are its own. It never pushes, names sessions or mines vocabulary, and
  refuses to start unless `HOME` and `CLAUDE0_HOME` agree. The bridge unit binds to the
  Claude unit, so stopping Claude stops it, while `c0 dev restart` restarts only the
  bridge. See [the sandbox](portkey-design-loop.md#sandbox).
- **Stand-in** (`--stand-in`) is a sandbox whose `claude` is `src/e2e/fake-claude.ts`
  (`installStandIn`), first on the unit's PATH so restored and new sessions run it too.

The installed daemon, monitor and hooks keep running their installed versions; only
a sandbox runs this checkout's hooks and daemon discovery, on its own home.
A dev bridge tests the bridge side of those interactions. Use only trusted worktrees.
