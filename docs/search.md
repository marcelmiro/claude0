# Search

How search finds a session from what you remember of it. One engine, two callers: the sidebar's
`/` mode (through `claude0 search-worker`, [inbox](inbox.md)) and portkey's search
(`/history` on the bridge). Decision: [ADR 36](adr/0036-search-matches-prose-through-an-fts5-index.md).
Code: `core/search.ts` (the sessions), `core/search-words.ts` (matching), `core/search-rank.ts`
(ranking), `core/search-index.ts` (the index).

## Two sources per query

- **Entries** (`loadAllSessions`): one per session, with name, first prompt, branch and repo, plus
  the last turn's time and last reply. They come from both ends of the transcript, read again only
  when the file changed. Callers keep them for 15s.
- **The index** (`~/.config/claude0/search.db`): SQLite FTS5 over conversation prose — user
  prompts, queued prompts and assistant text, by `recordProse` (`core/transcript.ts`), the
  same visibility rules as the transcript view — in passages of 2,000 characters. Tool inputs and
  outputs, thinking, commands, `!` bash, teammate deliveries, compaction summaries and interrupt
  markers are left out.

**Sessions a program started are in neither**: a `claude -p` run, or one another T3 Code thread's
agent opened (`startedByProgram`, `core/human-input.ts`). On the host on 2026-12-28 they were 721
of 1,237. Both the entries and the index ask that one function about the session's own records, so a
fork you make of an agent's session is yours. Their entries stay in `SessionSearch.all`, which
answers `/history?id=` and a restore by id. A print run you later resume by hand stays hidden.

## What a word matches

Best first (`waysFor`), always from the start of a word: `how` is not in "shows".

| Match             | Worth | Notes                                                                                                                                                     |
| ----------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the word          | 1     | Punctuation splits it into a phrase: `TF-1639` is `"tf 1639"`, and `tf1639` finds it too                                                                  |
| an inflection     | 0.65  | `stem`: "renaming" for `rename`                                                                                                                           |
| what it starts    | 0.4   | Every keystroke is a half-typed word. A last part of one character matches whole, so `gpt-4` isn't "gpt-45"                                               |
| a one-letter typo | 0.5   | Only when no session has the word or anything it starts, from 4 letters, and never with a digit in it: a wrong ticket number must not show another ticket |

The index keeps words as written. FTS5's Porter tokenizer would store stems, and a half-typed
"notificat" is no prefix of the stem "notif".

## Ranking

For word _w_ in session _s_ (`buildSearch`):

```text
amount = Σ field weight × worth / length norm      name 6, first prompt 4, branch 2, repo 2
       + 0.3 × Σ its passages' worth / length norm
idf    = ln(1 + (N − df + 0.5) / (df + 0.5))       df = Σ over sessions of the best worth
score  = (Σ idf × 2.2 amount / (1.2 + amount) + best passage's Σ idf × worth)
         × (1 + 0.1 × 2^(−age / 30 days))
```

- **A missing word lowers a session, it doesn't hide it.** One that matches under 30% of the weight
  the best one does is dropped, so the counts mean something.
- **Length norm** (0.75 of it for the conversation, 0.5 for name and prompt) matters most: a word in a
  long conversation says little.
- **The best passage's bonus**, for two words or more, puts sessions first where the words meet.
- **Filler words** need no list: idf leaves them almost nothing.
- **Recency** is a nudge. At 30% it cost 9 points of first places.
- **A repo's name alone** lists that repo's sessions, newest first, then those that mention it. With
  other words it is one more word. `repo:<name>` keeps only repos that start with it.

**Changing a constant.** They were picked on 177 queries for 59 real sessions and checked on 165 for
55 others, all written by agents from a digest of each session (2026-12-28). Right session first, in
the first ten: 68% and 96% on the second set, against 54% and 82% for the tiers before. The sets hold private
conversations, so they are not in the repo: build them again rather than tune by eye.
`search-rank.test.ts` holds one case per rule.

### What was opened

