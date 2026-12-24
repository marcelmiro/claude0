# Changed files

How portkey's changed-files surfaces, its PR card and the sidebar's PR chip behave and where each part
lives; the named docblocks carry the implementation detail. Decisions:
[ADR 1](adr/0001-changed-files-is-a-glance-surface.md) (glance, not review),
[ADR 2](adr/0002-changed-files-baseline.md) (merge-base baseline),
[ADR 11](adr/0011-pushed-vs-unpushed-is-a-tier-chain.md) (pushed/unpushed tier chain),
[ADR 5](adr/0005-link-out-to-the-pull-request.md) (PR link). Code: `core/repo-files.ts`,
`core/pull-request.ts`, `core/session-prs.ts`, `core/edit-dir.ts`, `shared/diff-lines.js`, the `/changes`, `/diff`
and `/sessions/:id/pr` routes in `bridge/server.ts`. Git pathspec and revspec rules:
CLAUDE.md gotchas.

## Flow

`/changes` computes the baseline (`baseRef`), the flat list (`changedFiles`) and the tier
chain (`syncTiers`) once per second behind one cache; the thread card, the file list and
`/diff` all read that same cached answer, so they can't disagree about what changed or how
far it has travelled. `/diff` then serves one file's patch for a row the list rendered.

| Concern                                                                                                                                                                                                                                                           | Where                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline and its fallbacks (dangling `origin/HEAD`, unborn or detached HEAD, never pushed)                                                                                                                                                                        | `baseRef`, `syncTiers` (`core/repo-files.ts`)                                                                                                                                             |
| 1s shared cache, why it exists                                                                                                                                                                                                                                    | `CHANGES_TTL` comment (`bridge/server.ts`)                                                                                                                                                |
| `/diff` honours only a `from`/`to` pair the cached chain published                                                                                                                                                                                                | comment above the tier lookup in the `/diff` route (`bridge/server.ts`)                                                                                                                   |
| Rename old path: the caller's `orig` wins, the cached list is the fallback, scoped to the tier                                                                                                                                                                    | same route; the file list passes `orig` (`FilesView`, `files.js`)                                                                                                                         |
| Ref-to-ref tiers → `rangeDiff`; the uncommitted tier → `fileDiff` with a start-ref override (it still needs the untracked fallback and the NFD/NFC retry)                                                                                                         | `/diff` route, `core/repo-files.ts`                                                                                                                                                       |
| `● N not pushed` is the distinct union of the two un-landed tiers                                                                                                                                                                                                 | `syncTiers` (`unpushedCount`), `syncChip` (`files.js`)                                                                                                                                    |
| PR states, failing checks; how soon a new PR shows (the set is rebuilt from the transcript per request, so at once; each GitHub lookup is cached 60s, except that a stale "no PR" branch answer is never served; the phone refetches on each transcript revision) | `PullRequestInfo` (`src/types.ts`), `branchPullRequest` (`core/pull-request.ts`); `PR_TTL`, `prByBranch`, `prLookups` and `sessionPrs` (`bridge/server.ts`), `useSessionPrs` (`files.js`) |
| Which PRs a session owns, across repos (tagged creates/edits, `gh pr create` output, worktrees edited in or pushed from; pinned once seen so cleanup can't lose them)                                                                                             | `core/session-prs.ts` header; merged looked up once per bridge process (`landed`)                                                                                                         |

**Untracked files are counted in-process** (`untrackedNumstat`), one streamed read at a time.
A `git diff --no-index` per file once turned a 9,222-file generated-output worktree into
9,222 concurrent shells, and on Bun 1.4.0 each `Bun.$` retained ~160 KB of native memory for
the life of the process — that grew the bridge to 24 GB. Keep it subprocess-free.
Consequence: a `.gitattributes` `-diff` rule is not honored for untracked files.

**What renders nothing.** `none` means detached HEAD, no or non-GitHub `origin`, the
default branch, or a failed `gh` lookup (missing, network down, auth). Only `gh`'s own "no
pull requests found" falls through to `no-pr` (pushed) or `local-only` (never pushed). A PR
`gh` can't resolve is left out of the session's set: a line may be missing, never wrong.

**Known gap.** A worktree's PR is pinned when the bridge first resolves the set while the
worktree still exists (a phone view). A PR opened untagged, with its URL cut from the output
(`gh pr create … | tail -2`), and cleaned up between two views is lost — only ever a merged
line on the files list, never an open PR.

## Rendering

| Concern                                                                                                                                                                                                                                                                 | Where                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Thread strip: totals only, no file preview, ONE action (open the list)                                                                                                                                                                                                  | comment above the strip component (`files.js`)                                       |
| PR card under the strip: its own card (a miss between lines lands on nothing), open PRs only, the measured branch's first; once nothing is open, the merged line on the same card — unless a lookup failed (`complete: false`), since an open PR may be the one missing | `PrCard` (`files.js`), `.pr-card` (`index.html`)                                     |
| PR line: `[repo] #N title… status` — the repo on every line once any shown line is outside the session's repo, on none otherwise; the number's colour is the state, a word only for failing / changes requested / draft / closed / merged                               | `PrLine`, `prStatus` (`files.js`)                                                    |
| Strip styled as an unfilled, full-width bordered box, so it can't read as an assistant bubble                                                                                                                                                                           | `.changes-card` (`index.html`)                                                       |
| The strip is the detail screen's only branch label: the branch heads it (namespace dropped, base shown only when it isn't main: `stripBaseline`; the file list's header keeps the full baseline), and with no changed files it stays as the branch plus "No changes"    | `ChangesCard` (`files.js`)                                                           |
| On the default branch the strip counts untracked files apart ("N untracked", flagged `untracked` by `changedFiles`), its "not pushed" count included; feature branches count them as work (ADR 2)                                                                       | `ChangesCard` (`files.js`), `core/repo-files.ts`                                     |
| File-list header states the baseline and no total (summing tiers double-counts)                                                                                                                                                                                         | comment in the list header (`FilesView`, `files.js`)                                 |
| Top of the list: the measured branch's `local-only` / `no-pr` row, then every PR line, open before landed                                                                                                                                                               | `ListPrs` (`files.js`)                                                               |
| Per-file diff re-indented for phone width (display only)                                                                                                                                                                                                                | `narrowIndent` (`shared/diff-lines.js`)                                              |
| Edit/Write/Read chips: filename bright, directory dim; they open no diff                                                                                                                                                                                                | tool-chip rendering (`isEdit`, `turn.js`); ADR 1                                     |
| Sidebar PR chip and branch label: which checkout and which PR (the chip keeps the session's last PR after its worktree's cleanup; the label goes back to the pane's branch), refresh budget (≤5 rows/tick, 60s)                                                         | comment above the PR refresh in `core/inbox-discovery.ts`, `core/edit-dir.ts` header |
| Sidebar chip colors (`#N`; open white, draft dim, merged purple, closed red)                                                                                                                                                                                            | `PR_CHIP_COLOR` (`sidebar/rows.ts`)                                                  |
