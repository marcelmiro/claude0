/**
 * Sidebar view builder, pure (docs/inbox.md, "Sidebar").
 *
 * A row never exceeds the pane: overflow wraps, shifting every row below and corrupting click and
 * scroll math. Width is in terminal cells, not UTF-16 code units (`plainLen`, `truncate`).
 */
import { abbreviateRepo } from "../core/notifications";
import { wakeAt } from "../shared/wake-abs";
import { deriveSections, effectiveSince, isWoken, showsWokeMark, type InboxSession } from "../core/inbox-model";
import type { Section } from "../types";
import { C, bg, bold, displayName, fg, fmtAge, fmtWake, fmtWakeAbs, plainLen, truncate } from "./ansi";
import { modeOf, renderMode, type NewMode, type SearchMode } from "./modes";

export interface VisibleRow {
  id: string;
  section: Section;
}

/**
 * Where the selector goes when the row it was seeded on leaves Needs You on its own: submitting a
 * message moves it to Running a beat after you focus the sidebar to pick the next one. Null keeps
 * following the session.
 */
export function seedFallback(prev: VisibleRow[], next: VisibleRow[], id: string): string | null {
  const i = prev.findIndex((v) => v.id === id);
  if (prev[i]?.section !== "needs-you") return null;
  if (next.find((v) => v.id === id)?.section === "needs-you") return null;
  const still = new Set(next.filter((v) => v.section === "needs-you").map((v) => v.id));
  const below = prev.slice(i + 1).find((v) => still.has(v.id));
  const above = prev.slice(0, i).findLast((v) => still.has(v.id));
  return below?.id ?? above?.id ?? null;
}

type SnoozeUnit = "t" | "d" | "h";
/** Tab-cycle order, most to least used. `t` = 8AM on the +N calendar day. */
export const SNOOZE_UNITS: [SnoozeUnit, string][] = [
  ["t", "8am"],
  ["d", "day"],
  ["h", "hr"],
];

export interface SnoozeForm {
  kind: "snooze";
  id: string;
  digits: string;
  unit: SnoozeUnit;
}
export interface BlockNote {
  kind: "block";
  id: string;
  note: string;
}
/** What is open over or in place of the list: one thing at a time, and it has the keys. `confirm-close` is `e`'s question, which any other key takes back. */
export type Open = SnoozeForm | BlockNote | { kind: "confirm-close"; id: string } | { kind: "help" } | SearchMode | NewMode;

export interface ViewState {
  focused: boolean;
  selectedId: string | null;
  activePaneId: string | null;
  open: Open | null;
  flash: string;
  flashUntil: number;
  scrollTop: number;
  /** The mouse holds the list. "wheel": scrollTop is honored as-is. "click": the selection gets no margin,
   * because a margin scroll would move the clicked row out from under the pointer, and the commit click
   * would land on its neighbour. */
  scrollHold: "wheel" | "click" | null;
}

export interface RenderedView {
  /** Exactly dims.height lines, ANSI-styled, each ≤ width printable cells. */
  rows: string[];
  visible: VisibleRow[];
  /** Content line index (pre-scroll) → session id, both lines of a 2-line row. A mode's: screen line → its row's session id or repo path. */
  rowAtLine: (string | undefined)[];
  /** Clamped scroll; the renderer writes it back to the state. */
  scrollTop: number;
  /** Same, for a mode's list. */
  modeScrollTop?: number;
}

const SECTION_HINTS: Record<Section, string> = {
  "needs-you": "↵  s b e f  ?",
  running: "↵  e f  ?",
  parked: "↵  b s e f  ?",
  done: "↵  e f  ?",
};

/** One more than this shows outright rather than as "+1 more". */
const RECENT_SHOWN = 5;

// The overflow indicator's sections. Hidden parked and recent rows go unannounced.
const SECTION_LABELS: [Section, string][] = [
  ["needs-you", "needs you"],
  ["running", "running"],
];

