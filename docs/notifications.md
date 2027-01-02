# Notifications

How a session's need for attention reaches the user and where each part lives: the tier
stack, where an alert goes, push suppression and retry, Web Push delivery, the service
worker, and tap attribution. The behavior below is the spec; the named docblocks carry
the implementation detail. Decisions:
[ADR 14](adr/0014-presence-is-client-activity.md) /
[ADR 19](adr/0019-presence-is-client-activity-everywhere.md) (presence),
[ADR 24](adr/0024-web-push-replaces-ntfy.md) (Web Push),
[ADR 40](adr/0040-alerts-go-to-the-device-used-last.md) (which device),
[ADR 10](adr/0010-notification-taps-attributed-server-side.md) (taps). Code:
`core/notifications.ts`, `core/last-device.ts`, `core/web-push.ts`, `core/presence.ts`,
`src/monitor.ts`, `bridge/public/sw.js`, `shared/tap-target.js`.

## Attention and tiers

tmux fires the status job per client and on every redraw (~1/s); `core/monitor-gate.ts`
reprints the last tick's output for runs within 2.5s of it, unless the focused window
changed, a Claude status file flipped, or a present user is looking at a ⚡ window — so
transitions and the auto-clear are still caught on the next run.

Each monitor tick, transitions (`classifyTransition`: running→waiting and ready→waiting
are _blocked_, running→ready is _turnComplete_) seed the attention set. Presence decides
the viewed pane — the active pane, or with the cursor in a window's sidebar the window's
last-active pane: when the terminal is focused (a client keystroke within the presence
window), a transition on the viewed pane adds no attention, and attention on it clears
once it has been viewed for 2s (`READ_DWELL_MS`, `core/viewing.ts`, the same grace portkey
gives an open thread). Both ends of the dwell are runs started on cue, and each is timed
by its process start (`performance.timeOrigin`), not by when its tmux reads return: a
window or session switch runs the monitor itself (`session-window-changed`/`client-session-changed`
→ `run-shell -b`, `config/tmux.conf`; tmux's own `#()` rerun often waited for the next
status-interval run — measured, the dwell started 0.3–3s after 9 of 14 switches — and a
forcing `refresh-client -S` would SIGTERM the in-flight job), whose start is kept in
`viewing.json`, and a tick inside the dwell schedules a
`refresh-client -S` for its end, so the clear lands at 2s rather than on the next
status-interval tick. The sidebar row's ⚡ follows within ~150ms: the
sidebar wakes its render tick on a `state.json` write (the 150ms poll in `runSidebarRenderer`),
not only on its 1s tick. Window-name and
prefix rules are CLAUDE.md's gotchas; ⏳ feeds no tier
([ADR 26](adr/0026-background-work-is-visibility-only.md)), though a turn that ends on
its own wait can hold its alert (§ Held turn ends).

Portkey's list and the sidebar know a status before the tick does, so until then they take the
⚡ from `attentionNow` (`core/attention.ts`), which decides it by the tick's own rules: a row is
unread as it reaches Needs You and read as it runs again. A read that comes before the tick
waits for it (`markSessionRead`), or the tick would alert about what was just read.

| Tier | Surface                    | Driven by                                                                                                                  |
| ---- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1    | status-right `⚡ 3 🔄 2`   | counts of the current state (`computeAggregate`, `core/state.ts`; `formatStatus`, `monitor.ts`)                            |
| 2    | window ⚡ prefix           | re-derived every tick from the attention set (`desiredPrefix`)                                                             |
| 3    | native banner, darwin only | the transition edge (`dispatchNotifications`); sound only when that pane's client is present                               |
| 4    | per-device Web Push        | the attention set every tick, to the device used last, once nobody is at it or at the terminal (`dispatchAttentionPushes`) |

Hook-held approvals push on their own path (`dispatchHeldApprovalPushes`), deduped by a
`pending/<sessionId>.pushed` sidecar per hold. The session itself reads as `waiting` while a hook holds a
question or an approval (`nativeStatus`, `core/session-state.ts`), so it gets the ⚡ and the banner like any
blocked session; `dispatchAttentionPushes` leaves the approval's push to that path.

## Held turn ends

A _turnComplete_ transition seeds no attention, push or banner when `holdsAlert` says so
(`core/turn-hold.ts`, rule and data in
[ADR 26](adr/0026-background-work-is-visibility-only.md)); the pane's `state.json` entry
carries a `held` record instead, and each monitor tick advances it with `stepHold`. What
no single file shows:

