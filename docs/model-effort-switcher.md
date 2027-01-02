# Model/effort switcher

How portkey's `Model · Effort` picker reads and changes a session's model and reasoning
effort. Decision: [ADR 4](adr/0004-model-effort-switcher-scope.md). Code:
`core/model-effort.ts` (`MODEL_ARGS`, `EFFORT_ARGS`, `parseStatusline`, `stepModelEffort`,
`setSessionModelEffort`, `commandConfirmation`), `bridge/public/session-menu.js` (the menu's model page), `bridge/public/sheets.js` (`configLabel`). Mechanics are guarded by
`src/e2e/sessions.test.ts` ([testing](testing.md)).

## The menu page

- One `Model and effort` page: model options as rows, named by version (aliases only: `opus[1m]`,
  `fable`, `sonnet`, `haiku`; `default` runs the current Opus too, so it has no row), effort as one sliding scale. `/model` and `/effort` in the composer
  both open it. One tap applies one change and the page stays; a pick by key closes it. The config route
  (`POST /sessions/:id/config`) takes a single field per request.
- The ⋯ session menu has a "Model and effort" row with the current values at its right (`Opus 5.6 · High`). It renders only for the open conversation with a live pane, because the values
  come with the loaded transcript, and not while Claude waits for an answer, when it takes no command. An unparsed value is left out.
- Ultracode is a switch beside the effort level since 2.1.358, on for this session only. `/effort
ultracode` turns it on; only the slider at the Mac (`/effort`, then Tab) turns it off, and the
  menu doesn't show whether it is on.
- One note at its foot says what isn't visible: both also become the default for new sessions, except
  Ultracode, and a model switch re-reads the whole conversation on Claude's next step.

## Reading the current values (`parseStatusline`)

- Current _effort_ depends on the user's `~/.claude/statusline.sh` rendering
  `.effort.level` as the final word of some `•`-delimited segment, bare or parenthesized
  (`• Opus 5.5 (high)`).
- A statusline that doesn't show the model or effort, such as one a narrow pane cuts off at "…",
  leaves it to the newest tool or Stop event in the hook log (`stepModelEffort`; 2.1.358). That one
  knows a `/model` or `/effort` only from Claude's next step, so the statusline comes first.
- Token-scan rules and Opus version mapping (the current Opus marks the `opus[1m]` row; an
  older Opus keeps its full id and marks none): `parseStatusline`'s docblock.
- Family aliases are version-free, so a version bump is one edit in `shared/models.js`: the
  menu's label, or for Opus `CURRENT_OPUS`, which also decides which Opus marks the row.

## Applying a change (`setSessionModelEffort`)

- Sends the arg-form command (`/model opus[1m]`, `/effort high`) through the guarded send
  path ([docs/pane-input.md](pane-input.md)); text left in the box is cut first.
- **Scope, as Claude implements it** (lab, 2.1.284–2.1.286): `/model <arg>` saves the arg
  **verbatim** as the new-session default (`/model default` removes the key); `/effort`
  saves per model under `modelSettings.<model id>.effortLevel` in `~/.claude/settings.json`,
  and a model switch inside a running session keeps the session's effort. The `/model`
  picker's `s` (this session only) has no arg form.
- **Switch confirm.** On a warm cache (always, mid-turn) `/model x` opens "Switch model? …
  the full history gets re-read". When its cursor sits on "Yes, switch to …" the switcher
  presses Enter, as Claude's own Alt+P picker switches without asking. Any other dialog
  returns `{ok, dialog: true}` and the phone shows it as a dialog card
  ([ADR 31](adr/0031-dialogs-covering-the-input-box.md)).
- **Mid-turn**, `/model` and `/effort` run at once (unlike `/rewind`, which queues) and
  apply from Claude's next API call in the same turn (2.1.284, checked against the model
  and effort recorded on each assistant message).

## Reading the confirmation

`commandConfirmation` and `extractConfirmation` hold the rules (the line must sit under
this command's newest echo; mid-turn it's a ~7s toast above the box that must not already
have been up; wrapped continuation rows). One user-visible consequence: re-applying the
value just applied, mid-turn within ~7s, reports `no-confirm` (identical toast text)
though Claude applied it.
