# Sync (bridge ⇄ portkey)

How portkey stays current and where each part lives: the SSE protocol, per-device
transcript subscriptions, opening a session, and the fallbacks. The behavior below is the
spec; the named docblocks carry the implementation detail. Decision:
[ADR 18](adr/0018-versioned-state-push.md). Code: `bridge/stream.ts` (protocol,
subscriptions), `bridge/server.ts` (payload composition, watchers, consumer markers),
`shared/sync.js`, `bridge/public/data.js`, `bridge/public/stream.js`.

## Push paths

- **Sessions.** Every `/sessions` recompute ends in `startSessionsRefresh` →
  `stream.pushSessions`, which dedupes against the last pushed JSON. State changes trigger
  recomputes via `kickSessionsPush` — with no stream client connected, at most one trailing
  recompute per 15s instead, since hook events fire on every tool call. The on-connect
  snapshot (the cached payload) goes, undeduped, to the new connection only, with a fresh
  recompute behind it.
- **Transcript.** No transcript is pushed on connect: the client re-declares its
  subscription on every stream open, carrying the rev it holds. A rev the bridge handed out
  recently (`revKeys`: the last 2 revs of the last 16 sessions, from GETs and pushes) gets
  an append of what changed since it; an unknown rev (e.g. after a bridge restart) gets
  a snapshot. Every later push appends from the first changed turn, so a tool result
  landing on an earlier turn or a rewind re-ships only the changed tail — the stream is
  never compressed. An append names the rev it was built on (`baseRev`): the device keeps
  its turns before `fromIndex`, so one holding another rev (a push it never received, or
  dropped after switching away) refetches and re-subscribes instead (`applyTranscriptEvent`,
  `applyTranscriptPush`). Mid-turn appends come from the JSONL watcher via
  `scheduleTranscriptPush`.