- The wait must be the session's own: `liveScriptTasks` (`core/script-wait.ts`) gives the
  live tasks with launch times, and `hasOwnWait` keeps those launched since the live Claude
  process started (`liveProcessStartedAt`). It is the same detection as ⏳, run before
  attention is seeded instead of after.
- Who started the turn is the `turnOrigin` stamp on its first record (`human`,
  `task_notification`, `peer` for an agent's hand-back, `sdk`, `scheduled` for a loop or
  cron wake; only the second and third count as harness-started); a compaction's
  continuation record carries the stamp of the turn it continues, and a prompt typed
  mid-turn (a `queued_command` attachment) makes the turn yours (`readTurnEnd`).
- The `Running:`, `Needs you` and `Done:` lines `holdsAlert` reads are claude0's own convention,
  taught to every session in a pane by `src/session-context.md` (the SessionStart context),
  so the hold works the same for every user. `turn-hold.test.ts` feeds that file's
  templates to the parser, so the instruction and the parser change together.
- The final text can land in the transcript a tick or two after the status reads `ready`
  (2 of 57 sampled turns, by up to 2.2s), so every tick re-reads the turn and releases the
  hold once it no longer qualifies (`stillHolds` into `stepHold`). An unreadable re-read
  keeps it: the next turn's start record lands before the status leaves `ready`.
- Release synthesizes a running→ready edge so the darwin banner fires like a real turn
  end, and dates the attention from the held turn's end, so `claude0 next` ranks it oldest.
- Reading the session drops the hold: the viewed pane at the desk (no dwell, like the
  transition exemption above), the phone's read-on-open (the payload's `held`,
  `markRead` in `data.js`, `markSessionRead` in `server.ts`), and `claude0 reset`.
- A parked job's turn lives in the job's transcript, so a pane with one never holds.
- `state.json` changes only through `updateState`, and the monitor's save merges
  (`mergeTick`): a lost held record would be gone for good (an already-`ready` pane raises
  no new edge). See [shared-files](shared-files.md).

`claude0 next` (prefix a) jumps to the attention session whose reply is quickest — tool
approval, then AskUserQuestion, then plan approval, then a finished turn — oldest first
within each. It ranks from each pane's live capture (`nextTier`, `cli.ts`), not the stored
blocked/turnComplete classification, which can't separate the three blocked kinds. A pane still
blocked on a prompt stays a candidate after its ⚡ clears — looking at it doesn't answer it
(`nextCandidates`); the pane you're on is skipped.

## Where an alert goes

Every alert goes to one device at first, the one used last ([ADR 40](adr/0040-alerts-go-to-the-device-used-last.md)).

| Concern                                                                                                                                                                                                                                                                                                  | Where                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| A page reports use at most every 10s, and on every stream open, since a bridge that restarted has forgotten it. It sends how long ago, never a clock time: a device's clock can be off. One with notifications blocked sends nothing, so it never takes the alerts                                       | `tellUse` (`in-use.js`), `POST /device/use`                   |
| An alert that went to another device 5 minutes ago or more, with nothing used since, the terminal included, and its session still waiting, goes to the phone too, once. What each device was sent is read back from `pushed/<deviceId>.json`, kept for half an hour; the page says whether it is a phone | `passOnAlerts` (`core/notifications.ts`), `phoneElsewhere`    |
| `last-device.json` keeps the newest use of a device that has a push subscription; an older report never replaces it                                                                                                                                                                                      | `core/last-device.ts`                                         |
| A reply or question is marked read on a desk only after something is done there since it came: since its ⚡ (`unreadAt`), as an open question isn't in the transcript; asked again on the next use                                                                                                       | `seenSince`, `whenUsed` (`in-use.js`), `markRead` (`data.js`) |
| A due snooze alerts even a device in use, since its owner set it as an alarm. On a Mac host only when it was set from a device: the banner has the rest. One that fails, or isn't sent, leaves the session to the monitor like any that needs its owner                                                  | `wakePass` (`core/inbox-wake.ts`)                             |
| `deviceId`: minted in localStorage, sent as `x-claude0-device` and `?device=` on the stream                                                                                                                                                                                                              | `net.js` (`DEVICE_ID`)                                        |

## Suppression and retry

