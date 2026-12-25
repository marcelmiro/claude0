// Pure inbox lifecycle rules (ADR 13), no IO. Everything time-driven (a wake coming due, a done
// row expiring) is derived here at read time, so concurrent renderers never race to write
// transitions.

import type { PullRequestInfo, Section, SessionGroup, WakePreset, Written } from "../types";
import { bool, has, hasOneOf, isRecord, num, parseJson, str } from "./parse";
import type { EditScan } from "./edit-dir";

type Disposition =
  | { kind: "snoozed"; until: number; at: number } // until: epoch ms
  | { kind: "blocked"; note: string; at: number }; // at: when it was parked (a re-snooze re-stamps it)

// Colors go by link order, so re-sorting the rows doesn't change them. Hues stay clear of the
// status colors (peach waiting, mint running, red pending): a group mark must never read as a status.
const groupColors = ["#91BFFF", "#ED9FE2", "#BBABFF", "#9DB2D1"];

export function sessionGroups(
  links: ReturnType<InboxStore["links"]>,
  rows: { id: string; name?: string | null }[],
): Map<string, SessionGroup> {
  const parents = new Map(links.map(({ child, parent }) => [child, parent]));
  const names = new Map(rows.map((s) => [s.id, s.name]));
  const groups = new Map<string, SessionGroup>();
  let next = 0;
  for (const { child } of links) {
    const chain = new Set<string>();
    let root = child;
    for (let parent = parents.get(root); parent !== undefined && !groups.has(root) && !chain.has(root); parent = parents.get(root)) {
      chain.add(root);
      root = parent;
    }
    if (chain.has(root)) continue;
    let group = groups.get(root);
    if (!group) {
      group = { id: root, color: groupColors[next++ % groupColors.length]!, label: names.get(root) || "" };
      groups.set(root, group);
    }
    for (const id of chain) {
      groups.set(id, group);
      group.label ||= names.get(id) || "";
    }
  }
  const visible = new Set(rows.map((row) => groups.get(row.id)));
  const used = new Set<string>();
  for (const g of new Set(groups.values())) {
    if (!visible.has(g)) continue;
    g.label ||= g.id.slice(0, 8);
    if (used.has(g.color)) {
      const free = groupColors.find((color) => !used.has(color));
      // More groups than colors: spread hues around the wheel instead of repeating a visible stripe.
      g.color = free ?? Bun.color(`hsl(${(used.size * 137.5) % 360}, 52%, 69%)`, "hex") ?? g.color;
    }
    used.add(g.color);
  }
  return groups;
}

export interface InboxSession {
  group?: SessionGroup;
  id: string;
  repo: string;
  name: string;
  reason: "question" | "approval" | "turn-done";
  /** Epoch ms it entered its current activity state. */
  since: number;
  disposition?: Disposition;
  archivedAt?: number;
  /** The current turn is a wake prompt's run (`isWakePromptRun`) — set until the next run starts. */
  fromSnooze?: boolean;
  /** Only on rows backed by a live pane. */
  real?: { paneId: string; target: string; status: "running" | "waiting" | "ready" };
  /** Where `claude -r` resumes it. */
  repoPath?: string;
  branch?: string;
  /** The turn is over but a run_in_background script is still live (the ⏳ mark). */
  script?: boolean;
  /** The monitor's attention flag (⚡). */
  unread?: boolean;
  /** When the script wait began, only while it's live; a Running ⏳ row ages from it. */
  scriptSince?: number;
  /** When the current run began — carried through a waiting stretch, so an approval resumes the run's age. */
  runFrom?: number;
  /**
   * PR of the checkout the session last edited in; no `number` = no PR. `branch` is set only
   * while that checkout is a live worktree other than the pane's.
   */
  pr?: { number?: number; state: PullRequestInfo["state"]; branch?: string; fetchedAt: number };
  /** Where the transcript scan behind `pr` left off. */
  workScan?: EditScan;
  /** No user prompt yet: Claude writes no transcript before one, so there is nothing to reread or resume. */
  empty?: boolean;
}

const REASONS: Record<InboxSession["reason"], true> = { question: true, approval: true, "turn-done": true };
const PANE_STATUSES: Record<NonNullable<InboxSession["real"]>["status"], true> = { running: true, waiting: true, ready: true };
const PR_STATES: Record<PullRequestInfo["state"], true> = {
  none: true,
  "local-only": true,
  "no-pr": true,
  open: true,
  draft: true,
  merged: true,
  closed: true,
};