| Concern                                                                                                                                                                                                                     | Where                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Event vocabulary, `seq`/`computedAt` envelope, snapshot vs append                                                                                                                                                           | `bridge/stream.ts` header, `deltaTurns`                                                                                |
| Held rev → append instead of a snapshot (push) or the full payload (GET; `delta=1` opts in, since a shell cached from before it would read an append as an empty thread)                                                    | `Sub` type, `rememberRev`, `pushTranscript`, `transcriptGetBody` (`bridge/stream.ts`), `withAppend` (`shared/sync.js`) |
| Live appends (watch the JSONL's parent dir; earliest deadline wins: watcher 100ms, hook events 0 on top of their 150ms upstream debounce; one compose in flight per session)                                                | `watchSubscription`, `scheduleTranscriptPush`, `pushTranscriptNow` (`bridge/server.ts`)                                |
| `push-trace:` log line for any transcript frame ≥ 200KB (kind, fromIndex, bytes, turns — never content)                                                                                                                     | `pushTranscriptNow` (`bridge/server.ts`)                                                                               |
| A turn ending: Claude's own status turns idle only after its Stop hooks have run, and after an interrupt no hook fires, so a change in `~/.claude/sessions/` pushes too                                                     | `watchStatuses` (`bridge/server.ts`)                                                                                   |
| ⚡ changes (watch the config dir for `state.json`, 3s poll fallback)                                                                                                                                                        | the unread sync block in `bridge/server.ts`                                                                            |
| Subscription pruned after 60s disconnected; client re-declares on every open                                                                                                                                                | `staleSubscriptions` (`bridge/stream.ts`)                                                                              |
| The bridge compresses large JSON replies asynchronously with Brotli when the client accepts it at least as readily as gzip. Smaller replies and gzip-only clients keep gzip above its minimum size. SSE stays uncompressed. | `compressJson` (`bridge/server.ts`)                                                                                    |

## Client

| Concern                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Where                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Optimistic status overlays retire on confirmation or expiry, never contradiction                                                                                                                                                                                                                                                                                                                                                                                                                       | `overlayResolved` (`shared/sync.js`)                                                                                                                                            |
| An optimistic send bubble retires only on a user turn stamped after the newest turn held at tap — never on an older identical message                                                                                                                                                                                                                                                                                                                                                                  | `newestTurnAt`, `landedSends` (`shared/sync.js`)                                                                                                                                |
| Tail-first paint (`?tail=40`, `partial`, no `rev`)                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `applyTail` (`bridge/server.ts`), `fetchTailPaint` (`data.js`)                                                                                                                  |
| Unread prefetch: on Home, each ⚡ session's full transcript downloads into the open-paint cache (an append over a held copy, as on open), the first 5 in Home's order, one at a time after a fresh list and 400ms of quiet; an idle one again per new turn, a running one once and again after it stops; an open aborts it                                                                                                                                                                             | `schedulePrefetch` (`data.js`)                                                                                                                                                  |
| Saved threads: every cached transcript is also written to the Cache API (`claude0-transcripts`, full threads on the phone's disk) on hide and 30s after it changes, read back when an open or a prefetch finds no copy in memory (iOS evicts the page ~12×/day), deleted a day after it was last saved, newest 20 kept                                                                                                                                                                                 | `restoreSaved`, `flushSaved`, `pruneSaved` (`data.js`)                                                                                                                          |
| A held copy (in memory or saved) paints its decision cards as last known; answering one names what it answers (approval `toolUseId`; question `toolUseId`, for an answer and for "Chat about this"; dialog text + option label), the bridge refuses one that names nothing (`bad-args`) and a stale one (`stale-approval` / `stale-question` / `stale-dialog`) — each answers whatever prompt is up now. `rev` carries the bridge's start, so a restart (new parser code) re-downloads every held copy | `decideSessionApproval`, `answerSessionQuestion`, `clarifySessionQuestion` (`core/answers.ts`), `staleDialog` (`core/dialogs.ts`), `combinedRev` (`core/session-transcript.ts`) |
| Stream liveness (`streamLive`: OPEN + heard within 20s) and the zombie-socket watchdog                                                                                                                                                                                                                                                                                                                                                                                                                 | `stream.js`, comments above `streamLive` and the watchdog interval                                                                                                              |

Order when opening a session: with no copy in memory, the saved copy is read first (≤1s,
`loadSaved`) and painted; with none saved, the tail GET races ahead; the full GET waits for
that read, offering the held or saved copy's rev, and brings the thread current (`?rev=` short-circuits to `unchanged`; with `delta=1`, a changed thread whose held rev is still in `revKeys` ships as an append of the changed tail, rebuilt by `applyTranscriptEvent`, else in full); then the client
subscribes declaring the rev it now holds. Opens and every stream (re)open go through
one serialized subscription chain, and a step superseded by a later open or back is
skipped.

What the user sees:

- **"syncing"**: a pushed sessions payload whose `computedAt` was already old (the
  bridge's cache, sent on connect) leaves Home's list unconfirmed, and the bridge follows
  an old snapshot with its recompute to that client even when unchanged (the broadcast
  dedupes it away); the
  thread is unconfirmed from open (or foreground) until a payload for that session
  applies, and the title pill says so after 1.5s ([portkey § Wait states](portkey.md#wait-states)).
  A tail slice counts as current.
- **While partial**: a "loading earlier messages" row, no rewind (its floor is an
  absolute turn index), and on the partial→full swap the scroll position keeps its place
  when the user has scrolled off the bottom.
- **Rewind** truncates optimistically (`rewindFloor`) until an applied payload's `rev`
  differs from the one it was set against; it is cleared on opening another session.
- **Sends**: while the stream is live, a send skips its post-POST transcript GET, and the
  2.5s send/queue poll runs only if no transcript push arrived for 10s.

## Transcript payload

What a turn keeps is `slimTurns` / `slimToolUse` (`core/slim-turns.ts`). Fields read
across server and client:

| Field             | Meaning                                                                                                                                    | Where                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| `turn.at`         | JSONL record timestamp, verbatim: time-gap labels (first stamped turn, then any pause > 5 min) and the live chip's elapsed timer           | `report.js` thread render          |
| `tool_use.result` | `{ ok, head, lines }` summary of the matching `tool_result`; absent on the live chip                                                       | `slimTurns` docblock               |
| `tool_use.input`  | `TOOL_ARG_FIELDS`, capped at `TOOL_ARG_CAP` except `UNCAPPED_FIELDS` (`file_path`, `notebook_path`), which the chip shows as display paths | `core/slim-turns.ts`               |
| `tool_use.qa`     | answered `AskUserQuestion` as `[{ q, a }]`; rendered as an exchange, kept in view out of the Worked row's steps                            | `parseQuestionAnswers`             |
| `cwd`             | newest record's cwd; chips show paths relative to it, else `/Users/<name>/` → `~/`                                                         | `relPath` (`shared/tool-label.js`) |