| Concern                                                                                                                                                                     | Where                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Someone is at a device while `consumers/<deviceId>` is ≤40s old: the 15s heartbeat touches it for 2 minutes after a use (`IN_USE_MS`), then unlinks it, as the goodbye does | `deviceConnected` (`core/notifications.ts`) |
| Goodbye: close the stream first, then beacon                                                                                                                                | `sendGoodbye` (`stream.js`)                 |
| One push per attention episode (`phonePushed`), retried until sent                                                                                                          | `dispatchAttentionPushes` docblock          |
| The aggregate `bridge-consumer` marker, read by both PreToolUse holds (approval + question)                                                                                 | `CONSUMER_FRESH_S` (`cli.ts`)               |

Measured about the goodbye beacon: `visibilitychange` and `pagehide` both fire on an
app-switch, and a reload fires both (two goodbyes; the route is idempotent).
`tailscale serve` speaks HTTP/2, so closing the stream first costs no handshake. The
beacon is still intermittently lost, cause unidentified — delivery never depends on it.

## Delivery and the service worker

| Concern                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Where                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Send, 3s abort, prune on 401/403/404/410                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `sendWebPush` (`core/web-push.ts`)                               |
| The words, to triage without opening the app. Before the session's title, whose move it is: ❓ an answer, ✋ an OK, ✅ nothing. Under it one sentence: the question, the few words the list shows (`askOf`), or what the reply says was done; a permission prompt says what Claude wrote its command does, never the command, and any other tool only its kind (`stopLine`). Read from the session on screen, so a parked job's own, and up to 2.4s late, since a reply can land after the status (`turnEndLine`) | `pushPayloadFor` (`core/notifications.ts`), `core/reply-line.ts` |
| VAPID `sub`: `notifications.pushContact` else git email, `mailto:` added to a bare address; omitted with neither                                                                                                                                                                                                                                                                                                                                                                                                  | `resolveVapidContact` (`core/web-push.ts`)                       |
| Crypto pinned by the RFC 8291 §5 test vector                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `core/web-push.test.ts`                                          |
| Subscription self-heal against `GET /push/subscribed`; `registration.update()` each launch                                                                                                                                                                                                                                                                                                                                                                                                                        | `initPush` (`push.js`)                                           |
| A device's first subscription is answered with a push, "Notifications are on", so its owner sees that it works; `push-hello:` in the log says whether the push service took it, `page-open:` each page's permission                                                                                                                                                                                                                                                                                               | `POST /push/subscribe` (`server.ts`)                             |
| Always show; unique `sessionId\|ts` tag (WebKit ignores `renotify`), then close older ones and those of sessions not in the push's `open`, unless sent in the 10s before it (`OPEN_LAG_MS`): `open` can be that far behind; then badge                                                                                                                                                                                                                                                                            | `push` handler (`sw.js`)                                         |
| Cold-launch tap: stash, `postMessage open-session`, else `openWindow`                                                                                                                                                                                                                                                                                                                                                                                                                                             | `notificationclick` handler (`sw.js`)                            |

## Preload

The worker downloads the notification's thread as it shows it (`preload`, `sw.js`), so a tap finds the reply
there, with no signal too. The two run side by side: a slow or failed download costs the notification
nothing. iOS decides how long the worker may run; cut short, the open downloads the thread as before.

- **Saved** as a saved thread ([sync](sync.md)), for a page iOS has evicted since. The bridge names its build
  on that reply, because a page reads only what its own build saved.
- **Handed over** by `postMessage` (`takePreloaded`, `data.js`) to a page still in memory: waking, it can read
  an old snapshot of the cache (§ Taps). A copy it holds from after the worker asked stays.
- `push-shown:` is what the device itself has on its lock screen: from the worker right after a push, and from the
  page as it opens (`POST /push/shown`).
- In the log, `push-sent:` is a push its service took, seen within 15s in the monitor's ledger (`logSentPushes`,
  `server.ts`), `push-preload:` the worker asking, and `preloaded` on an `open` or `resume` wait that what it
  showed first came with one.

The bridge can't reach a phone any other way while portkey is closed: its stream lives only as long as the
page, and iOS wakes the worker for a push alone, which has to show a notification.

## Taps

The iOS facts that shape this (cold-only `notificationclick`, stale CacheStorage on a warm
resume, the shade as the one surviving signal) are in `shared/tap-target.js` and above
`takePushedRecord` (`push.js`). Order in `followNotificationTap`, load-bearing:

1. Take the cold-launch stash (exact when present).
2. Take the bridge's ledger (`GET /push/recent`, delete-on-read; written by
   `recordSentPush` in `core/web-push.ts`, which drops a session the new push's `open` leaves out
   as late as the worker closes its alert, `OPEN_LAG_MS` in both).
3. Attribute against the shade with `tapTarget`.
4. Only then `dismissNotifications()` — clearing first destroys the evidence.
