# 9. Interrupts mirror the TUI: revert restores to the composer, keeps stay in the thread

Date: 2026-07-24
Status: accepted; amended 2026-09-30 (drafts ride Claude's Ctrl+S stash); amended 2026-11-18 (a message carrying the whole draft cuts it); amended 2026-12-06 (a phone send leaves the draft stashed, not back in the box; only a draft the phone used is cut; a draft over a held stash is cut, never stashed); amended 2026-12-20 (the next message send cuts a held stash, unless the cut can't take it whole); amended 2026-12-23 (the bridge says whether a turn was reverted; the phone no longer infers it from the thread); amended 2026-12-27 (text in Claude's own box is cut, never kept: prompts are written in Portkey); amended 2027-01-01 (the bridge remembers a message taken back, for every device)

How the bridge drives the input box — the interrupt table, pre-flight, the
`killInput` walk, and the widgets that steal keystrokes — is in
[docs/pane-input.md](../pane-input.md).

## Context

Stopping a just-sent message from the phone (double-tap Stop → bridge sends Escape) left
the user with nothing: the message vanished from the portkey thread and the composer was
empty, so "stop to improve the message" meant retyping it. Early fixes guessed at what
Claude Code does on interrupt and hid/restored the wrong cases. The behavior was then
pinned down by driving live claude panes through timed interrupts (haiku / sonnet /
fable, ~20 runs), capturing the pane and diffing the JSONL after each.

Escape **reverts** a turn (text back into the input box, the prompt left as a childless
bare leaf in the JSONL) only when no API bytes had arrived and the input was empty;
otherwise it **keeps** it (message plus an interrupt marker). The revert is why phone
stops "lost" the message: the text was parked in the **Mac's** input box, invisible from
the phone. And it is self-defeating: the parked text occupies the input, so every later
stop becomes a keep — which is why the same gesture seemed to behave randomly.

## Decision

Portkey mirrors the TUI exactly. The bridge decides what the Escape did from the JSONL
signature together with Claude's own status and input box, and answers the Stop with it. The signature alone
isn't enough: until a first answer's first block ends, a turn still being written is a bare
leaf too, and a phone that took it for a revert typed the pane clear behind the Escape, which
made Claude miss the Escape.

- **Bare leaf, with Claude idle or the prompt back in its box** (revert): if it is the message this phone sent last, the client
  prefills the composer with it as it was sent and POSTs `/sessions/:id/clear-input`, so the pane
  copy is removed too. The bridge then ends the thread before that message, as it does after a
  rewind, for as long as the Claude that dropped it runs. Until 2027-01-01 only the open page knew,
  so the message came back on a reload, on another device, or (a rewind) on opening the session again. The
  composer is focused inside the Stop tap's gesture handler — iOS raises the keyboard
  only for a gesture-driven focus, and the bridge's answer comes too late to
  qualify; the prefill then lands in the already-focused box.
- **Any marker shape** (keep): the message stays in the thread with the interrupt line,
  exactly like the Mac. No restore, no hide.

Two send-path rules fall out of the lab findings:

- **A send never types over what is in the box.** It is cut first, and so it is for a model
  switch and a rewind; if it can't be cut, they refuse (`draft-clear-failed`) rather than
  splice their text into the remnant. Until 2026-12-27 a draft typed at the Mac was set aside
  with Claude's Ctrl+S and blocked a rewind. That protected writing prompts in the terminal,
  which nobody does any more; Ctrl+Y there still brings a cut back.
- **Clear-on-revert.** After a confirmed revert-restore the pane input is cleared.
  Without this, the parked text flips every future pre-stream interrupt to a keep and
  feeds the draft guard a phantom draft forever.

## Rejected alternatives

- **Persisted client-side hiding (localStorage) of interrupted prompts** — curates the
  thread per device, resurrects on other devices, and accumulates dead entries. Replaced
  by mirroring: portkey renders the branch the bridge serves, and the bridge knows what was
  taken back.
- **Derivable "hide any unanswered prompt followed by an interrupt marker" rule** —
  hid messages the Mac TUI shows (marker = keep, not revert). Diverges from the TUI on
  every kept interrupt, including retroactively across old conversations.
- **Revert detection on the phone, from the thread alone** (the decision until 2026-12-23) —
  the thread can't tell a revert from a first answer still being written, and a Stop in that
  window didn't stop Claude. The hand-back itself stays on the phone: only it knows which
  message it sent, and exactly as typed.
