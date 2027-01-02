# Claude0

tmux inbox sidebar + an app for iPhone, iPad and Mac ("portkey") for managing Claude Code sessions: live status detection, attention notifications, AI naming, an inbox lifecycle, and a mobile bridge. Runs on macOS (Ghostty + tmux) or a Linux VM host — per-machine roles: [ADR 22](docs/adr/0022-per-machine-roles.md).

This file is the map. Vocabulary lives in [GLOSSARY.md](GLOSSARY.md).

**AX** in the owner's speech is _agent experience_: how well something works for the AI agents that use it, the agent-side counterpart of UX and DX. It never means accessibility or Apple's `AX*` APIs.

**Decisions (`docs/adr/`).** Record one as `docs/adr/NNNN-slug.md` only when it's hard to reverse, surprising without context, and the result of a real trade-off. Sections: Context, Decision, Consequences, plus a `Status:` line (accepted / amended by ADR N / superseded by ADR N, dated). ADRs hold the decision; how a feature works goes in `docs/<area>.md`. When a later change reverses part of an ADR, update its Status line instead of appending a changelog. Before changing an area, read its ADRs; if your change contradicts one, say so and ask.

**Who a text is for.** `README.md` is the only one for people: what claude0 is, how to set it up and use it, in plain words, with nothing they can't act on. `docs/`, the ADRs and comments are for agents.

**Mechanism (`docs/<area>.md`).** The list at the end maps each area to its ADRs and doc. A change to how a feature works updates that doc in the same commit. Docs hold what no single file shows — cross-file order, Claude Code/tmux/platform facts, traps — and name the function whose docblock carries the detail rather than restating it. Code comments cite docs and ADRs by file and section.

## Commands

```sh
bun run status            # Tmux status-right monitor
bun run check             # Before calling it done: typecheck, lint, format check, then bun run test
bun run test              # Every test, four files at a time: unit tests beside the code, then src/e2e (a stand-in Claude in a real tmux, the phone page in a real Chrome, the sidebar in a real terminal)
bun run test:claude       # src/e2e's sessions against the installed Claude (~30s, uses quota). Run it after a Claude Code update
bun run typecheck         # bun check on the TS, then on portkey's JS in strict mode (tsconfig.web.json) and its service worker (tsconfig.sw.json); bun runs none of them itself, the pre-commit hook does
bun run lint              # bun lint --type-aware in three passes (scripts/lint.ts): portkey's browser JS against tsconfig.web.json, its service worker against tsconfig.sw.json, the rest against tsconfig.json. Rules in bunfig.toml [lint]; a warning fails it. Then three checks of our own: catches that drop an error (scripts/quiet-catches.ts), doc comments separated from their owner (scripts/detached-comments.ts) and, on a whole run, exports no other file uses (scripts/unused-exports.ts). The pre-commit hook lints the staged files
bun run fmt               # bun fmt, writes in place; options in bunfig.toml [fmt]. The pre-commit hook checks the staged files
bun run bin/claude0.ts <cmd>   # Test any subcommand without installing (e.g. `list`)
```

Entry: `bin/claude0.ts` (CLI router) → `src/cli.ts` (subcommands), `src/sidebar/` and `src/preview/` (internal routes the daemon spawns). `claude0 --help` lists all subcommands; `claude0` and `c0` are the same installed entry.

## Ops duties (do them directly)

