/**
 * The sidebar's two text-input modes (docs/inbox.md, "Search and new session"). Pure: the renderer
 * owns state and IO. Search rows carry match snippets and come in relevance order, which ADR 13's
 * labels-only / no-scoring rules don't govern (ADR 34).
 */
import { abbreviateRepo } from "../core/notifications";
import { sectionOf, type InboxSession } from "../core/inbox-model";
import type { HitSpan, Section } from "../types";
import { C, bg, bold, displayName, fg, fmtAge, fmtWake, lit, plainLen, truncate } from "./ansi";
import type { Open, RenderedView, ViewState } from "./rows";
import type { SearchHit } from "./search-protocol";

export interface RepoRow {
  name: string;
  path: string;
  branch: string;
  worktree: boolean;
}

interface TextMode {
  query: string;
  cursor: number;
  scrollTop: number;
  loading: boolean;
}
export interface SearchMode extends TextMode {
  kind: "search";
  hits: SearchHit[];
  total: number;
  /** Percent done while the conversation index's first build runs. */
  indexing?: number;
  /** Counts the queries sent, so that only the newest one's answer is shown. */
  asked: number;
}
export interface NewMode extends TextMode {
  kind: "new";
  repos: RepoRow[];
}

/** The mode that has the whole pane, or null. */
export function modeOf(open: Open | null): SearchMode | NewMode | null {
  return open?.kind === "search" || open?.kind === "new" ? open : null;
}

/**
 * A matching worktree keeps its base row above it, so it still reads as "this repo, that branch".
 * Repos whose own row matches come before repos matched only through a worktree.
 */
export function filterRepos(repos: RepoRow[], query: string): RepoRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (r: RepoRow) => words.every((w) => `${r.name} ${r.branch} ${r.path.split("/").pop() ?? ""}`.toLowerCase().includes(w));
  const out: RepoRow[] = [];
  const viaWorktree: RepoRow[] = [];
  let base: RepoRow | null = null;
  let group: RepoRow[] = [];
  const flush = () => {
    if (!base) return;
    const wts = group.filter(matches);
    if (matches(base)) out.push(base, ...(words.length ? wts : group));
    else if (wts.length) viaWorktree.push(base, ...wts);
  };
  for (const r of repos) {
    if (!r.worktree) {
      flush();
      base = r;
      group = [];
    } else group.push(r);
  }
  flush();
  return [...out, ...viaWorktree];
}

/** Skips worktrees: down to the next repo's base row; up to this repo's base, or the previous repo's from a base. */
export function jumpRepo(rows: RepoRow[], cursor: number, dir: 1 | -1): number {
  if (dir === 1) {
    const next = rows.findIndex((r, i) => i > cursor && !r.worktree);
    return next === -1 ? cursor : next;
  }
  const bases = rows.flatMap((r, i) => (!r.worktree && i < cursor ? [i] : []));
  return bases.at(-1) ?? cursor;
}

/** Keeps the end of an over-long query, where the typing happens. */
function tail(s: string, width: number): string {
  let out = s;
  while (out && plainLen(out) > width) out = out.slice(1);
  return out.length < s.length ? `…${out.slice(1)}` : out;
}

const HIT_GLYPH: Record<Section, (s: InboxSession | undefined) => string> = {
  "needs-you": () => fg(C.peach, "●"),
  running: () => fg(C.mint, "●"),
  parked: (s) => fg(C.dim, s?.disposition?.kind === "blocked" ? "✗" : "☾"),
  done: () => fg(C.dim, "✓"),
};

function hitLines(h: SearchHit, sessions: InboxSession[], selected: boolean, width: number, now: number): string[] {
  const s = sessions.find((x) => x.id === h.sessionId);
  const section = s ? sectionOf(s, now) : null;
  const glyph = section ? HIT_GLYPH[section](s) : " ";
  const d = section === "parked" ? s?.disposition : undefined;
  const right = d?.kind === "snoozed" ? fmtWake(d.until, now) : d?.kind === "blocked" ? "blocked" : fmtAge(h.modified, now);
  const rightWidth = plainLen(right);
  const title = displayName(h.name) || h.firstPrompt || h.sessionId.slice(0, 8);
  const nameWidth = width - 3 - rightWidth;
  const nameColor = section === "needs-you" || section === "running" ? C.fg : C.muted;
  const cut = h.name.length - title.length; // the start `displayName` leaves out
  const hits = h.name.endsWith(title) ? h.match?.name?.flatMap(([a, b]): HitSpan[] => (a < cut ? [] : [[a - cut, b - cut]])) : undefined;
  const name = lit(title, hits, nameColor, nameWidth);
  const pad = " ".repeat(Math.max(1, width - 2 - plainLen(name) - rightWidth));
  const line1 = `${glyph} ${selected ? bold(name) : name}${pad}${fg(C.dim, right)}`;
  // Why it matched, when the name doesn't say; else where it lives.
  const { branch, passage } = h.match ?? {};
  const sub = branch
    ? lit(h.branch, branch, C.muted, width - 2)
    : passage
      ? lit(passage.text, passage.hits, C.muted, width - 2)
      : fg(C.dim, truncate(abbreviateRepo(h.repo) + (h.branch ? `/${h.branch}` : ""), width - 2));
  const line2 = `  ${sub}`;
  const wrap = (l: string) => (selected ? bg(C.sel, `${l} `) : l);
  return [wrap(line1), wrap(line2)];
}