function helpLines(): string[] {
  return [
    "",
    ` ${bold(fg(C.dim, "navigate"))}`,
    ` ${fg(C.fg, "j/k")}     ${fg(C.muted, "move")}`,
    ` ${fg(C.fg, "J/K")}     ${fg(C.muted, "jump section")}`,
    ` ${fg(C.fg, "g/G")}     ${fg(C.muted, "top / bottom")}`,
    "",
    ` ${bold(fg(C.dim, "act"))}`,
    ` ${fg(C.fg, "↵ ␣")}     ${fg(C.muted, "show session")}`,
    `         ${fg(C.dim, "click: same")}`,
    `         ${fg(C.dim, "again: enter pane")}`,
    `         ${fg(C.dim, "parked/recent: preview")}`,
    ` ${fg(C.fg, "s")}       ${fg(C.muted, "snooze, pick time")}`,
    ` ${fg(C.fg, "b")}       ${fg(C.muted, "block, type note")}`,
    `         ${fg(C.dim, "parked: unpark")}`,
    ` ${fg(C.fg, "e")}       ${fg(C.muted, "done + close pane")}`,
    `         ${fg(C.dim, "recent: undo")}`,
    ` ${fg(C.fg, "f")}       ${fg(C.muted, "fork, new window")}`,
    ` ${fg(C.fg, "y")}       ${fg(C.muted, "copy session id")}`,
    "",
    ` ${bold(fg(C.dim, "open"))}`,
    ` ${fg(C.fg, "/")}       ${fg(C.muted, "search all sessions")}`,
    `         ${fg(C.dim, "↵ previews, ↵ again opens")}`,
    ` ${fg(C.fg, "n")}       ${fg(C.muted, "new session, pick repo")}`,
    ` ${fg(C.fg, "N")}       ${fg(C.muted, "new session, row's repo")}`,
    "",
    ` ${bold(fg(C.dim, "leave"))}`,
    ` ${fg(C.fg, "q ⎋")}    ${fg(C.muted, "back to work pane")}`,
    ` ${fg(C.fg, "M-s")}     ${fg(C.muted, "toggle from anywhere")}`,
  ];
}

// Only where it carries authored info: a repo/name echo would duplicate the list.
function detailFor(s: InboxSession, now: number): string | null {
  if (s.disposition?.kind === "blocked") return `✗ ${s.disposition.note}`;
  if (s.disposition?.kind === "snoozed" && !isWoken(s, now)) return `☾ until ${fmtWakeAbs(s.disposition.until, now)}`;
  return null;
}

function sessionLine(
  s: InboxSession,
  vs: ViewState,
  width: number,
  nameColor: string,
  opts: { right: string; rightColor: string; rightRendered?: string; oneLine?: boolean },
): string[] {
  const right = truncate(opts.right, Math.max(2, width - 9));
  const name = displayName(s.name) || s.id.slice(0, 8);
  const rightWidth = plainLen(right);
  const indent = s.group ? 2 : 1;
  const label = truncate(name, width - indent - rightWidth - 1);
  const labelWidth = plainLen(label);
  const pad = " ".repeat(Math.max(1, width - indent - labelWidth - rightWidth));
  const sel = vs.focused && s.id === vs.selectedId;
  // White, not a status color: the bar means "you are here" whatever the session's state.
  const pinned = !!vs.activePaneId && s.real?.paneId === vs.activePaneId;
  const marker = (pinned ? fg(C.fg, "▎") : " ") + (s.group ? fg(s.group.color, "▎") : "");
  const name1 = sel ? bold(fg(nameColor, label)) : fg(nameColor, label);
  // Usable only when truncation didn't alter the plain string.
  const rightOut = opts.rightRendered && right === opts.right ? opts.rightRendered : fg(opts.rightColor, right);
  const line1 = `${marker}${name1}${pad}${rightOut}`;

  // The trailing space runs the background to the pane border.
  const wrap = (l: string) => (sel ? bg(C.sel, `${l} `) : l);
  if (opts.oneLine) return [wrap(line1)];

  // The branch is the live worktree the session edits in, else the pane's; never a landed PR's
  // head once its worktree is gone.
  const branch = s.pr?.branch ?? s.branch;
  const repo = abbreviateRepo(s.repo) + (branch ? `/${branch}` : "");
  const prColor = (s.pr?.number && PR_CHIP_COLOR[s.pr.state]) || "";
  const prText = s.pr?.number && prColor ? `#${s.pr.number}` : "";
  const prWidth = plainLen(prText);
  const repoLabel = truncate(repo, width - indent - prWidth - 1);
  const repoWidth = plainLen(repoLabel);
  const pad2 = " ".repeat(Math.max(1, width - indent - repoWidth - prWidth));
  const line2 = `${marker}${fg(C.dim, repoLabel)}${pad2}${prText ? fg(prColor, prText) : ""}`;
  return [wrap(line1), wrap(line2)];
}