In a Portkey experiment's or PR's worktree on the Linux host, run `c0 dev up` (canned fixture sessions), `--stand-in` (the tests' scripted Claude) or `--sandbox` (a real Claude, throwaway state) for automated interactions; `c0 dev up --live` gives **live reads and writes** and is only for the owner's review of a trusted branch. They run side by side; [Which mode](docs/portkey-design-loop.md#which-mode) says which the owner gets a link to, if any: name the mode and why with every link. `c0 dev say TEXT` prompts a sandbox's Claude and prints its reply. Use the printed local URL for browser checks and the phone URL for review. Refresh after frontend edits, `c0 dev restart` after backend edits, `c0 dev list` to find links, `c0 dev down` before cleanup. See [the design loop](docs/portkey-design-loop.md#the-loop). Never run setup or restart installed services to test a worktree.

For the installed checkout these are routine, durably-authorized actions — **do them yourself, don't just tell the user**:

- **Bridge restart** after changes to `src/bridge/server.ts` or the `core/` functions it imports (loaded into the running process): `systemctl --user restart claude0-bridge`; logs: `journalctl --user -u claude0-bridge`. NOT needed for `src/bridge/public/*` — served fresh with `cache-control: no-cache`: within 15s an open page says "Portkey updated", and its Reload loads them — except any `public/` or `src/shared/` file the bridge process also loads (`server.ts` imports some directly and others through them), which needs both ([ADR 21](docs/adr/0021-offline-app-shell.md)). Verify: `curl http://127.0.0.1:8473/sessions` → 200 (loopback needs no login, [ADR 33](docs/adr/0033-bridge-access-is-identity-not-a-token.md)) and the changed route behaves. `c0 version` prints the checkout and commit it runs, the build it serves and the one each device last had: run it before telling the owner a change is live; see [docs/portkey.md § Which checkout the bridge runs](docs/portkey.md#which-checkout-the-bridge-runs).
- **Daemon restart** after changes to `src/sidebar/`, `core/inbox-*.ts`, `core/search*.ts`, any other `core/` module the daemon imports (e.g. `core/script-wait.ts`, `core/background-tasks.ts`: it shares their on-disk memos with the monitor, which runs fresh code every tick, so a stale daemon and a fresh monitor overwrite each other's entries), or config the daemon loads at startup (e.g. `tmux.keys` sidebar keys): `systemctl --user restart claude0-daemon` (launchd on a Mac host).
- **Re-run `claude0 setup`** after changes to tmux/zsh fragments, systemd/launchd units, or CLI entry routing — that's how they propagate to the installed machine.

## Orientation

- `src/core/` — pure/IO logic shared by all processes (discovery, tmux, status, git, inbox, transcripts). `src/bridge/` — phone HTTP server + `public/` client. `src/sidebar/` — inbox sidebar renderer and its search worker. `src/preview/` — the transcript preview popup. `src/monitor.ts` — status-right poller. Types in `src/types.ts`.
- Processes share state through `~/.config/claude0/` (config.json, state.json, panes/, verdicts/, …): monitor (fresh per tick), daemon (sidebar renderer, plus its search worker, search indexer and preview popups), bridge.
- Session discovery correlates Claude process TTYs with tmux pane TTYs (`core/pane-session.ts`: the one rule for which session a pane runs, Claude's own `<pid>.json` first, and its status, shared by discovery, the monitor and the CLI), plus per-pane files under `panes/` written by the SessionStart hook (`claude0 setup` installs it); discovery's own fallback resolutions only fill panes with no file (`savePaneSessions` `onlyNew`), never overwrite the hook's; discovery alone corrects a file that disagrees with Claude's own ([ADR 25](docs/adr/0025-fork-transcript-seeding.md)). Session data: `~/.claude/projects/*/<id>.jsonl`.
- Portkey can't connect (red "offline" pill, or "no response (network)" on screens without one): the phone's queued request failures are `net-trace:` lines in `journalctl --user -u claude0-bridge`; whether the device reached the VM at all is `sudo journalctl -u tailscaled | grep "new contact"` — [docs/portkey.md § Network trace](docs/portkey.md#network-trace).
- Portkey did nothing on a tap, or a screen broke: the phone's uncaught errors and unhandled rejections are `client-error:` lines in `journalctl --user -u claude0-bridge` — [docs/portkey.md § Client errors](docs/portkey.md#client-errors).
- Portkey design work — its design principles, driving and screenshotting it as the owner's iPhone, iPad or Mac draws it (`bun run shoot`, never inspect-ui screenshots), a real Claude in a throwaway home (`c0 dev up --sandbox`): [docs/portkey-design-loop.md](docs/portkey-design-loop.md); review a UI change with the `portkey-ux-reviewer` agent. Backlog: `ideas.txt`.

## Conventions

- **Bun only** — `Bun.$` for shell, `Bun.file()` for IO, `Bun.Glob` for scanning. No runtime dependencies.
- **No migration/back-compat shims.** The installed base is ~one user: when a config/cache/file format changes, delete the old path and reset to defaults — never write legacy-key handling or migration code.
- **config.json holds user-taste knobs only** (abbreviations, keys, roots, notification prefs, snooze presets). Internal timings, TTLs, and heuristics stay hardcoded — being tunable isn't qualification ([ADR 20](docs/adr/0020-config-defaults-live-in-code-setup-materializes.md)).
- **Intertwine only with tmux and mosh.** Any terminal (Ghostty), notifier, or host tool is a configurable default, never a hard dependency ([ADR 19](docs/adr/0019-presence-is-client-activity-everywhere.md)/[23](docs/adr/0023-dotfiles-independence.md)).
- Multiple agents (and the user) often work uncommitted in this same checkout on `main` — before diagnosing a test failure or "fixing" an unfamiliar diff, check it isn't someone's live work; re-run first.
- A pre-commit typecheck that fails only in files you didn't stage is another session's in-progress work in this shared checkout: confirm none of the errors name your staged files, commit with `--no-verify`, and tell the user which files failed.
- **Vibe mode**: single-dev repo, no Linear, no plan docs. Every change ships as a PR triaged at `pr-triage: light`, except two kinds worked directly in this base checkout and pushed to `main` when asked: markdown only, and 20 changed lines or fewer. Create a worktree for a Portkey experiment too, and for a direct-to-`main` change when `git status` shows uncommitted changes in files your task will touch.
- All shell/IO in try/catch returning empty defaults — never crash the daemon or the bridge. A catch that keeps going calls `traceCatch(err)` (`core/debug.ts`), which writes the call site and error to `~/.config/claude0/debug.log` only while that file exists (create it to turn tracing on; portkey's page modules call their own `traceCatch` from `bridge/public/trace.js`, which the bridge writes there too); `bun run lint` fails a catch, `.catch` handler, `.then` rejection handler or error callback (a socket's `error`, an `.on("error")` listener) that neither calls it nor rethrows (`scripts/quiet-catches.ts`).
- A voided promise that rejects kills a Bun process. Catch at the call site (`void p.catch((err) => { traceCatch(err); })`); the daemon and the bridge also log one and keep running (`surviveUnhandledRejections`, `core/debug.ts`) as a backstop, not a license.
- **A comment holds what the code can't show**: a reason, a trap, an outside fact (Claude Code, tmux, iOS), a unit or a format. Never what the next line says, who calls it, or how it used to be. As few words as carry it: a wrong comment misleads the next agent more than a missing one.
- **No `as` casts in TS** (`as const` and `satisfies` stay; lint fails a narrowing one). `JSON.parse` and `.json()` return `unknown` (`src/strict-json.d.ts`): Claude Code's formats are read through their one parser in `core/claude-formats.ts`, claude0's own files through small parsers built from `core/parse.ts` that fall back to the reader's default.
- Read transcripts and the hook log through `core/jsonl-reader.ts` only: `jsonlLines` for a whole file, `completeLines` to carry on from a byte offset, `linesNewestFirst` for the newest match. Never slice a tail by hand: a half-written or cut line is lost. They stream because one `.text()` of a multi-MB JSONL permanently ratchets RSS (freed malloc pages don't return to the OS; the bridge hit a ~1GB plateau on a 3MB heap).
- What counts as something a person typed is `humanInput` (`core/human-input.ts`), and hook or queue text `isInjectedText`. Never test a prompt's opening characters: Claude Code logs compaction summaries, `!` output and other sessions' messages under the user role, and wraps a long phone send in `<pasted_content>`.
- Dates and times render through hard-coded English formats (`shared/wake-abs.js`), never locale-sensitive `Intl` — Bun ignores `LANG` for its default locale and ICU builds disagree on locale data.
- Vesper palette: `bg=#101010 fg=#FFFFFF muted=#A0A0A0 dim=#505050 surface=#1C1C1C peach=#FFC799 mint=#99FFE4 red=#FF8080`. Status colors: waiting/ready=peach, running=mint, idle=dim.
- Window names are `[⚡|🔄|⏳]{repo}[/{ai-name}]`; the monitor is the sole window-_writing_ authority ([ADR 14](docs/adr/0014-presence-is-client-activity.md)) — name _generation_ is shared with the bridge ([ADR 28](docs/adr/0028-ai-only-session-naming.md)).

## Gotchas (paid for in blood)

tmux, from a tty-less process (daemon/bridge — always "outside tmux"):

- Read multi-field `-F` output through `tmuxRows`/`parseTmuxRows` (`core/tmux-rows.ts`), the most recently active client through `mostActive`. The pane and window formats in `core/tmux.ts` keep their own parsers: a `:` ends a session name exactly, since tmux rewrites `:` in one. Never `\t` (any control char) as a separator — tmux sanitizes control chars to `_` for outside clients; free-text fields last.
- A non-detached `new-window` NEVER returns. Always `-d`, then `select-window` — and follow with `switch-client`, because `select-window` in an unattached session is invisible.
- Pass window commands as ONE string so `$SHELL -c` runs them — multi-arg is direct-exec'd with no shell, and the daemon's PATH has no `claude` → instant silent exit.
- Probe pane liveness with `list-panes -t %id` — `display-message -p -t %dead` exits 0 against a fallback pane (tmux 3.7b).
- Bun's `setInterval` awaits an async callback before rescheduling — long loops must be self-scheduling with a watchdog. (Daemon spawn/resume rules: [docs/inbox.md](docs/inbox.md).)

Sending keys to a Claude pane:

- Find the pane with `resolveSessionPane`, never from `panes/` alone: a pane's record and Claude's last frame both outlive Claude, so text sent there runs in the shell as a command ([docs/pane-input.md](docs/pane-input.md)).
- Never send `Up` to clear or recall a draft — it recalls prompt history — and never `Down` past the input's last row: with background work running it opens the task manager over the box, where `x` stops the task. Text in the box is cut before a send with the `killInput` walk ([docs/pane-input.md](docs/pane-input.md)).
- The `❯`-keyed input probes are blind to a shell-mode prompt — a plain send into it executes as bash. Pre-flight `shellModeInput` ([ADR 12](docs/adr/0012-bang-commands.md)).
- The live input is the `❯` row framed by rules, never "the last `❯` row": a dialog replaces the box, leaving echoed prompts and dialog options as the last `❯` rows. No framed row, or a card on top of it, means a dialog is up — send nothing ([ADR 31](docs/adr/0031-dialogs-covering-the-input-box.md)).
- Never fire a bare digit without pre-flighting a fresh capture — permission prompts are digit-actionable and a focused free-text row turns digits into text ([ADR 8](docs/adr/0008-question-hold-not-send-keys.md)).
- A fork's JSONL is written lazily and the SessionStart hook records the _parent_ id for a `--fork-session` pane — trust neither for a fresh fork ([ADR 25](docs/adr/0025-fork-transcript-seeding.md)).

git, programmatically:

- Every pathspec goes through `literal()` (`core/repo-files.ts`) — real filenames contain glob metacharacters (`app/[slug]/page.tsx`); on macOS retry NFD/NFC (committed tree is NFC, working copy NFD) ([ADR 1](docs/adr/0001-changed-files-is-a-glance-surface.md)).
- Ref-to-ref diffs are three-dot revspecs passed as ONE string — `git diff A B` means `A..B` and grows phantom rows when the remote is ahead or the branch was rebased. The pushed-tier ref is `origin/<branch>` BY NAME, never `@{upstream}`/`@{push}` ([ADR 11](docs/adr/0011-pushed-vs-unpushed-is-a-tier-chain.md)).

Processes & caches:

- One fd walk per probe round, never per item — it reads every process's fd table, so its cost is flat in the number of paths; match on `realpath`. Linux reads `/proc/*/fd` directly: `lsof` there costs ~1.2s CPU per run on the VM (it stats every fd and mount), and three processes each re-probing every 15s kept it at ~30% of a core. macOS still uses `lsof`: parse `-F n` output (exit code lies when one path is missing) ([ADR 26](docs/adr/0026-background-work-is-visibility-only.md)).
- Cross-process state with concurrent writers gets one file per key, atomic temp+rename (`panes/`, `verdicts/`, `consumers/`). A file several processes do share is changed only through `updateFile` (`core/shared-file.ts`; `updateState` and `updateNameCache` wrap it): saving a copy you loaded earlier undoes the others' changes, and a failed read saved back wipes the file ([docs/shared-files.md](docs/shared-files.md)).
- Set attention/prefixes via `state.json` + `stripAllPrefixes()`/`desiredPrefix()` (`core/notifications.ts`) — never by string surgery on window names; the monitor repaints every tick.
- ⏳ (script-wait) never raises notifications or attention, and never feeds `claude0 next` or sort order. Its one path into alerts is delaying a turn's ⚡ (`core/turn-hold.ts`, [ADR 26](docs/adr/0026-background-work-is-visibility-only.md)).
- Presence is tmux client keyboard activity within 60s, tri-state — never "attached" or an OS frontmost probe ([ADR 14](docs/adr/0014-presence-is-client-activity.md)/[19](docs/adr/0019-presence-is-client-activity-everywhere.md)).
- Never add `claude` to `@resurrect-processes` — resurrect would spawn a fresh claude while `restore-sessions` resumes the real one: two processes fighting over one transcript ([ADR 16](docs/adr/0016-systemd-units-replace-launchd.md)).

## Where the mechanism lives

Each area: its decisions (ADRs), the doc that holds its mechanism, and its entry points.

- **Tests: what goes where, the stand-in Claude, checking it against the real one**: doc [testing](docs/testing.md); code `src/e2e/`.
- **Wrapping Claude Code (structured channels vs guarded keystrokes)**: ADR [6](docs/adr/0006-wrapping-claude-code.md); doc [pane-input](docs/pane-input.md); code `core/tmux.ts`, `core/input-keys.ts`, `core/dialogs.ts`.
- **Inbox lifecycle, sidebar, daemon, snooze/wake, peer messages waking exited sessions, portkey Home; Enter on parked/recent previews, `b`/`e` re-enter**: ADR [13](docs/adr/0013-inbox-lifecycle-model.md), [35](docs/adr/0035-enter-never-refiles-a-parked-or-recent-row.md); doc [inbox](docs/inbox.md), [portkey](docs/portkey.md); code `core/inbox-*.ts`, `core/peer-wake.ts`, `src/sidebar/`.
- **Presence, notification tiers, window prefixes, held turn ends**: ADR [14](docs/adr/0014-presence-is-client-activity.md), [19](docs/adr/0019-presence-is-client-activity-everywhere.md), [26](docs/adr/0026-background-work-is-visibility-only.md); doc [notifications](docs/notifications.md); code `core/presence.ts`, `core/notifications.ts`, `core/turn-hold.ts`.
- **Shared files under `~/.config/claude0/`: locked updates, atomic writes, single-flight locks**: doc [shared-files](docs/shared-files.md); code `core/shared-file.ts`, `core/config.ts` (`writeAtomic`), `core/state.ts`.
- **AI session naming (generation, cache, label resolution)**: ADR [28](docs/adr/0028-ai-only-session-naming.md); doc [naming](docs/naming.md); code `core/names.ts`, `src/monitor.ts`.
- **Web Push, per-device routing, tap attribution**: ADR [24](docs/adr/0024-web-push-replaces-ntfy.md), [40](docs/adr/0040-alerts-go-to-the-device-used-last.md), [10](docs/adr/0010-notification-taps-attributed-server-side.md); doc [notifications](docs/notifications.md); code `core/web-push.ts`, `core/last-device.ts`, `shared/tap-target.js`.
- **SSE sync — versioned state push, not doorbells; status overlays**: ADR [18](docs/adr/0018-versioned-state-push.md); doc [sync](docs/sync.md); code `bridge/stream.ts`, `shared/sync.js`.
- **Changed-files viewer, baseline, pushed-vs-unpushed tiers, PR link**: ADR [1](docs/adr/0001-changed-files-is-a-glance-surface.md), [2](docs/adr/0002-changed-files-baseline.md), [11](docs/adr/0011-pushed-vs-unpushed-is-a-tier-chain.md), [5](docs/adr/0005-link-out-to-the-pull-request.md); doc [changed-files](docs/changed-files.md); code `core/repo-files.ts`, `shared/diff-lines.js`, `core/pull-request.ts`, `core/session-prs.ts`, `core/edit-dir.ts`.
- **Stop/interrupt revert mirroring, input pre-flight**: ADR [9](docs/adr/0009-interrupt-revert-mirroring.md); doc [pane-input](docs/pane-input.md); code `core/interrupt.ts`, `core/send-message.ts`, `core/input-keys.ts`, `bridge/public/composer.js`, `bridge/public/data.js`.
- **Bash `!` commands, composer bash mode, shell-mode guard**: ADR [12](docs/adr/0012-bang-commands.md); doc [bang-commands](docs/bang-commands.md); code `core/transcript.ts`, `core/input-box.ts` (`shellModeInput`).
- **AskUserQuestion hold, "Chat about this"**: ADR [8](docs/adr/0008-question-hold-not-send-keys.md); doc [questions-and-dialogs](docs/questions-and-dialogs.md); code `core/tmux.ts`.
- **Dialogs covering the input box (model-switch confirm, pickers): detection, card, answering**: ADR [31](docs/adr/0031-dialogs-covering-the-input-box.md); doc [questions-and-dialogs](docs/questions-and-dialogs.md); code `core/dialogs.ts`, `bridge/server.ts`.
- **Background scripts/agents surface (⏳), runner liveness**: ADR [26](docs/adr/0026-background-work-is-visibility-only.md); doc [background-work](docs/background-work.md); code `core/script-wait.ts`, `core/background-tasks.ts`, `core/runner-verdicts.ts`.
- **Fork sessions, transcript seeding**: ADR [25](docs/adr/0025-fork-transcript-seeding.md); code `core/launch-session.ts` (`openFork`).
- **Launching Claude: one command, one way to open a window**: code `core/launch-command.ts` (`claudeCommand`), `core/tmux.ts` (`openClaudeWindow`).
- **Done, snooze and block, from the phone and the sidebar**: doc [inbox](docs/inbox.md); code `core/inbox-verbs.ts`.
- **Image paste from a client Mac (Service hotkey → ssh → path paste)**: ADR [27](docs/adr/0027-image-paste-is-a-service-hotkey-plus-path-paste.md); code `core/image-paste.ts`, `src/paste-image.ts`, `config/service/`.
- **Model/effort switcher**: ADR [4](docs/adr/0004-model-effort-switcher-scope.md); doc [model-effort-switcher](docs/model-effort-switcher.md); code `core/model-effort.ts`.
- **systemd units, tmux-resurrect pairing, restore-path resolution**: ADR [16](docs/adr/0016-systemd-units-replace-launchd.md), [23](docs/adr/0023-dotfiles-independence.md); doc [host](docs/host.md); code `deploy/`, `core/resurrect.ts`.
- **Setup roles, config defaults, VM layout**: ADR [22](docs/adr/0022-per-machine-roles.md), [20](docs/adr/0020-config-defaults-live-in-code-setup-materializes.md), [17](docs/adr/0017-user-centric-development-layout.md), [15](docs/adr/0015-vm-home-is-users-throxy.md); code `src/cli.ts` (setup/doctor).
- **The sidebar is the terminal's only desk surface: search and new-session modes, preview popup; TUI retired**: ADR [34](docs/adr/0034-sidebar-is-the-only-desk-surface.md) (supersedes [3](docs/adr/0003-tui-requires-a-tty.md)), [35](docs/adr/0035-enter-never-refiles-a-parked-or-recent-row.md); doc [inbox](docs/inbox.md), [preview](docs/preview.md); code `src/sidebar/`, `src/preview/`.
- **Portkey's layout on each device, its pages, menus, keyboard and Find**: doc [portkey](docs/portkey.md) (§ Pages, § Menus, § Find); code `bridge/public/wide.js`, `bridge/public/wide.css`, `bridge/public/pages.js`, `bridge/public/session-menu.js`, `bridge/public/keys.js`, `bridge/public/find.js`.
- **Offline app shell: cache-first per build, update banner**: ADR [38](docs/adr/0038-portkey-shell-is-cache-first-with-explicit-updates.md), [21](docs/adr/0021-offline-app-shell.md); doc [portkey](docs/portkey.md) (§ App shell and updates); code `bridge/public/sw.js`, `bridge/public/update.js`.
- **History depth**: ADR [7](docs/adr/0007-history-depth-is-claudes-retention.md); code `core/transcript.ts`.
- **Search: conversation prose through an FTS5 index**: ADR [36](docs/adr/0036-search-matches-prose-through-an-fts5-index.md); doc [search](docs/search.md); code `core/search.ts`, `core/search-words.ts`, `core/search-rank.ts`, `core/search-index.ts`.
- **Transcript stitching across project dirs, compact-link recovery**: ADR [29](docs/adr/0029-transcripts-span-project-dirs.md); code `core/last-turn.ts`, `core/transcript.ts`, `core/session-transcript.ts`.
- **Portkey thread as reports: exchanges, Worked fold, live row, reply documents, waits on you, charts from hinted tables, the SessionStart instruction**: ADR [39](docs/adr/0039-portkey-threads-read-as-reports.md); doc [portkey](docs/portkey.md) (§ The thread as reports, § Charts); code `bridge/public/report.js`, `bridge/public/exchanges.js`, `bridge/public/charts.js`, `core/slim-turns.ts` (`answeredAt`), `session-context.md`.
- **Portkey dictation: in-app recording, OpenAI transcription, `claude -p` cleanup, personal vocabulary**: ADR [37](docs/adr/0037-dictation-records-in-the-app-and-transcribes-on-the-host.md); doc [portkey](docs/portkey.md) (Dictation); code `core/dictation.ts`, `core/dictation-vocab.ts`, `bridge/public/dictation.js`.
- **Portkey served on its own port, not the host's bare URL**: ADR [32](docs/adr/0032-portkey-serves-on-its-own-port.md); code `core/provision.ts`, `core/doctor.ts`.
- **Portkey shell, retired: no page runs a host command**: ADR [30](docs/adr/0030-portkey-shell-is-a-one-shot-runner.md).
- **Bridge access control: no token — bind address or the tailnet owner, same-origin only**: ADR [33](docs/adr/0033-bridge-access-is-identity-not-a-token.md); code `bridge/request-guard.ts`, `bridge/server.ts`.
