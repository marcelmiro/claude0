# Session naming

How AI session names are generated, refreshed and resolved. Decision:
[ADR 28](adr/0028-ai-only-session-naming.md). Code: `core/names.ts`, `src/monitor.ts`, the
bridge's naming loop.

## Cache

`~/.config/claude0/names.json` v6: `names`, `sources` (the `lastPrompt || summary ||
firstPrompt` each name was generated from), optional `sizes` (transcript bytes at naming
time). Written only through `updateNameCache` ([shared-files](shared-files.md)), pruned of dead-transcript entries past ~500 entries. Two forms:
the stored **title form** ("Fix Auth", `normalizeName`, ≤30 chars) and the derived **slug
form** (`fix-auth`, `slugify` + `ABBREV`, ≤24 chars, a trailing number kept through the
cut), used only on tmux windows, where `reverseNameMap` resolves panes back to session ids.

## Generation (`generateAIName`)

- `claude -p --model haiku` from a **neutral cwd** (the caller's cwd loads that repo's
  workspace context and biases names toward it), with no tools, MCP servers or skills (given
  tools, haiku answered prompts that mention a file by asking permission to read it).
- **Inputs**, in prompt order (`buildNamingPrompt`, `core/names.ts`): plan title, branch,
  session intent (the latest compaction summary's "Primary Request and Intent"), first user
  message, first substantive assistant reply, summary, up to three mid-session messages,
  last user message, last assistant reply, then — on monitor/bridge renames — the current
  name as an anchor and up to 8 sibling names from the same repo. Extras are read lazily at
  naming time (`readNamingExtras`), never on discovery sweeps.
- **Branch comes from the transcript** (the mode of the session's own `gitBranch` entries,
  `scanTranscriptForNaming`, ignoring main/master): `git branch` in a base checkout shared
  by several agents returns whoever checked out last.
- **Noise filters**: only what a person typed is sampled (`humanInput`,
  `core/human-input.ts`), so relays and skill scaffolding never are; mid-session samples also
  skip answer keys and terse commands (`isNamingNoise`).
- **Prompt rules** (`buildNamingPrompt`): name the subject of the work, never the
  interaction mode; name the umbrella goal, never a sub-fix, side thread or opening
  question the session outgrew; delivery-phase activity (review, triage, merge, cleanup)
  is never the subject; prefer intent over branch where they disagree; keep the anchor
  verbatim unless the overall subject changed.
- **Best of three**: `NAME_SAMPLES` concurrent draws, consensus by `pickConsensusName`.
- **Output filters**: refusal-shaped output is salvaged (one opener stripped, clamped to 4
  words); hard refusals never are. The stdout error filter matches only the CLI's error
  phrases — single words like `credit` once discarded every draw for a session about
  credits.

## Refresh

- **Drift**: only the bridge renames (`maybeGenerateNames`); the monitor names sessions that
  have no name yet. It regenerates when the session's latest prompt or summary diverges from the
  stored source (`getLatestUserPrompt` reads it; its docblock covers the fork case).
- **Re-baseline**: a session whose transcript has doubled since naming
  (`shouldRebaseline`, from `sizes`) renames with the anchor withheld. An absent baseline
  keeps the anchor until the next rename records one.
- **Cooldowns** (`naming-skip/` markers, shared by monitor and bridge): renames back off 5
  minutes; never-named sessions retry after ~60s.
- **Timeouts**: haiku draws take 5–35s even for small prompts. The bridge's
  fire-and-forget loop gives 60s; the monitor keeps 15s because it force-exits 20s after it
  starts. The naming lock (`takeNamingLock`) is freed by the kernel when its holder dies, so no
  budget has to outlast it.

## Forks

Every fork claude0 opens (`openFork`, behind portkey's fork and the sidebar's `f`) copies
the parent's name onto the fork before launching it (`seedForkName` → `inheritName`).
Collisions resolve by naming order (`disambiguateNames`): a newcomer takes " 2", an
existing session is never renamed under you. The monitor, sidebar and bridge all run it.

## Resolution

Every consumer resolves via `getSessionName()`. Push labels use the title form
(`{repo} · {Title}`, `pushLabel`), falling back to un-slugging the window name only for
unresolved sessions; the macOS banner shows the name or, failing that, the raw window
slug. Portkey titles through one `listTitle` chain
(`name || label || summary || branch || id[:8]`). Unnamed sessions title on a first-prompt
snippet (bridge label + sidebar row); tmux stays repo-only until the name lands.

## Claude Code title

Claude Code names each session on its own (`<dir>-<hex>` until a `/rename`), and that name
is what agents see in `ListAgents` and address with `SendMessage` — a session UUID is not an
address. The daemon's discovery pass ends with `syncClaudeTitles` (`core/claude-title.ts`),
which writes the row's name (" 2" suffix included) into the session's
`~/.claude/sessions/<pid>.json` `name`, as Claude's own /rename does (`nameSource: "user"`,
`nameSince`). Facts (Claude Code 2.1.333, lab-verified):

