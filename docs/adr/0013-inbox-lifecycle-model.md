# 13. Inbox: sessions carry a lifecycle, panes exist only for active work

Date: 2026-08-06
Status: accepted; amended 2026-09-08 (lived-with revisions, see Rejected); unit ownership amended by ADR 22 (2026-08-23); re-entering a pane-less row amended by ADR 35 (2026-11-05), linked sessions amended 2026-12-20 and 2026-12-21; a wake alerts the device used last, by ADR 40 (2026-12-30); amended 2026-12-30 (a Portkey row says in a few words what its session asks or runs, the sidebar stays labels-only; a family's origin shows by its coloured title, not by name)

How the inbox works — store, daemon, sidebar grammar, glyphs, the snooze form, freshness,
process shape (formerly this ADR's addenda) — is in [docs/inbox.md](../inbox.md).

## Context

Keeping a tmux pane open was the only way to remember a session — "come back in a few days," "blocked on X," "forgot to reply" all meant leaving a window up, which bloated the bar to 15–20 windows and made silent loss routine (a glance cleared ⚡, then the session aged out of sight until a manual sweep found it).

## Decision

The inbox item **is** the session (keyed by UUID — no free-standing work-item object, no item without a transcript), with one thin layer of authored state on top of the always-derived activity status: a **disposition**, either _snoozed_ (`until` time) or _blocked_ (free-text note). Everything else stays derived.

The aim is inbox zero for agent sessions — where the name **Claude0** comes from. Needs You is _the inbox_: every verb (reply, snooze, block, done) is a way of getting a row out of it, and an empty Needs You means you are genuinely free. Anything that makes clearing fast and trustworthy is core; anything else is chrome.

The load-bearing rules, each a real trade-off:

- **"Done" is not a state.** Archiving (kill the pane) is the done verb and History is the done pile; "Recently done" is just the derived 24h archived window, and done toggles back from there. An authored `done` would duplicate History and rot.
- **Every disposition and done kills the pane, no keep-the-pane option.** A live pane exists only for sessions actively working. What makes this safe for the most common verb is that **a snooze wake auto-reopens the pane** (detached `claude -r`, no focus steal) — snooze means "it literally comes back." Letting snooze keep its pane was tried and reverted. Rows outlive panes; a pane-less row is reopened on demand by an explicit verb (ADR 35). This is what shrinks the window bar; an opt-out would split the model in half.
- **Nothing leaves "Needs you" by being looked at.** Only a reply (observed as the session running again), snooze/blocked, or archive dispose an item — never focus, glance, or notification tap. A `ready` session with no reply nags indefinitely; no silent decay. A notification may still quiet on focus (bell ≠ list).
- **Every live session sitting at a prompt is Needs You.** A prompt-sitter is unfinished business.
- **A snooze wake is a full attention event** — it re-enters Needs you and rides the notification tiers (push to the portkey device that set the snooze; a Mac-set snooze gets the native banner where one exists, broadcast push elsewhere). A wake that only mutates a list recreates the original forgetting.
- **Lifecycle sections are the primary axis; repo demotes to a row label.** The pain is lifecycle-shaped, not repo-shaped. Sections: Needs you (oldest-ignored first) → Running → Parked (always expanded — hiding it made snoozed work invisible in exactly the way the inbox exists to prevent) → Recently done (muted).
- **A kept-alive daemon owns wakes and is the single snapshot producer.** The status-right monitor runs only while a tmux client is attached, so a midnight wake with no terminal open would silently not fire. Renderers and verbs never write discovery state. One host owns the inbox: two daemons against two tmux servers would be two divergent inboxes.
- **One section brain for every surface.** The bridge serves sections pre-derived from the store, so the sidebar and portkey's Home (which _is_ the inbox) cannot disagree.
- **The sidebar replaces the popup TUI as the triage surface** (and, since ADR 34, the TUI is gone) — triage logic lives in one place. The inbox is an additional way to navigate, not a replacement: the tmux ⚡ prefix and `claude0 next` stay.

## Rejected

- **A free-standing work-item/task object** — first step toward a second, worse Linear; the escape hatch for idea-without-a-session is a Linear ticket that links to sessions.
- **Priority/relevance scoring** — no natural signal at 10–20 self-spawned sessions; an opaque ranking that can't be trusted forces a full rescan and is net negative. Oldest-ignored-first is the whole ordering.
- **Authored read/unread** — derived status self-updates, so the only non-derivable fact is the deferral decision, which snooze already is.
- **Transition-gated Needs You** (only sessions observed going running→ready; built and retired 2026-08-12) — it filed real decisions under a dim OPEN section.
- **A question/approval band above plain prompt-sitters** (2026-08-18 → 09-08) — a minute-old question floating over a day-old ready session read as the sidebar reordering itself under you. What kind of reply is due lives in the row glyph.
- **Re-deriving sections bridge-side from its own discovery** — two derivations drift.
- **Triage verbs in the TUI space-menu or as CLI verbs** (`claude0 snooze <fuzzy>`) — a dead surface and clutter.
- **Session content in rows** (question text, last-message gists) — the inbox stays labels-only.
- **A separate-terminal-window dashboard, nested tmux, or an out-of-tmux window** — Claude0's dependency contract is tmux + Bun only.
- **A multi-host inbox** — speculative.

## Consequences

- Restore is the only way back to a parked session, so it must always work, including relocated and deleted worktrees.
- The daemon and the sidebar's self-heal are part of the contract: a sidebar that only works until the next reboot reads as broken.

## Linked sessions (amended 2026-12-20)

Capture fork and handoff links at creation. A fork copies the parent's history and
handoff documents can disappear, so matching transcripts later is unreliable.
A fork claude0 didn't launch (Claude's in-app branch, a typed `--fork-session`) is
linked from the marker Claude writes on the records it copied, which names the
session they came from: a recorded fact, not a match.

The user's own input approves a launch (amended 2026-12-21). Typing `/handoff`
approves its receiver; a message asking for separate sessions approves up to six
`claude0 spawn` launches, each reporting back to the origin by default. Anything a
session decides on its own still waits as an offer. claude0 proves the input is the
user's; the session judges what it means, as with any other instruction.

A shared color identifies the family across inbox sections. Portkey also shows the
origin's name. Keep each row in its usual status and age order. Nesting would hide
which session needs attention. Both conversations often continue after a handoff,
so neither waits for the other. Archiving a child changes only that child.
A requested handback is a separate message, independent of archiving.

The original rules were settled by a week of daily-driving a throwaway sidebar prototype (2026-08-07 → 11); the prototype branch was not kept.