const PR_CHIP_COLOR: Partial<Record<NonNullable<InboxSession["pr"]>["state"], string>> = {
  open: C.fg,
  draft: C.dim,
  merged: C.purple,
  closed: C.red,
};

export function renderView(sessions: InboxSession[], vs: ViewState, dims: { width: number; height: number }, now: number): RenderedView {
  const width = dims.width - 1;
  const height = dims.height;
  const open = vs.focused ? vs.open : null;

  if (open?.kind === "help") {
    const content = helpLines().slice(0, Math.max(0, height - 1));
    while (content.length < height - 1) content.push("");
    content.push(` ${fg(C.dim, "? q ⎋ close")}`);
    return { rows: content, visible: [], rowAtLine: [], scrollTop: 0 };
  }

  const mode = modeOf(open);
  if (mode) return renderMode(sessions, mode, vs, dims, now);

  const sections = deriveSections(sessions, now);
  const { needsYou, running, parked, done } = sections;
  const lines: string[] = [];
  const visible: VisibleRow[] = [];
  const rowAtLine: (string | undefined)[] = [];
  /** Session id → its first and last content line. */
  const span = new Map<string, [number, number]>();
  const placed: { row: VisibleRow; lines: [number, number] }[] = [];

  // Too narrow to lay out (a layout accident): counts only.
  if (width < 16) {
    const rows = [
      "",
      ` ${fg(C.peach, `●${needsYou.length}`)}`,
      ` ${fg(C.mint, `⦿${running.length}`)}`,
      ` ${fg(C.dim, `⏸${parked.length}`)}`,
    ].slice(0, height);
    while (rows.length < height) rows.push("");
    return { rows, visible: [], rowAtLine: [], scrollTop: 0 };
  }

  const header = (label: string, count: number | null, color: string) =>
    lines.push(bold(fg(color, ` ${label}`) + (count === null ? "" : fg(color, ` ${count}`))));

  const push = (s: InboxSession, section: Section, rowLines: string[]) => {
    const at = span.get(s.id) ?? [lines.length, lines.length + rowLines.length - 1]; // an id pushed twice keeps its first lines
    span.set(s.id, at);
    for (let k = 0; k < rowLines.length; k++) rowAtLine[lines.length + k] = s.id;
    lines.push(...rowLines);
    const row = { id: s.id, section };
    visible.push(row);
    placed.push({ row, lines: at });
  };

  lines.push("");
  header("NEEDS YOU", needsYou.length, needsYou.length ? C.peach : C.dim);
  for (const s of needsYou) {
    const woken = showsWokeMark(s, now);
    const age = fmtAge(effectiveSince(s, now), now);
    // Marks stack, left-most = most important. Emoji are two cells in tmux 3.4 and Bun.stringWidth alike.
    const marks = (s.unread ? "⚡" : "") + (s.reason === "question" ? "❓" : s.reason === "approval" ? "✋" : "") + (woken ? "⏰" : "");
    // ⏳ here = a script still runs: a service (a dev server, a tunnel), a wait past the cap, or an unread wait
    const script = s.script ? "⏳" : "";
    const glyph = marks || script ? `${marks}${script} ` : "";
    // Names stay white: color is reserved for signal, the reason glyph and a stale age.
    const ignored = now - effectiveSince(s, now);
    const ageColor = ignored >= 3 * 86_400_000 ? C.red : ignored >= 86_400_000 ? C.peach : C.muted;
    push(
      s,
      "needs-you",
      sessionLine(s, vs, width, C.fg, {
        right: `${glyph}${age}`,
        rightColor: C.muted,
        rightRendered: (marks ? fg(C.peach, marks) : "") + (script ? fg(C.mint, script) : "") + (glyph ? " " : "") + fg(ageColor, age),
      }),
    );
  }

  lines.push("");
  header("RUNNING", running.length, running.length ? C.mint : C.dim);
  for (const s of running) {
    // A bare age is a turn in flight. ⚡ joins only ⏳: the monitor clears the flag on running,
    // and its tick may lag this one.
    const age = fmtAge(s.scriptSince ?? s.since, now);
    const unread = s.script && s.unread;
    push(
      s,
      "running",
      sessionLine(s, vs, width, C.fg, {
        right: `${unread ? "⚡" : ""}${s.script ? "⏳ " : ""}${age}`,
        rightColor: C.dim,
        rightRendered: (unread ? fg(C.peach, "⚡") : "") + (s.script ? fg(C.mint, "⏳ ") : "") + fg(C.dim, age),
      }),
    );
  }

  lines.push("");
  lines.push(bold(fg(C.dim, ` PARKED ${parked.length}`)));
  for (const s of parked) {
    const d = s.disposition;
    const right = d.kind === "snoozed" ? `☾ ${fmtWake(d.until, now)}` : `✗ ${d.note}`;
    push(s, "parked", sessionLine(s, vs, width, C.muted, { right: truncate(right, 12), rightColor: C.dim, oneLine: true }));
  }

  if (done.length) {
    lines.push("");
    header("RECENT", done.length, C.dim);
    // A focused selection keeps its row past the cap: an archive elsewhere shifts Recent down, and
    // the renderer's keys act only on visible rows.
    const shown = done.length > RECENT_SHOWN + 1 ? done.filter((s, i) => i < RECENT_SHOWN || (vs.focused && s.id === vs.selectedId)) : done;
    for (const s of shown) {
      push(s, "done", sessionLine(s, vs, width, C.muted, { right: fmtAge(s.archivedAt, now), rightColor: C.dim, oneLine: true }));
    }
    if (shown.length < done.length) lines.push(fg(C.dim, truncate(` +${done.length - shown.length} more · / to search`, width)));
  }

  if (!sessions.length) {
    lines.push("", fg(C.dim, " inbox zero ✓"));
  }

  const sel = sessions.find((s) => s.id === vs.selectedId);
  const detail = vs.focused && sel ? detailFor(sel, now) : null;
  const chromeRows = (open?.kind === "snooze" ? 2 : 1) + (detail ? 1 : 0);
  const contentHeight = Math.max(1, height - chromeRows);

  // The line under the list is held only when it has something to say; otherwise the list runs into it.
  const groupLabel = vs.focused && sel?.group ? ` ${fg(sel.group.color, truncate(`▎${sel.group.label}`, dims.width - 2))}` : "";
  const flash = !vs.focused && vs.flash && now < vs.flashUntil ? ` ${fg(C.mint, truncate(vs.flash, dims.width - 2))}` : "";
  const room = vs.focused ? contentHeight : contentHeight + 1;

  // After a wheel the list stays where the wheel left it. Otherwise it moves just far enough to keep
  // the anchor in view.
  const pinnedId = vs.activePaneId ? sessions.find((s) => s.real?.paneId === vs.activePaneId)?.id : undefined;
  const anchor = vs.scrollHold === "wheel" ? undefined : span.get((vs.focused ? vs.selectedId : pinnedId) ?? "");
  const place = (windowHeight: number) => {
    let scrollTop = Math.max(0, Math.min(vs.scrollTop, lines.length - windowHeight));
    if (anchor && vs.focused && vs.scrollHold !== "click") {
      // A row of margin each side of the selection, so j/k shows the row it lands on next. Skipped
      // when the window can't fit both margins, or repaints would flip between them.
      const i = visible.findIndex((v) => v.id === vs.selectedId);
      const lo = i === 0 ? 0 : (placed[i - 1]?.lines[0] ?? 0);
      const hi = placed[i + 1]?.lines[1] ?? anchor[1];
      if (hi - lo < windowHeight) {
        if (lo < scrollTop) scrollTop = lo;
        else if (hi >= scrollTop + windowHeight) scrollTop = hi - windowHeight + 1;
      }
    }
    if (anchor) {
      // The selection itself wins when the window can't fit the margin too.
      if (anchor[0] < scrollTop) scrollTop = anchor[0];
      else if (anchor[1] >= scrollTop + windowHeight) scrollTop = anchor[1] - windowHeight + 1;
    }
    // A two-line row the window can't fit whole is hidden, and counted by the indicator.
    const hidden = placed.filter((p) => p.lines[1] >= scrollTop + windowHeight);
    return { windowHeight, scrollTop, hidden };
  };
  const urgent = (hidden: typeof placed) => hidden.some((p) => SECTION_LABELS.some(([section]) => section === p.row.section));
  const full = place(room);
  const held = groupLabel || flash || urgent(full.hidden);
  const { windowHeight, scrollTop, hidden } = held ? place(Math.max(1, room - 1)) : full;

  // A window starting on a two-line row's branch line blanks it: scrolling on would add a row at the
  // bottom, past the margin.
  const top = rowAtLine[scrollTop];
  if (scrollTop > 0 && top && rowAtLine[scrollTop - 1] === top) {
    lines[scrollTop] = "";
    rowAtLine[scrollTop] = undefined;
  }
  const end = scrollTop + windowHeight;
  for (const {
    lines: [first, last],
  } of hidden) {
    for (let i = first; i <= last; i++) {
      lines[i] = "";
      rowAtLine[i] = undefined; // a click on the blank must not hit it
    }
  }
  const rows = lines.slice(scrollTop, end);
  while (rows.length < windowHeight) rows.push("");
  const parts = SECTION_LABELS.flatMap(([section, label]) => {
    const n = hidden.filter((p) => p.row.section === section).length;
    return n ? [`${n} ${label}`] : [];
  });
  // Drop whole trailing (least urgent) sections rather than cut one mid-count.
  while (parts.length > 1 && plainLen(`↓ ${parts.join(" · ")}`) > dims.width - 2) parts.pop();
  const indicator = parts.length ? ` ${fg(C.dim, truncate(`↓ ${parts.join(" · ")}`, dims.width - 2))}` : "";
  // A flash still shows unfocused: opening a session moves focus to its pane, and the flash naming
  // what was cleared must be seen.
  if (held) rows.push(groupLabel || flash || indicator);
  while (rows.length < room) rows.push("");
  if (detail) rows.push(` ${fg(C.muted, truncate(detail, dims.width - 2))}`);

  if (!vs.focused) return { rows, visible, rowAtLine, scrollTop };
  if (open?.kind === "block") {
    const w = dims.width - 12;
    rows.push(` ${fg(C.peach, "✗")} ${truncate(open.note, Math.max(4, w))}${fg(C.peach, "▏")} ${fg(C.dim, "↵ ⎋")}`);
  } else if (open?.kind === "snooze") {
    const blocks = SNOOZE_UNITS.map(([u, label]) => {
      const inner = ` ${bold(fg(C.fg, u))} ${fg(u === open.unit ? C.fg : C.muted, label)} `;
      return u === open.unit ? bg(C.sel, inner) : inner;
    }).join(" ");
    rows.push(` ${blocks}`);
    // The caret sits after typed digits, or before the dim placeholder 1, which typing replaces.
    // ▏ inks the left edge of its cell and ▕ the right, so each hugs its digit. The typed branch pads
    // one cell, so the first digit lands in the placeholder's column.
    const amount = open.digits ? ` ${fg(C.fg, open.digits)}${fg(C.peach, "▏")}` : `${fg(C.peach, "▕")}${fg(C.dim, "1")}`;
    const preview = fmtWakeAbs(wakeAt(now, Number(open.digits || "1"), open.unit), now);
    rows.push(` ${fg(C.peach, "☾")} ${amount} ${fg(C.muted, "→")} ${fg(C.fg, preview)}  ${fg(C.dim, "↵ ⎋")}`);
  } else if (open?.kind === "confirm-close") {
    rows.push(` ${fg(C.mint, truncate("e again — done + close pane", dims.width - 2))}`);
  } else if (vs.flash && now < vs.flashUntil) {
    rows.push(` ${fg(C.mint, truncate(vs.flash, dims.width - 2))}`);
  } else {
    const section = visible.find((v) => v.id === vs.selectedId)?.section;
    rows.push(` ${fg(C.dim, section ? SECTION_HINTS[section] : "j/k J/K ↵ s b e f q ?")}`);
  }

  return { rows, visible, rowAtLine, scrollTop };
}
