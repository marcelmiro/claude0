# Claude0

tmux inbox sidebar + phone web app ("portkey") for managing Claude Code sessions: live status detection, attention notifications, AI naming, an inbox lifecycle, and a mobile bridge. Runs on macOS (Ghostty + tmux) or a Linux VM host — per-machine roles: [ADR 22](docs/adr/0022-per-machine-roles.md).

This file is the map. Vocabulary lives in [GLOSSARY.md](GLOSSARY.md).

**AX** in the owner's speech is *agent experience*: how well something works for the AI agents that use it, the agent-side counterpart of UX and DX. It never means accessibility or Apple's `AX*` APIs.

**Decisions (`docs/adr/`).** Record one as `docs/adr/NNNN-slug.md` only when it's hard to reverse, surprising without context, and the result of a real trade-off. Sections: Context, Decision, Consequences, plus a `Status:` line (accepted / amended by ADR N / superseded by ADR N, dated). ADRs hold the decision; how a feature works goes in `docs/<area>.md`. When a later change reverses part of an ADR, update its Status line instead of appending a changelog. Before changing an area, read its ADRs; if your change contradicts one, say so and ask.

**Mechanism (`docs/<area>.md`).** The table at the end maps each area to its ADRs and doc. A change to how a feature works updates that doc in the same commit. Docs hold what no single file shows — cross-file order, Claude Code/tmux/platform facts, traps — and name the function whose docblock carries the detail rather than restating it. Code comments cite docs and ADRs by file and section.

## Commands

```sh
bun run status            # Tmux status-right monitor
bun run check             # Before calling it done: typecheck, then bun test
bun test                  # Run tests (bun:test)
bun run typecheck         # bun check on the TS, then on portkey's JS (tsconfig.web.json); bun runs none itself, the pre-commit hook does
bun run lint              # bun lint, rules in bunfig.toml [lint]
bun run fmt               # bun fmt, writes in place; options in bunfig.toml [fmt]
bun run bin/claude0.ts <cmd>   # Test any subcommand without installing (e.g. `list`)
```

Entry: `bin/claude0.ts` (CLI router) → `src/cli.ts` (subcommands), `src/sidebar/` and `src/preview/` (internal routes the daemon spawns). `claude0 --help` lists all subcommands; `claude0` and `c0` are the same installed entry.

## Ops duties (do them directly)

These are routine, durably-authorized actions — **do them yourself, don't just tell the user**:

