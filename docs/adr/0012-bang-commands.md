# 12. Portkey `!` bash commands: one folded turn, a composer bash mode, and a shell-mode send guard

Date: 2026-07-31
Status: accepted; amended 2026-08-05 (a `!` paste into an empty composer enters bash mode); amended 2026-12-06 (a typed shell draft is stashed with Ctrl+S, or cut when the phone sends its "use" copy; refused only over a held stash); amended 2026-12-18 (a `!` typed as the first character of a non-empty draft enters bash mode; the flip no longer remounts the textarea, so autocorrect turns off only from the next focus)

How bangs are recorded, parsed, rendered and typed: [docs/bang-commands.md](../bang-commands.md).

## Context

A `!cmd` sent from the phone worked: the send path's keystroke burst reliably puts the pane
in shell mode. Everything around it was wrong, though:

- The transcript showed two raw-tag user bubbles (`<bash-input>…`, `<bash-stdout>…`).
- The optimistic bubble never retired, because its text `!ls` matches neither record. That
  left duplicate bubbles and a permanent 2.5s poll.
- The composer gave no signal that a leading `!` runs as bash, and iOS autocorrect mangled
  the command while it was being typed.

Live panes (CC ~2.1.230) showed three more facts that shape the design:

- Claude's `/rewind` picker lists bangs as checkpoints and leaves slash-command turns out.
- A pasted `!cmd` doesn't enter shell mode in the terminal; only typing does.
- A queued bang leaves the prompt in shell mode, where the next plain text typed runs as
  bash.

## Decision

- **Fold the record pair into one turn.** A command and its output render as one terminal
  turn. A `!` send's optimistic echo renders the same way and retires against that turn.
- **Bash turns are rewind checkpoints; slash-command turns are not.** The asymmetry is
  deliberate: it mirrors Claude's own picker. Counting turns any other way lands the rewind
  on the wrong checkpoint.
- **Composer bash mode enters on a `!` opening the draft: typed as its first character, or
  pasted into an empty composer.** The mode is the only "this will execute" signal on the
  phone, and it sets autocorrect and spellcheck off on the field. Typing `!` in front of a pasted command is
  the same intent as typing it first. A `!` typed anywhere else, or pasted into existing
  text, never flips it, so a copied snippet containing `!` keeps its meaning.
- **The flip restyles the focused textarea in place; it never moves focus.** iOS reads
  autocorrect only when a field gains focus, so a command typed right after the flip can
  still be autocorrected until the keyboard next opens. A pasted command, the common case,
  is unaffected. Moving focus to a fresh autocorrect-off field instead made iPadOS drop
  and re-raise the keyboard twice per flip, about two seconds of the page jumping by the
  keyboard's height.
- **Sends guard against a lingering shell prompt as their own step.** The `❯`-keyed draft
  guard can't see shell mode, so a plain message would be typed into a prompt that runs it
  as bash. An empty shell prompt (the queued-bang leftover, including one our own send
  created) is cleared and re-verified before sending. A shell prompt holding text is stashed
  with Ctrl+S, which also leaves shell mode (lab, 2.1.337), like any Mac draft — or cut, when
  the message is portkey's "use" copy of it, so the command can't pop back to run twice. Over
  a held stash, which Ctrl+S would destroy, any other shell draft refuses `stash-occupied`.

## Consequences

- A command being typed at the Mac's shell prompt is stashed by a phone send and comes back
  with Ctrl+S at the desk; one the phone sent as its own copy is cut (C-y recovers it).
- The thread's checkpoint count is tied to Claude's picker. If the picker's listing rules
  change, rewind's `upCount` has to change with them.

## Rejected

- **Rendering the records raw, or dropping them.** Raw tags read as noise, and dropping them
  makes a phone-sent command look lost (the same reasoning as for slash-command turns).
- **A passive tint instead of a real composer mode.** It's too subtle on-device.
- **Remounting the textarea on each flip so autocorrect is off at once.** It was the
  original design (with a hidden input holding focus across the swap). A viewport trace on
  iPadOS showed the keyboard dropping and re-raising twice per flip.
- **Entering bash mode on a mid-draft paste or a restored draft.** The `!` there is content,
  not a command prefix. Paste into an *empty* composer was also rejected at first ("the send
  string is identical either way"), then reversed: the visual signal is a real gain.
- **Clearing and restoring shell-mode drafts like ordinary drafts.** Unverified at the time,
  so sends aborted instead. Lab-verified on 2.1.337 (2026-12-06): Ctrl+S stashes a shell
  draft and the pop restores it in shell mode, so sends now stash it.