Opening a result logs one `search-open:` line with the query, the result's rank and how many matched:
the phone's in the bridge's journal (through the [network trace](portkey.md#network-trace)), the
sidebar's in the daemon's. It is the only record of real relevance. The sessions Portkey lists by name
above the results, before those are in, log none: the index didn't rank them.

```sh
journalctl --user -u claude0-bridge -u claude0-daemon -o cat | grep search-open:
```

## What a row shows

The matcher that ranks also cuts the row's text (`SearchMatch`), so what is listed, what is lit and
where the thread opens agree. A row shows the passage holding the most of the query, cut from
about 12 characters before the match with the most of the query in view: a phone row fits about 45. Matched words in the name are lit
too. The branch replaces the passage when a query word is nowhere else on the row.

## Opening a result

History keeps the results, query, repo filter and scroll position while the thread is open.
`searchJump` carries the row's passage until Back or a session switch. Viewing a failed send in
another session keeps the result for the return trip. Back returns to the results even for a live or
newly restored session.

The index covers the whole file, including branches a rewind left behind. Once the full active
branch is available, `resolveSearchHit` in `search-jump.js` looks for the passage's first lit word, as
the conversation has it, and compares the text around it with the visible prose in each turn. A
missing passage, or a match in the name or branch alone, opens the thread without a highlight.
`Detail` includes the matching exchange in its window and `Thread` reveals the prompt or folded work
as needed. Highlighting runs on rendered text, so a match inside a hidden Markdown link destination
can mark the reply but has no inline word.

For distant hits, `Detail` renders two windows, one at the match and one at the live end.
They meet as the reader approaches the gap from either side. Window edges fall on exchange
boundaries. The round buttons at the thread's lower right jump between them without rendering the intervening
turns: down to the end as in any thread, and a magnifier back to the match, there while it is off screen.

The sidebar's preview seeds its find with each result's lit words, not the query: a typo isn't in the
conversation to be found.

## Writing the index

The daemon spawns `claude0 daemon --index-once` every 30s (10 ticks), never two at once and
never awaited, so a long pass can't delay discovery. Each pass (`indexOnce`):

1. Globs `~/.claude/projects/*/*.jsonl` and compares each file with its `files` row (inode,
   offset, size). New bytes are read from the stored **byte** offset; a line counts only once
   its newline is on disk, and the offset moves to just past it (`readProse`).
2. A file whose inode changed (`recover.ts` renames a newer transcript over the base copy) or
   that shrank is re-indexed from 0. A file the glob no longer returns loses its rows.
3. Records stamped with another session's id are skipped: a fork starts with a byte copy of
   its parent's records ([ADR 25](adr/0025-fork-transcript-seeding.md)), and the parent's file
   already holds that prose. A session spanning several project dirs
   ([ADR 29](adr/0029-transcripts-span-project-dirs.md)) contributes each file.
4. Prose is appended to the file's last passage until it holds 2,000 characters, then a new one
   starts; `prose_rows` maps passages to file and session.
5. The first record that says a program started the session drops what the index had of the file, and
   later passes skip it (`files.automated`).
6. Commits every 100 files, so a killed pass resumes from the last commit.

Changing the schema or the extraction rules means bumping `SCHEMA_VERSION`: the writer
deletes the file and the next pass rebuilds it. A file that isn't a database is rebuilt the
same way, and a missing `~/.claude/projects` is an empty corpus, not a failed pass. The first build reports `progress` in `meta`;
the sidebar shows it as `indexing N%`.

Measured on the host (2026-12-28): 1,238 files and 4.1GB of transcripts build in 14s with a warm page
cache into a 47MB file. A query with its 50 rows takes a 12ms median and 21ms at p95; the first one
after a reload adds about 80ms, mostly for the words typos are looked up in.

## Traps

- **`Found.match` comes after the page cut**: it reads a passage per row, and the bridge ranks every
  session.
- **Passage ids are reused** once a file's rows are dropped, so the map from passage to session is read
  again whenever the index changes (`ProseIndex.version`), and a search it changed under runs again.
- **The words typos and inflections are looked up in are as old as the entries** (15s): a word first
  said since is found, but only as typed.
- **Readers open read-only and lazily**, and re-open when the file's inode changes (a rebuild
  deletes and recreates it; without the check a reader keeps serving the deleted file). A
  missing file means no conversation matches.
- **A search result can trail live prose by one pass** (≤30s). Live sessions are in the inbox
  anyway.