export function parseInboxSession(text: string): SnapshotRow | null {
  const v = parseJson(text);
  if (
    !isRecord(v) ||
    !has(v, "id", "string") ||
    !has(v, "repo", "string") ||
    !has(v, "name", "string") ||
    !hasOneOf(v, "reason", REASONS) ||
    !has(v, "since", "number")
  )
    return null;
  const { real, pr, workScan } = v;
  const row: Written<SnapshotRow> = {
    id: v.id,
    repo: v.repo,
    name: v.name,
    reason: v.reason,
    since: v.since,
    fromSnooze: bool(v.fromSnooze),
    real:
      isRecord(real) && has(real, "paneId", "string") && has(real, "target", "string") && hasOneOf(real, "status", PANE_STATUSES)
        ? { paneId: real.paneId, target: real.target, status: real.status }
        : undefined,
    repoPath: str(v.repoPath),
    branch: str(v.branch),
    script: bool(v.script),
    unread: bool(v.unread),
    scriptSince: num(v.scriptSince),
    runFrom: num(v.runFrom),
    pr:
      isRecord(pr) && hasOneOf(pr, "state", PR_STATES) && has(pr, "fetchedAt", "number")
        ? { number: num(pr.number), state: pr.state, branch: str(pr.branch), fetchedAt: pr.fetchedAt }
        : undefined,
    workScan:
      isRecord(workScan) && has(workScan, "path", "string") && has(workScan, "offset", "number")
        ? { path: workScan.path, offset: workScan.offset, dir: str(workScan.dir), lastPr: num(workScan.lastPr) }
        : undefined,
    empty: bool(v.empty),
  };
  return row;
}

