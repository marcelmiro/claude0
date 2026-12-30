# Changed files

How portkey's changed-files surfaces, its pull requests and the sidebar's PR chip behave and where each part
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
chain (`syncTiers`) once per second behind one cache; the size in the header, the file list and
`/diff` all read that same cached answer, so they can't disagree about what changed or how
far it has travelled. `/diff` then serves one file's patch for a row the list rendered.

| Concern                                                                                                                                                                                                                                                                            | Where                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline and its fallbacks (dangling `origin/HEAD`, unborn or detached HEAD, never pushed)                                                                                                                                                                                         | `baseRef`, `syncTiers` (`core/repo-files.ts`)                                                                                                                                           |
| 1s shared cache, why it exists                                                                                                                                                                                                                                                     | `CHANGES_TTL` comment (`bridge/server.ts`)                                                                                                                                              |
| `/diff` honours only a `from`/`to` pair the cached chain published                                                                                                                                                                                                                 | comment above the tier lookup in the `/diff` route (`bridge/server.ts`)                                                                                                                 |
| Rename old path: the caller's `orig` wins, the cached list is the fallback, scoped to the tier                                                                                                                                                                                     | same route; the file list passes `orig` (`FilesView`, `files.js`)                                                                                                                       |
| Ref-to-ref tiers → `rangeDiff`; the uncommitted tier → `fileDiff` with a start-ref override (it still needs the untracked fallback and the NFD/NFC retry)                                                                                                                          | `/diff` route, `core/repo-files.ts`                                                                                                                                                     |
| PR states; how soon a new PR shows (the set is rebuilt from the transcript per request, so at once; each GitHub lookup is cached 60s, except that a stale "no PR" branch answer is never served; the phone asks again whenever a session in the list changes and every `FRESH_MS`) | `PullRequestInfo` (`src/types.ts`), `branchPullRequest` (`core/pull-request.ts`); `PR_TTL`, `prByBranch`, `prLookups` and `sessionPrs` (`bridge/server.ts`), the load effect in `pr.js` |
| Which PRs a session owns, across repos (tagged creates/edits, `gh pr create` output, worktrees edited in or pushed from; pinned once seen so cleanup can't lose them)                                                                                                              | `core/session-prs.ts` header; merged looked up once per bridge process (`landed`)                                                                                                       |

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

| Concern                                                                                                                                                                                                                                                                                                                                                                      | Where                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| The branch's size in the header (`+N −M`), beside its PR or alone when it has none; nothing on the default branch, whose uncommitted lines may be anyone's                                                                                                                                                                                                                   | `sizeOf`, `useBranchSize` (`files.js`); `PrBlock`, `PrLink` (`pr.js`)                |
| The one PR the header shows, the rest behind a count: the oldest open one, else the checkout's own once it has landed, else the last that landed when the branch changes nothing                                                                                                                                                                                             | `headPr`, `prOf` (`pr.js`)                                                           |
| The list of them in the header's menu: every open one, oldest first, in two lines, then one line each for what landed; the repo on every line once they are in several, on none otherwise; the icon's colour is what it is, words say what stands in its way. Over the changed files: the open ones, else the last that landed, the rest behind one line that opens the list | `prList`, `PrRows` (`pr.js`)                                                         |
| A session is called done only when GitHub answered for all of its PRs (`complete`) and none is open: one it couldn't look up may be                                                                                                                                                                                                                                          | `noOpenPr` (`pr.js`)                                                                 |
| File-list header says the branch's total once (summing tiers double-counts)                                                                                                                                                                                                                                                                                                  | `sizeOf` (`files.js`)                                                                |
| Per-file diff re-indented for phone width (display only)                                                                                                                                                                                                                                                                                                                     | `narrowIndent` (`shared/diff-lines.js`)                                              |
| Edit/Write/Read chips: filename bright, directory dim; they open no diff                                                                                                                                                                                                                                                                                                     | tool-chip rendering (`isEdit`, `turn.js`); ADR 1                                     |
| Sidebar PR chip and branch label: which checkout and which PR (the chip keeps the session's last PR after its worktree's cleanup; the label goes back to the pane's branch), refresh budget (≤5 rows/tick, 60s)                                                                                                                                                              | comment above the PR refresh in `core/inbox-discovery.ts`, `core/edit-dir.ts` header |
| Sidebar chip colors (`#N`; open white, draft dim, merged purple, closed red)                                                                                                                                                                                                                                                                                                 | `PR_CHIP_COLOR` (`sidebar/rows.ts`)                                                  |