- **Bridge restart** after changes to `src/bridge/server.ts` or the `core/` functions it imports (loaded into the running process): `systemctl --user restart claude0-bridge`; logs: `journalctl --user -u claude0-bridge`. NOT needed for `src/bridge/public/*` — served fresh with `cache-control: no-cache`; the user refreshes the page ([ADR 21](docs/adr/0021-offline-app-shell.md)). Verify: `curl http://127.0.0.1:8473/sessions` → 200 (loopback needs no login, [ADR 33](docs/adr/0033-bridge-access-is-identity-not-a-token.md)) and the changed route behaves. `curl http://127.0.0.1:8473/checkout` names the checkout it runs; pointing it at a worktree and back: [docs/portkey.md § Which checkout the bridge runs](docs/portkey.md#which-checkout-the-bridge-runs).
- **Daemon restart** after changes to `src/sidebar/`, `core/inbox-*.ts`, `core/search*.ts`, any other `core/` module the daemon imports (e.g. `core/script-wait.ts`, `core/background-tasks.ts`: it shares their on-disk memos with the monitor, which runs fresh code every tick, so a stale daemon and a fresh monitor overwrite each other's entries), or config the daemon loads at startup (e.g. `tmux.keys` sidebar keys): `systemctl --user restart claude0-daemon` (launchd on a Mac host).
- **Re-run `claude0 setup`** after changes to tmux/zsh fragments, systemd/launchd units, or CLI entry routing — that's how they propagate to the installed machine.

## Orientation

- `src/core/` — pure/IO logic shared by all processes (discovery, tmux, status, git, inbox, transcripts). `src/bridge/` — phone HTTP server + `public/` client. `src/sidebar/` — inbox sidebar renderer and its search worker. `src/preview/` — the transcript preview popup. `src/monitor.ts` — status-right poller. Types in `src/types.ts`.
- Processes share state through `~/.config/claude0/` (config.json, state.json, panes/, verdicts/, …): monitor (fresh per tick), daemon (sidebar renderer, plus its search worker, search indexer and preview popups), bridge.
- Session discovery correlates Claude process TTYs with tmux pane TTYs, plus per-pane files under `panes/` written by the SessionStart hook (`claude0 setup` installs it); discovery's own fallback resolutions only fill panes with no file (`savePaneSessions` `onlyNew`), never overwrite the hook's ([ADR 25](docs/adr/0025-fork-transcript-seeding.md)). Session data: `~/.claude/projects/*/{sessions-index.json,<id>.jsonl}`.
- Portkey can't connect (red "offline" pill, or "no response (network)" on screens without one): the phone's queued request failures are `net-trace:` lines in `journalctl --user -u claude0-bridge`; whether the device reached the VM at all is `sudo journalctl -u tailscaled | grep "new contact"` — [docs/portkey.md § Network trace](docs/portkey.md#network-trace).
- Portkey design work — its design principles, driving it in a real browser (fixtures bridge + inspect-ui), the real-Claude TUI lab (`scripts/lab.sh`): [docs/portkey-design-loop.md](docs/portkey-design-loop.md); review a UI change with the `portkey-ux-reviewer` agent. Backlog: `ideas.txt`.

## Conventions

- **Bun only** — `Bun.$` for shell, `Bun.file()` for IO, `Bun.Glob` for scanning. No runtime dependencies.
- **No migration/back-compat shims.** The installed base is ~one user: when a config/cache/file format changes, delete the old path and reset to defaults — never write legacy-key handling or migration code.
- **config.json holds user-taste knobs only** (abbreviations, keys, roots, notification prefs, snooze presets). Internal timings, TTLs, and heuristics stay hardcoded — being tunable isn't qualification ([ADR 20](docs/adr/0020-config-defaults-live-in-code-setup-materializes.md)).
- **Intertwine only with tmux and mosh.** Any terminal (Ghostty), notifier, or host tool is a configurable default, never a hard dependency ([ADR 19](docs/adr/0019-presence-is-client-activity-everywhere.md)/[23](docs/adr/0023-dotfiles-independence.md)).
- Multiple agents (and the user) often work uncommitted in this same checkout on `main` — before diagnosing a test failure or "fixing" an unfamiliar diff, check it isn't someone's live work; re-run first.
- A pre-commit typecheck that fails only in files you didn't stage is another session's in-progress work in this shared checkout: confirm none of the errors name your staged files, commit with `--no-verify`, and tell the user which files failed.
- **Vibe mode**: single-dev repo — work directly in this base checkout on `main`, commit and push to `main` when asked, no Linear, no plan docs. Exception: if `git status` shows uncommitted changes in files your task will touch, create a worktree per the global rule.
- **No Codex**: the Codex GitHub connector isn't installed for this repo — `pr-triage` skips the Codex trigger and confirm (record `confirm=unavailable`); review is Claude-only, so say so in the handback.
- All shell/IO in try/catch returning empty defaults — never crash the daemon or the bridge.
- Stream transcript IO in long-lived processes (`jsonlLines()` or windowed byte reads) — one `.text()` of a multi-MB JSONL permanently ratchets RSS (freed malloc pages don't return to the OS; the bridge hit a ~1GB plateau on a 3MB heap).
- Dates and times render through hard-coded English formats (`shared/wake-abs.js`), never locale-sensitive `Intl` — Bun ignores `LANG` for its default locale and ICU builds disagree on locale data.
- Vesper palette: `bg=#101010 fg=#FFFFFF muted=#A0A0A0 dim=#505050 surface=#1C1C1C peach=#FFC799 mint=#99FFE4 red=#FF8080`. Status colors: waiting/ready=peach, running=mint, idle=dim.
- Window names are `[⚡|🔄|⏳]{repo}[/{ai-name}]`; the monitor is the sole window-*writing* authority ([ADR 14](docs/adr/0014-presence-is-client-activity.md)) — name *generation* is shared with the bridge ([ADR 28](docs/adr/0028-ai-only-session-naming.md)).

## Gotchas (paid for in blood)

tmux, from a tty-less process (daemon/bridge — always "outside tmux"):
- Never use `\t` (any control char) as a `-F` separator — tmux sanitizes control chars to `_` for outside clients. Printable separator, free-text fields last.
- A non-detached `new-window` NEVER returns. Always `-d`, then `select-window` — and follow with `switch-client`, because `select-window` in an unattached session is invisible.
- Pass window commands as ONE string so `$SHELL -c` runs them — multi-arg is direct-exec'd with no shell, and the daemon's PATH has no `claude` → instant silent exit.
- Probe pane liveness with `list-panes -t %id` — `display-message -p -t %dead` exits 0 against a fallback pane (tmux 3.7b).
- Bun's `setInterval` awaits an async callback before rescheduling — long loops must be self-scheduling with a watchdog. (Daemon spawn/resume rules: [docs/inbox.md](docs/inbox.md).)

Sending keys to a Claude pane:
- Never send `Up` to clear or recall a draft — it recalls prompt history — and never `Down` past the input's last row: with background work running it opens the task manager over the box, where `x` stops the task. A draft around a send is stashed with Claude's Ctrl+S (one slot — check `stashPresent`); discards use the `killInput` walk ([docs/pane-input.md](docs/pane-input.md)).
- The `❯`-keyed input probes are blind to a shell-mode prompt — a plain send into it executes as bash. Pre-flight `shellModeInput` ([ADR 12](docs/adr/0012-bang-commands.md)).
- The live input is the `❯` row framed by rules, never "the last `❯` row": a dialog replaces the box, leaving echoed prompts and dialog options as the last `❯` rows. No framed row means a dialog is up — send nothing ([ADR 31](docs/adr/0031-dialogs-covering-the-input-box.md)).
- Never fire a bare digit without pre-flighting a fresh capture — permission prompts are digit-actionable and a focused free-text row turns digits into text ([ADR 8](docs/adr/0008-question-hold-not-send-keys.md)).
- A fork's JSONL is written lazily and the SessionStart hook records the *parent* id for a `--fork-session` pane — trust neither for a fresh fork ([ADR 25](docs/adr/0025-fork-transcript-seeding.md)).

git, programmatically:
- Every pathspec goes through `literal()` (`core/repo-files.ts`) — real filenames contain glob metacharacters (`app/[slug]/page.tsx`); on macOS retry NFD/NFC (committed tree is NFC, working copy NFD) ([ADR 1](docs/adr/0001-changed-files-is-a-glance-surface.md)).
- Ref-to-ref diffs are three-dot revspecs passed as ONE string — `git diff A B` means `A..B` and grows phantom rows when the remote is ahead or the branch was rebased. The pushed-tier ref is `origin/<branch>` BY NAME, never `@{upstream}`/`@{push}` ([ADR 11](docs/adr/0011-pushed-vs-unpushed-is-a-tier-chain.md)).

Processes & caches:
- One fd walk per probe round, never per item — it reads every process's fd table, so its cost is flat in the number of paths; match on `realpath`. Linux reads `/proc/*/fd` directly: `lsof` there costs ~1.2s CPU per run on the VM (it stats every fd and mount), and three processes each re-probing every 15s kept it at ~30% of a core. macOS still uses `lsof`: parse `-F n` output (exit code lies when one path is missing) ([ADR 26](docs/adr/0026-background-work-is-visibility-only.md)).
- Cross-process state with concurrent writers gets one file per key, atomic temp+rename (`panes/`, `verdicts/`, `consumers/`) — a shared JSON loses a writer's slice.
- Set attention/prefixes via `state.json` + `stripAllPrefixes()`/`desiredPrefix()` (`core/notifications.ts`) — never by string surgery on window names; the monitor repaints every tick.
- ⏳ (script-wait) never raises notifications or attention, and never feeds `claude0 next` or sort order. Its one path into alerts is delaying a turn's ⚡ (`core/turn-hold.ts`, [ADR 26](docs/adr/0026-background-work-is-visibility-only.md)).
- Presence is tmux client keyboard activity within 60s, tri-state — never "attached" or an OS frontmost probe ([ADR 14](docs/adr/0014-presence-is-client-activity.md)/[19](docs/adr/0019-presence-is-client-activity-everywhere.md)).
- Never add `claude` to `@resurrect-processes` — resurrect would spawn a fresh claude while `restore-sessions` resumes the real one: two processes fighting over one transcript ([ADR 16](docs/adr/0016-systemd-units-replace-launchd.md)).

## Where the mechanism lives

| Area | Decisions (ADRs) | Mechanism | Entry points |
|---|---|---|---|
| Wrapping Claude Code (structured channels vs guarded keystrokes) | [6](docs/adr/0006-wrapping-claude-code.md) | [pane-input](docs/pane-input.md) | `core/tmux.ts`, `core/session-api.ts` |
| Inbox lifecycle, sidebar, daemon, snooze/wake, peer messages waking exited sessions, portkey Home; Enter on parked/recent previews, `b`/`e` re-enter | [13](docs/adr/0013-inbox-lifecycle-model.md), [35](docs/adr/0035-enter-never-refiles-a-parked-or-recent-row.md) | [inbox](docs/inbox.md), [portkey](docs/portkey.md) | `core/inbox-*.ts`, `core/peer-wake.ts`, `src/sidebar/` |
| Presence, notification tiers, window prefixes, held turn ends | [14](docs/adr/0014-presence-is-client-activity.md), [19](docs/adr/0019-presence-is-client-activity-everywhere.md), [26](docs/adr/0026-background-work-is-visibility-only.md) | [notifications](docs/notifications.md) | `core/presence.ts`, `core/notifications.ts`, `core/turn-hold.ts` |
| AI session naming (generation, cache, label resolution) | [28](docs/adr/0028-ai-only-session-naming.md) | [naming](docs/naming.md) | `core/names.ts`, `src/monitor.ts` |
| Web Push, per-device routing, tap attribution | [24](docs/adr/0024-web-push-replaces-ntfy.md), [10](docs/adr/0010-notification-taps-attributed-server-side.md) | [notifications](docs/notifications.md) | `core/web-push.ts`, `shared/tap-target.js` |
| SSE sync — versioned state push, not doorbells; status overlays | [18](docs/adr/0018-versioned-state-push.md) | [sync](docs/sync.md) | `bridge/stream.ts`, `shared/sync.js` |
| Changed-files viewer, baseline, pushed-vs-unpushed tiers, PR link | [1](docs/adr/0001-changed-files-is-a-glance-surface.md), [2](docs/adr/0002-changed-files-baseline.md), [11](docs/adr/0011-pushed-vs-unpushed-is-a-tier-chain.md), [5](docs/adr/0005-link-out-to-the-pull-request.md) | [changed-files](docs/changed-files.md) | `core/repo-files.ts`, `shared/diff-lines.js`, `core/pull-request.ts`, `core/session-prs.ts`, `core/edit-dir.ts` |
| Stop/interrupt revert mirroring, draft stash/discard, input pre-flight | [9](docs/adr/0009-interrupt-revert-mirroring.md) | [pane-input](docs/pane-input.md) | `core/session-api.ts`, `bridge/public/composer.js`, `bridge/public/data.js` |
| Bash `!` commands, composer bash mode, shell-mode guard | [12](docs/adr/0012-bang-commands.md) | [bang-commands](docs/bang-commands.md) | `core/transcript.ts`, `core/session-api.ts` |
| AskUserQuestion hold, "Chat about this" | [8](docs/adr/0008-question-hold-not-send-keys.md) | [questions-and-dialogs](docs/questions-and-dialogs.md) | `core/tmux.ts` |
| Dialogs covering the input box (model-switch confirm, pickers): detection, card, answering | [31](docs/adr/0031-dialogs-covering-the-input-box.md) | [questions-and-dialogs](docs/questions-and-dialogs.md) | `core/session-api.ts`, `bridge/server.ts` |
| Background scripts/agents surface (⏳, 🤖 pill), runner liveness | [26](docs/adr/0026-background-work-is-visibility-only.md) | [background-work](docs/background-work.md) | `core/script-wait.ts`, `core/background-tasks.ts`, `core/runner-verdicts.ts` |
| Fork sessions, transcript seeding | [25](docs/adr/0025-fork-transcript-seeding.md) |  | `core/session-api.ts` |
| Image paste from a client Mac (Service hotkey → ssh → path paste) | [27](docs/adr/0027-image-paste-is-a-service-hotkey-plus-path-paste.md) |  | `core/image-paste.ts`, `src/paste-image.ts`, `config/service/` |
| Model/effort switcher | [4](docs/adr/0004-model-effort-switcher-scope.md) | [model-effort-switcher](docs/model-effort-switcher.md) | `core/session-api.ts` |
| systemd units, tmux-resurrect pairing, restore-path resolution | [16](docs/adr/0016-systemd-units-replace-launchd.md), [23](docs/adr/0023-dotfiles-independence.md) | [deploy/README.md](deploy/README.md) | `deploy/`, `core/resurrect.ts` |
| Setup roles, config defaults, VM layout | [22](docs/adr/0022-per-machine-roles.md), [20](docs/adr/0020-config-defaults-live-in-code-setup-materializes.md), [17](docs/adr/0017-user-centric-development-layout.md), [15](docs/adr/0015-vm-home-is-users-throxy.md) |  | `src/cli.ts` (setup/doctor) |
| Sidebar is the only desk surface: search and new-session modes, preview popup; TUI retired | [34](docs/adr/0034-sidebar-is-the-only-desk-surface.md) (supersedes [3](docs/adr/0003-tui-requires-a-tty.md)), [35](docs/adr/0035-enter-never-refiles-a-parked-or-recent-row.md) | [inbox](docs/inbox.md), [preview](docs/preview.md) | `src/sidebar/`, `src/preview/` |
| Offline app shell: cache-first per build, update banner | [38](docs/adr/0038-portkey-shell-is-cache-first-with-explicit-updates.md), [21](docs/adr/0021-offline-app-shell.md) | [portkey](docs/portkey.md) (iOS status bar) | `bridge/public/sw.js`, `bridge/public/update.js` |
| History depth | [7](docs/adr/0007-history-depth-is-claudes-retention.md) |  | `core/transcript.ts` |
| Search: conversation prose through an FTS5 index | [36](docs/adr/0036-search-matches-prose-through-an-fts5-index.md) | [search](docs/search.md) | `core/search.ts`, `core/search-index.ts` |
| Transcript stitching across project dirs, compact-link recovery | [29](docs/adr/0029-transcripts-span-project-dirs.md) |  | `core/last-turn.ts`, `core/transcript.ts`, `core/session-api.ts` |
| Portkey thread as reports: exchanges, Worked fold, live row, reply documents, waits on you, charts from hinted tables, the SessionStart instruction | [39](docs/adr/0039-portkey-threads-read-as-reports.md) | [portkey](docs/portkey.md) (§ The thread as reports, § Charts) | `bridge/public/report.js`, `bridge/public/exchanges.js`, `bridge/public/charts.js`, `core/session-api.ts` (`answeredAt`), `session-context.md` |
| Portkey shell (one-shot host command runner) | [30](docs/adr/0030-portkey-shell-is-a-one-shot-runner.md) | | `core/shell-run.ts`, `bridge/server.ts` |
| Portkey dictation: in-app recording, OpenAI transcription, `claude -p` cleanup, personal vocabulary | [37](docs/adr/0037-dictation-records-in-the-app-and-transcribes-on-the-host.md) | [portkey](docs/portkey.md) (Dictation) | `core/dictation.ts`, `core/dictation-vocab.ts`, `bridge/public/dictation.js` |
| Portkey served on its own port, not the host's bare URL | [32](docs/adr/0032-portkey-serves-on-its-own-port.md) | | `core/provision.ts`, `core/doctor.ts` |
| Bridge access control: no token — bind address or the tailnet owner, same-origin only | [33](docs/adr/0033-bridge-access-is-identity-not-a-token.md) | | `bridge/request-guard.ts`, `bridge/server.ts` |
