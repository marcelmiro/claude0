# Claude0

tmux inbox sidebar + mobile bridge ("portkey") for managing Claude Code sessions. This glossary pins the canonical terms; `CLAUDE.md` is the map (commands, conventions, gotchas).

**Decisions (`docs/adr/`).** Record one as `docs/adr/NNNN-slug.md` only when it's hard to reverse, surprising without context, and the result of a real trade-off. Sections: Context, Decision, Consequences, plus a `Status:` line (accepted / amended by ADR N / superseded by ADR N, dated). ADRs hold the decision; how a feature works goes in `docs/<area>.md`. When a later change reverses part of an ADR, update its Status line instead of appending a changelog. Before changing an area, read its ADRs; if your change contradicts one, say so and ask.

## Language

**Claude0**:
The product. Formerly named CSM ("Claude Session Manager", rebranded 2026-08) — the old name persists in user speech, old commits, and stale unit names; always write Claude0.
_Avoid_: CSM, Claude Session Manager

**Sidebar**:
The inbox pane at the left of every tmux window — the terminal's only desk surface. It also searches every session, starts new ones, and opens previews.
_Avoid_: TUI (the retired full-screen app), panel

**Portkey**:
The app for iPhone, iPad and Mac (an installed PWA) served by the bridge. Portkey is the client surface; the _bridge_ is the HTTP server process behind it — a change can touch one without the other.
_Avoid_: mobile app, web app, phone UI, bridge (when the client is meant)

**Dev bridge**:
A worktree's own portkey (`c0 dev up`) on its own port and phone link, beside the installed one: canned fixture sessions by default, the tests' scripted Claude with `--stand-in`, a real Claude in a throwaway home with `--sandbox`, real sessions with `--live`. One per worktree and mode, side by side. Never the phone for real sessions' alerts or holds.
_Avoid_: lab, preview

**Session**:
One Claude Code conversation, identified by its UUID, backed by a transcript JSONL on disk.

**Archived session**:
A session with no live Claude process; its transcript remains on disk and it can be restored.
_Avoid_: closed, dead, old session

**History**:
The archive surface: every archived session Claude still retains, browsable by recency and searchable down to any word of the conversation. Not time-windowed. The sidebar's search mode (`/`) searches the same set plus the live sessions. Sessions a program started (a `claude -p` run, another agent's) are in neither.
_Avoid_: archived list, archive view

**Preview**:
A read-only look at a session's conversation from the sidebar, without resuming it or changing its inbox state. Opening the session from a preview is a separate, explicit act.
_Avoid_: peek (the retired provisional resume)

**Restore**:
Resuming an archived session in a new tmux window (`claude --resume`), waking it back to live. In portkey a message to it does this; its Restore verb only puts the row back in Needs you.
_Avoid_: resume (reserved for Claude's own CLI flag), reopen

**Restore states**:
_Restorable_ — the session's original directory exists; restores in place. _Relocated_ — its worktree is gone but the base repo exists; restores in the base repo. _Non-restorable_ — base repo or transcript is gone; readable but not restorable.

**Role**:
What a machine does in a claude0 deployment, declared per-install in its config: _host_ (owns tmux, the sessions, the daemon, the bridge, the inbox) or _client_ (the human-facing terminal and alert surface — Ghostty, banners, desk presence). The default deployment is one machine holding both roles (local); a remote deployment splits them (Linux host, Mac client). Exactly one machine holds the host role at a time.
_Avoid_: mode (a deployment is the _pair_ of role assignments, not a single switch)

**Dotfiles**:
The user's personal shell/tmux/terminal config layer — the operator's is `~/.dotfiles` (Stow-managed). Claude0 coexists with it, never requires, replaces, or templates it (ADR 23): it owns its own fragments under `~/.config/claude0/` and adds at most one import line to `.zshrc`/`.tmux.conf`. "Make both good" is legitimate — but the fix lands on whichever side owns the knob: user taste in dotfiles, product mechanism in claude0.
_Avoid_: the user's config, tmux config (when the layer as a whole is meant)

**Inbox**:
A view over sessions grouped by lifecycle state. An inbox item _is_ a session (keyed by its UUID) — there is no free-standing work-item object, and no item without a transcript.
_Avoid_: work item, task, thread

**Disposition**:
The authored lifecycle state of a session in the Inbox: _snoozed_ (carries an `until` date) or _blocked_ (carries a free-text note). Absence of a disposition is the normal case. Orthogonal to activity status, which is always derived, never authored. Setting a disposition archives the pane: a live pane exists only for sessions actively working.
_Avoid_: done (not a state — archiving is the done verb, History is the done pile)

**Parked**:
The Inbox section holding snoozed and blocked sessions, always expanded. A snoozed session whose wake date arrives leaves Parked and resurfaces in Needs you, marked as returned-from-snooze.

**Needs you**:
The Inbox section for sessions awaiting a human response — every live session sitting at a prompt files here, plus snooze wakes and turns that finished while unattended. The aim is to clear it by actioning each item. An item leaves only by reply/approve (observed as a derived status transition), snooze/blocked, or archive — never by focus, glance, or notification tap. No silent decay.

**Recently done**:
Derived-archived sessions from the last 24h, shown muted at the bottom of the Inbox (the sidebar lists the 5 newest; search reaches the rest). Purely derived — no authored state.

**Unread**:
A session with activity the user hasn't viewed yet. Always derived and client-cleared on viewing — never authored state (an authored read/unread flag was rejected; see ADR 13's rejected list).

**Held turn end**:
A finished turn whose unread ⚡ and push wait because the session is still waiting on its own background script and will carry on by itself; released when that wait ends or after 60m (ADR 26).

**Safeguard row**:
An archived-labeled row kept on the live sessions list because it is pending or unread — covers discovery transiently mislabeling a live blocked session as archived.