- `ListAgents` and `SendMessage` read that file, and Claude's own status writes keep the
  name. Status and `updatedAt` are carried over unchanged, so a write never reads as a turn
  (no transition, no ⚡). A file written in the last 2s is skipped, being mid-burst.
- Claude also holds the name in memory: its prompt-box title and what the session reports
  as its own name keep the old one, and a resume writes the in-memory name back. So every
  claude0 resume passes `-n <name>` (`nameArg`, from `claude-titles/<id>`, the name last
  synced); `-n` writes title records with no context injection. A resume claude0 didn't
  launch is corrected on the next pass.
- Typing `/rename` was the first approach and is out: it shows in the pane and the
  transcript, puts an `isMeta` reminder ("The user named this session …") in the model's
  context, and flashes `running` through native and the scraper (false turn-complete, ⚡,
  un-parked rows).
- A name set with `/rename` by hand is overwritten on the next pass.

Every write appends a line to `~/.config/claude0/claude-title.log` (rotates at 256 KB):
session id, Claude's name before, the new name, `ok` or the error. The same session
recurring there means Claude is reverting the name.

## Failure log

When every draw fails, one line goes to `~/.config/claude0/naming.log` (rotates to
`naming.log.1` past 256 KB): timestamp, pid, session id, then each draw's reason —
`timeout Nms`, `exit N <stderr, else stdout>`, `error output <stdout>`,
`refusal <stdout>`, `empty after normalize`, or `spawn <err>`. Successes and partial
failures write nothing, so it is not a failure rate. Start here when a session stays
unnamed. A usage limit surfaces as `exit 1 "You've hit your weekly limit · resets …"`; the
60s unnamed retry names the session after reset.

## Evaluating a naming change

Ad-hoc judging is noise: the same name on the same transcript drew different verdicts from
different judges. Measure a prompt or input change this way (the 2026-09-10 harness and
rubric weren't committed, so rebuild them):

1. Draw a seeded, size-stratified sample of real sessions and split it into a dev set (tune
   against it) and a holdout (judge it once, at the end).
2. Judge each name blind against its transcript with a written rubric that fixes the
   GOOD/OK/BAD boundaries and forbids downgrading for style, an omitted delivery phase, or
   a synonym.
3. Compare against the last baseline: holdout 14 GOOD / 5 OK / 1 BAD (20 sessions).

Known limits, measured — don't expect a prompt tweak to fix them:

- **Altitude on multi-session projects.** A session covering one increment of a long
  program drifts toward the program's name, and vice versa. Two prompt rewrites aimed at it
  were net-neutral.
- **Multi-topic transcripts have no stable name.** Identical inputs on a 24 MB session
  returned three different answers; the anchor is what stops the churn once a reasonable
  name lands.
