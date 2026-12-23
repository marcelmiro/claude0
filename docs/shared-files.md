# Files several processes share

The monitor (a fresh process per tick), the daemon, the bridge and the CLI meet in
`~/.config/claude0/`. Code: `core/shared-file.ts`, the atomic writers in `core/config.ts`.

## Which way to write

| The file                                                                        | Write it with                                                                          |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| one writer at a time, or one file per key (`panes/`, `verdicts/`, `consumers/`) | `writeAtomic`, `writeAtomicAsync`; `createAtomicAsync` never replaces an existing file |
| several processes change it                                                     | `updateFile`, through the file's own wrapper                                           |

`updateFile` files: `state.json` (`updateState`), `names.json` (`updateNameCache`),
`push-subscriptions.json`, `push-vapid.json`, `pushed/<device>.json`,
`dictation-learned.json`. `loadState` and `loadNameCache` return copies to read; nothing
exported saves one back.

`script-wait.json` stays last-write-wins on purpose: it is a memo of transcripts, so a lost
entry costs one re-read.

## What `updateFile` guarantees

- **No lost change.** Read, change and rename happen under the file's lock. The callback is
  synchronous, so an update holds the lock for about a millisecond and never across a tmux or
  network call. Slow work goes before it (`saveNames` scans transcripts first).
- **A failed read is never saved back.** Only a missing file counts as empty; any other read
  error throws, and the file stays as it was.

## Locks

`takeLock(name)` is an exclusive SQLite transaction on `locks/<name>.db`, an empty file. The
kernel drops it when the holder dies, however it dies, so there are no pids, timestamps or
staleness windows to tune. It excludes a second holder in the same process too. The monitor
holds `monitor` for its first phase, and whoever generates names holds `naming`; both skip
their turn when it is taken.

## The monitor's save

A tick works for ~100ms from the `state.json` it loaded. Meanwhile the phone, `claude0 next`
or a snooze wake can change a pane's attention. `mergeTick` keeps such a change and takes
everything else from the tick, so nothing the tick decided (a transition, a sent push) is
dropped and redone by the next one.
