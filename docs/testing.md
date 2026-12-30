# Tests

## What goes where

- **`src/e2e/sessions.test.ts`**: a session's life from the phone's requests: sending, stopping,
  answering, rewinding, archiving, restoring. The real bridge, hooks and tmux run in a throwaway home
  (`src/e2e/sandbox.ts`); only Claude is a stand-in (`src/e2e/fake-claude.ts`).
- **`src/e2e/phone.test.ts`**: Portkey's main screens in a headless Chrome that taps them as a thumb
  would (`src/e2e/phone-browser.ts`, which `bun run shoot` shares). It needs Chrome or Chromium on PATH
  or `CHROME` set, and fails without one. Dictation speaks into Chrome's fake microphone, and the test
  answers for the host (`answerFor`), since the real answers come from OpenAI.
- **`src/e2e/wide.test.ts`**: the same screens with the list beside the conversation, on an iPad by touch and on a Mac by
  mouse and keyboard.
- **`src/e2e/devices.test.ts`**: what sync promises (docs/sync.md), in the same Chrome: two devices on one session, a
  device back from a sleep, the bridge restarting under an open page, a message whose session was left before it landed.
- **`src/e2e/app-shell.test.ts`**: the installed app's saved copy, in the same Chrome: taking an update, and
  opening with the host unreachable. Its bridge serves canned sessions from a copy of the source, not as a dev
  bridge, whose worker saves nothing.
- **`src/e2e/sidebar.test.ts`**: the inbox sidebar as a person at the terminal uses it. The real daemon
  draws it, and keys, clicks and the wheel go through a real tmux client, which runs in a pane of a second
  tmux server (`src/e2e/desk.ts`). The sidebar is read from its own pane, a popup off that client's screen.
- **Unit tests** sit beside their module. They hold what a journey can't show cheaply: parsing and its odd
  inputs, pinned captures of Claude Code, tmux and iOS (`test/fixtures/`), races, refusals.

A new behaviour a person can see starts as a scenario; a new edge case of a pure function as one more
case of its unit test. A test that would fail only when the code is rewritten, not when it is wrong, has
no place here.

`bun run test` gives them a network holding only loopback (`scripts/test.ts`), so nothing they start can reach
the internet, the tailnet or the installed bridge. A bare `bun test` runs on the host's network, where Chrome
drops its connections (`ERR_NETWORK_CHANGED`) each time a container starts or stops.

## The stand-in Claude

`c0 dev up --stand-in` runs it outside the tests. It draws the screens, takes the keys, runs the hooks and writes the files that the scenarios touch, and
no more. `bun run test:claude` runs the same `sessions.test.ts` against the installed Claude, on a small
model, in the same throwaway home; one test there compares the version the stand-in draws with the
installed one. Run it after a Claude Code update, and when a scenario or the stand-in changes.

When the two disagree, look at the real screen first (`capture-pane`), then correct the stand-in to
match it, and the code if it misread it. Never loosen the scenario to let the stand-in pass.

Prompts must be ones a real model follows to the letter ("Reply with just: WORD"), and a new kind needs
a rule in the stand-in's `answer`. The stand-in takes a second to answer, as the quickest real reply
does: after a send the phone waits to see the turn run (`setStatusOverlay`, `data.js`).

## Writing a scenario

- Each one opens its own session (`box.open()`), so they run side by side. A sidebar scenario has a whole
  desk to itself, since the sidebar lists every session. `lanes` caps how many phones and desks run at once,
  and closes a scenario's pages when it ends (`scenario-end.ts`): one left open goes on drawing.
- A sidebar key pressed before the last one has shown is a guess: wait for the row or the bottom line it
  changes (`desk.selects`, `desk.sees`) before the next.
- Wait for a state (`s.sees`, `s.says`, `s.idle`, `until`), never for a time.
- `box.watch()` counts as a phone on screen: from then on hooks hold questions and permission prompts for
  it. That is why `sessions.test.ts` has two sandboxes.