// Local, not UTC: with ISO dates a one-day `t` snooze pressed at 00:30 CEST (still yesterday in
// UTC) wakes at 8AM the same morning.
function localYMD(t: number): string {
  const dt = new Date(t);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/** By calendar day, never 24h multiples: a clock-change day is 23 or 25 hours long. */
function addDays(now: number, days: number): string {
  const dt = new Date(now);
  dt.setDate(dt.getDate() + days);
  return localYMD(dt.getTime());
}

/**
 * `h` and `d` are exact offsets (1d = 24h from now); `t` is 8AM local, n calendar days on, so a
 * snooze for days ends in the morning. Built from calendar parts, not midnight + 8h, so a
 * clock change in between still gives 8AM.
 */
export function wakeAt(now: number, n: number, unit: "h" | "d" | "t"): number {
  if (unit === "h") return now + n * 3_600_000;
  if (unit === "d") return now + n * 86_400_000;
  const [y, m, d] = addDays(now, n).split("-").map(Number);
  return new Date(y!, m! - 1, d, 8).getTime();
}

const WAKE_PRESETS = ["1h", "4h", "tomorrow", "3d", "7d"] as const satisfies readonly WakePreset[];
// Not dead code: a WakePreset left out above fails to compile here.
const _WAKE_PRESETS_COMPLETE: Exclude<WakePreset, (typeof WAKE_PRESETS)[number]> extends never ? true : false = true;

export function isWakePreset(x: string): x is WakePreset {
  return WAKE_PRESETS.some((p) => p === x);
}

export function presetWakeAt(now: number, preset: WakePreset): number {
  if (preset === "1h") return wakeAt(now, 1, "h");
  if (preset === "4h") return wakeAt(now, 4, "h");
  return wakeAt(now, preset === "tomorrow" ? 1 : preset === "3d" ? 3 : 7, "t");
}

export function snoozeSpan(snoozedAt: number, now: number): string {
  const span = now - snoozedAt;
  return span >= 86_400_000
    ? `${Math.round(span / 86_400_000)}d`
    : span >= 3_600_000
      ? `${Math.round(span / 3_600_000)}h`
      : `${Math.max(1, Math.round(span / 60_000))}m`;
}

/** Printed above Claude's UI in an auto-reopened window, so finding it later explains itself. */
export function wakeBanner(snoozedAt: number, now: number): string {
  return `-- snooze wake: snoozed ${snoozeSpan(snoozedAt, now)} ago, due now - reopened automatically --`;
}

/** A session's row once its pane is gone, its activity dropped with it: Enter then resumes the session instead of chasing the dead pane. */
export function withoutPane(s: InboxSession): InboxSession {
  return { ...s, real: undefined, script: undefined, scriptSince: undefined };
}

/** Null = History, off the sidebar. */
export function sectionOf(s: InboxSession, now: number): Section | null {
  if (s.archivedAt) {
    if (s.empty) return null;
    return now - s.archivedAt < 86_400_000 ? "done" : null;
  }
  if (s.disposition) {
    if (s.disposition.kind === "snoozed" && s.disposition.until <= now) {
      return "needs-you";
    }
    return "parked";
  }
  if (s.real?.status === "running") return "running";
  // A live session at a prompt is Needs You until it's dispatched: reply, snooze, block or archive.
  return "needs-you";
}

/** A woken snooze ages from its wake time. */
export function effectiveSince(s: InboxSession, now: number): number {
  if (s.disposition?.kind === "snoozed" && s.disposition.until <= now) {
    return s.disposition.until;
  }
  return s.since;
}

export function isWoken(s: InboxSession, now: number): boolean {
  return !s.archivedAt && s.disposition?.kind === "snoozed" && s.disposition.until <= now;
}

/**
 * The ⏰ mark: a snooze came due, and the user hasn't replied since the wake (for a prompted
 * wake, since the prompt's turn).
 */
export function showsWokeMark(s: InboxSession, now: number): boolean {
  return sectionOf(s, now) === "needs-you" && (isWoken(s, now) || !!s.fromSnooze);
}

type ParkedSession = InboxSession & { disposition: Disposition };
type DoneSession = InboxSession & { archivedAt: number };

interface InboxSections {
  needsYou: InboxSession[];
  running: InboxSession[];
  parked: ParkedSession[];
  done: DoneSession[];
}

export function deriveSections(sessions: InboxSession[], now: number): InboxSections {
  const by = (sec: Section) => sessions.filter((s) => sectionOf(s, now) === sec);
  // The anchor the row's age shows.
  const runningSince = (s: InboxSession) => s.scriptSince ?? s.since;
  return {
    needsYou: by("needs-you").sort((a, b) => effectiveSince(a, now) - effectiveSince(b, now)),
    running: by("running").sort((a, b) => runningSince(a) - runningSince(b)),
    parked: sessions
      .filter((s): s is ParkedSession => !!s.disposition && sectionOf(s, now) === "parked")
      .sort((a, b) => {
        const ad = a.disposition;
        const bd = b.disposition;
        if (ad.kind !== bd.kind) return ad.kind === "snoozed" ? -1 : 1;
        if (ad.kind === "snoozed" && bd.kind === "snoozed") return ad.until - bd.until;
        return bd.at - ad.at;
      }),
    done: sessions
      .filter((s): s is DoneSession => !!s.archivedAt && sectionOf(s, now) === "done")
      .sort((a, b) => b.archivedAt - a.archivedAt),
  };
}

import type { InboxStore } from "./inbox-store";

/**
 * Without the authored facts: composeSessions overlays those from their own tables, and the
 * snapshot must never shadow them.
 */
type SnapshotRow = Omit<InboxSession, "disposition" | "archivedAt" | "group">;

export function stripOverlay(s: InboxSession): SnapshotRow {
  const { disposition, archivedAt, group, ...rest } = s;
  return rest;
}

/**
 * The snapshot's copy of the flag is one discovery tick behind, so the window name would drop
 * ⚡ seconds before the row did. Pane-less rows keep it: they have no pane to key on.
 */
export function overlayAttention(sessions: InboxSession[], flags: Record<string, { needsAttention: boolean }>): void {
  for (const s of sessions) {
    if (s.real) s.unread = flags[s.real.paneId]?.needsAttention || undefined;
  }
}

export function composeSessions(store: InboxStore): InboxSession[] {
  const sessions: InboxSession[] = [];
  for (const r of store.loadSnapshot()) {
    const row = parseInboxSession(r.data);
    if (row) sessions.push(row);
  }
  const byId = new Map(sessions.map((s) => [s.id, s]));
  for (const [id, d] of store.dispositions()) {
    const s = byId.get(id);
    if (!s) continue;
    s.disposition =
      d.kind === "snoozed"
        ? { kind: "snoozed", until: d.until, at: d.createdAt }
        : { kind: "blocked", note: d.note ?? "", at: d.createdAt };
  }
  for (const [id, at] of store.archivedAt()) {
    const s = byId.get(id);
    if (s) s.archivedAt = at;
  }
  return sessions;
}