function repoLine(r: RepoRow, selected: boolean, width: number): string {
  let line: string;
  if (r.worktree) {
    line = `   ${fg(C.dim, "↳")} ${fg(C.muted, truncate(r.branch || (r.path.split("/").pop() ?? ""), width - 6))}`;
  } else {
    const branch = truncate(r.branch, Math.max(4, Math.floor(width / 3)));
    const name = truncate(r.name, width - 3 - plainLen(branch));
    const pad = " ".repeat(Math.max(1, width - 1 - plainLen(name) - plainLen(branch)));
    line = ` ${selected ? bold(fg(C.fg, name)) : fg(C.fg, name)}${pad}${fg(C.dim, branch)}`;
  }
  return selected ? bg(C.sel, `${line} `) : line;
}

export function renderMode(
  sessions: InboxSession[],
  mode: SearchMode | NewMode,
  vs: Pick<ViewState, "flash" | "flashUntil">,
  dims: { width: number; height: number },
  now: number,
): RenderedView {
  const width = dims.width - 1;
  const search = mode.kind === "search" ? mode : null;
  const repos = mode.kind === "new" ? filterRepos(mode.repos, mode.query) : [];
  const count = search ? search.hits.length : repos.length;
  const cursor = Math.max(0, Math.min(mode.cursor, count - 1));

  const right = mode.loading
    ? "…"
    : search?.indexing !== undefined
      ? `indexing ${search.indexing}%`
      : String(search ? search.total : repos.length);
  const sigil = fg(C.peach, search ? "/" : "+");
  const typed = tail(mode.query, width - 5 - plainLen(right));
  const queryPad = " ".repeat(Math.max(1, width - 4 - plainLen(typed) - plainLen(right)));
  const queryLine = ` ${sigil} ${fg(C.fg, typed)}${fg(C.peach, "▏")}${queryPad}${fg(C.dim, right)}`;

  const lines: string[] = [];
  const rowAtLine: (string | undefined)[] = [];
  let selStart = -1;
  let selEnd = -1;
  if (search) {
    search.hits.forEach((h, i) => {
      const rowLines = hitLines(h, sessions, i === cursor, width, now);
      if (i === cursor) [selStart, selEnd] = [lines.length, lines.length + rowLines.length - 1];
      for (let k = 0; k < rowLines.length; k++) rowAtLine[lines.length + k] = h.sessionId;
      lines.push(...rowLines);
    });
  } else {
    repos.forEach((r, i) => {
      if (i === cursor) [selStart, selEnd] = [lines.length, lines.length];
      rowAtLine[lines.length] = r.path;
      lines.push(repoLine(r, i === cursor, width));
    });
  }
  if (search && search.total > search.hits.length) {
    lines.push(` ${fg(C.dim, truncate(`+${search.total - search.hits.length} more — keep typing`, width - 1))}`);
    if (cursor === count - 1) selEnd = lines.length - 1; // scrolled to the end: show the note too
  }
  if (!count) {
    const empty = mode.loading
      ? "searching…"
      : mode.kind === "search"
        ? "no matches"
        : mode.repos.length
          ? "no repos match"
          : "no repos found";
    lines.push(` ${fg(C.dim, empty)}`);
  }

  // Minus the query line, a spacer and one chrome line.
  const contentHeight = Math.max(1, dims.height - 3);
  let scrollTop = Math.max(0, Math.min(mode.scrollTop, lines.length - contentHeight));
  if (selStart >= 0) {
    if (selStart < scrollTop) scrollTop = selStart;
    else if (selEnd >= scrollTop + contentHeight) scrollTop = selEnd - contentHeight + 1;
  }
  const body = lines.slice(scrollTop, scrollTop + contentHeight);
  while (body.length < contentHeight) body.push("");

  const chrome =
    vs.flash && now < vs.flashUntil
      ? ` ${fg(C.mint, truncate(vs.flash, dims.width - 2))}`
      : ` ${fg(C.dim, search ? "↵ preview  ^j/^k  ⎋ back" : "↵ start  ^j/^k  ⎋ back")}`;

  // rowAtLine is screen-relative here (the inbox's is content-relative), offset by the two header lines.
  const shifted: (string | undefined)[] = [undefined, undefined];
  for (let i = 0; i < contentHeight; i++) shifted.push(rowAtLine[scrollTop + i]);
  return {
    rows: [queryLine, "", ...body, chrome].slice(0, dims.height),
    visible: [],
    rowAtLine: shifted,
    scrollTop: 0,
    modeScrollTop: scrollTop,
  };
}
