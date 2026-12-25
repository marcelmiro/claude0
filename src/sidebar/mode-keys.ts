/** The keys and the data behind the search and new-session modes, which own the whole pane (`modes.ts`). */
import { configCache } from "../core/config";
import { traceCatch } from "../core/debug";
import { discoverRepos } from "../core/git";
import type { Key } from "./input";
import { filterRepos, jumpRepo, type NewMode, type RepoRow, type SearchMode } from "./modes";
import { startClaude } from "./navigate";
import { paint, showFlash } from "./paint";
import { previewSearch } from "./preview-popup";
import { querySearch } from "./search-client";
import type { Sidebar, WinState } from "./state";

export function openSearch(sb: Sidebar, win: WinState): void {
  const search: SearchMode = { kind: "search", query: "", cursor: 0, scrollTop: 0, loading: true, hits: [], total: 0, asked: 0 };
  win.open = search;
  paint(sb, win);
  startSearch(sb, win, search);
}

function startSearch(sb: Sidebar, win: WinState, search: SearchMode): void {
  void runSearch(sb, win, search).catch((err: unknown) => {
    traceCatch(err);
    console.error("[sidebar] search failed:", err);
  });
}

async function runSearch(sb: Sidebar, win: WinState, search: SearchMode): Promise<void> {
  const mine = ++search.asked;
  const current = () => win.open === search && search.asked === mine;
  let res = await querySearch(search.query);
  // The worker may have idled out under this request: retry once with a fresh one.
  if (!res && current()) res = await querySearch(search.query);
  if (!current()) return;
  search.loading = false;
  search.hits = res?.hits ?? [];
  search.total = res?.total ?? 0;
  search.indexing = res?.indexing;
  search.cursor = 0;
  search.scrollTop = 0;
  if (!res) showFlash(win, "search unavailable");
  paint(sb, win);
}

export async function openNewSession(sb: Sidebar, win: WinState): Promise<void> {
  const mode: NewMode = { kind: "new", query: "", cursor: 0, scrollTop: 0, loading: true, repos: [] };
  win.open = mode;
  paint(sb, win);
  const repos = await loadRepos(sb);
  if (win.open !== mode) return;
  mode.repos = repos;
  mode.loading = false;
  paint(sb, win);
}

async function loadRepos(sb: Sidebar): Promise<RepoRow[]> {
  const sessionRepos = sb.sessions.flatMap((s) => (s.repoPath ? [{ name: s.repo, path: s.repoPath }] : []));
  try {
    const repos = await discoverRepos(sessionRepos, configCache().repositories.roots);
    return repos.map((r) => ({ name: r.name, path: r.path, branch: r.currentBranch, worktree: !!r.isWorktree }));
  } catch (err) {
    traceCatch(err);
    return [];
  }
}

export async function modeKey(sb: Sidebar, win: WinState, mode: SearchMode | NewMode, ev: Key): Promise<void> {
  const repos = mode.kind === "new" ? filterRepos(mode.repos, mode.query) : [];
  const last = Math.max(0, (mode.kind === "search" ? mode.hits.length : repos.length) - 1);
  const edit = (query: string) => {
    if (query === mode.query) return;
    mode.query = query;
    if (mode.kind === "new") {
      mode.cursor = 0;
      mode.scrollTop = 0;
    }
    paint(sb, win); // a search shows the typed character now; its results follow
    if (mode.kind === "search") startSearch(sb, win, mode);
  };
  const go = (cursor: number) => {
    mode.cursor = Math.max(0, Math.min(last, cursor));
    paint(sb, win);
  };
  if (ev.name === "escape" || (ev.ctrl && ev.name === "c")) {
    win.open = null;
    paint(sb, win);
  } else if (ev.name === "enter") {
    if (mode.kind === "search") {
      if (mode.hits.length) await previewSearch(sb, win, mode);
      return;
    }
    const repo = repos[Math.min(mode.cursor, last)];
    if (!repo) return;
    win.open = null;
    await startClaude(sb, win, repo.path);
  } else if (mode.kind === "new" && ev.ctrl && ev.shift && (ev.name === "j" || ev.name === "k")) {
    go(jumpRepo(repos, Math.min(mode.cursor, last), ev.name === "j" ? 1 : -1));
  } else if (ev.name === "up" || (ev.ctrl && ev.name === "k")) go(mode.cursor - 1);
  else if (ev.name === "down" || (ev.ctrl && ev.name === "j")) go(mode.cursor + 1);
  else if (ev.name === "backspace") edit(mode.query.slice(0, -1));
  else if (ev.ctrl && ev.name === "u") edit("");
  else if (ev.ctrl && ev.name === "w") edit(mode.query.replace(/\S+\s*$/, ""));
  else if (ev.ch && !ev.ctrl && ev.ch.length === 1 && ev.ch >= " ") edit(mode.query + ev.ch);
}
