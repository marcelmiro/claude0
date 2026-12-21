// Pure inbox lifecycle math (ADR 0013), shared by every surface that sets or
// interprets inbox state — wake daemon, sidebar renderer, CLI verbs. No IO.
// Authored facts live in InboxStore; activity rows come from the discovery
// snapshot; everything time-driven (a wake coming due, a done row expiring)
// is DERIVED here at read time from timestamps, so concurrent renderers
// never race to write transitions.

import type { PullRequestInfo, Section, SessionGroup, WakePreset, Written } from "../types";
import { bool, has, hasOneOf, isRecord, num, parseJson, str } from "./parse";
import type { EditScan } from "./edit-dir";

export type Disposition =
  | { kind: "snoozed"; until: number; at: number } // until: ms timestamp; Mac day snoozes are exact 24h offsets, phone day presets land at 8AM local
  | { kind: "blocked"; note: string; at: number }; // at: when it was parked (a re-snooze re-stamps it)

// Link insertion order keeps re-sorts from changing colors. Prefer the same
// slot across restarts and skip those already in use by another visible family.
// Hues stay clear of the status colors (peach waiting, mint running, red pending):
// a group mark must never read as a status.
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
    while (parents.has(root) && !groups.has(root) && !chain.has(root)) {
      chain.add(root);
      root = parents.get(root)!;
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
      // Spread overflow hues around the wheel instead of repeating a visible stripe.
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
  approvalTool?: string;
  /** When it entered its current activity state. */
  since: number;
  running?: { finishAt: number };
  disposition?: Disposition;
  archivedAt?: number;
  /** The current turn is a wake prompt's run (`isWakePromptRun`) — set until the next run starts. */
  fromSnooze?: boolean;
  /** Present on rows backed by a live pane — Enter switches to it. */
  real?: { paneId: string; target: string; status: "running" | "waiting" | "ready" };
  /** Where the session lives on disk — resume-on-demand runs `claude -r` here. */
  repoPath?: string;
  branch?: string;
  /** A woken snooze already auto-reopened its pane — never spawn twice. */
  autoResumed?: boolean;
  /** Turn is over but a live run_in_background script is still going (the ⏳ mark). */
  script?: boolean;
  /** The monitor's attention flag (state.json) — the same ⚡ the tmux window name and portkey show. */
  unread?: boolean;
  /** When the script-wait state began — set while a wait is live; a Running ⏳ row ages from it. */
  scriptSince?: number;
  /** When the current run began — carried through a waiting stretch, so an approval resumes the run's age. */
  runFrom?: number;
  /**
   * PR of the checkout the session last edited in (a worktree the pane never cd'd
   * into counts), refreshed lazily by discovery. `branch` is set only while that
   * checkout is a live worktree other than the pane's; number absent = no PR.
   */
  pr?: { number?: number; state: PullRequestInfo["state"]; branch?: string; fetchedAt: number };
  /** Incremental transcript-scan cursor behind `pr` — where the session's edits land. */
  workScan?: EditScan;
  /** No user prompt yet (Claude writes no transcript before one), so once archived there is nothing to reread or resume. */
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

/** A snapshot row as discovery wrote it (`JSON.stringify` of an `InboxSession`), each optional field kept when it has its type; null without the required ones. */
export function parseInboxSession(text: string): InboxSession | null {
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
  const { group, running, disposition, real, pr, workScan } = v;
  const row: Written<InboxSession> = {
    group:
      isRecord(group) && has(group, "id", "string") && has(group, "color", "string") && has(group, "label", "string")
        ? { id: group.id, color: group.color, label: group.label }
        : undefined,
    id: v.id,
    repo: v.repo,
    name: v.name,
    reason: v.reason,
    approvalTool: str(v.approvalTool),
    since: v.since,
    running: isRecord(running) && has(running, "finishAt", "number") ? { finishAt: running.finishAt } : undefined,
    disposition:
      !isRecord(disposition) || !has(disposition, "at", "number")
        ? undefined
        : disposition.kind === "snoozed" && has(disposition, "until", "number")
          ? { kind: "snoozed", until: disposition.until, at: disposition.at }
          : disposition.kind === "blocked" && has(disposition, "note", "string")
            ? { kind: "blocked", note: disposition.note, at: disposition.at }
            : undefined,
    archivedAt: num(v.archivedAt),
    fromSnooze: bool(v.fromSnooze),
    real:
      isRecord(real) && has(real, "paneId", "string") && has(real, "target", "string") && hasOneOf(real, "status", PANE_STATUSES)
        ? { paneId: real.paneId, target: real.target, status: real.status }
        : undefined,
    repoPath: str(v.repoPath),
    branch: str(v.branch),
    autoResumed: bool(v.autoResumed),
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

// LOCAL dates, not UTC — with ISO slicing a "snooze 1d" pressed at 00:30 local
// wakes ~90 minutes later (UTC midnight = 02:00 CEST). Day granularity means
// the user's day, so all day math uses local calendar components.
function localYMD(t: number): string {
  const dt = new Date(t);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

export function addDays(now: number, days: number): string {
  return localYMD(now + days * 86_400_000);
}

/** Local midnight of a YYYY-MM-DD (new Date("YYYY-MM-DD") would be UTC). */
export function localMidnight(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y!, m! - 1, d).getTime();
}

/**
 * Wake timestamp for a snooze-form commit: `h`/`d` are exact relative offsets
 * (1d = 24h from now — the re-confirmed Mac semantics), `t` is the
 * morning-anchored day (8AM LOCAL on the +N calendar day — a snooze "for
 * days" should greet the user in the morning, not at midnight). Built from
 * local calendar components (not midnight + 8h) so a DST shift between
 * midnight and 8AM still yields the wall-clock 8AM.
 */
export function wakeAt(now: number, n: number, unit: "h" | "d" | "t"): number {
  if (unit === "h") return now + n * 3_600_000;
  if (unit === "d") return now + n * 86_400_000;
  const [y, m, d] = addDays(now, n).split("-").map(Number);
  return new Date(y!, m! - 1, d, 8).getTime();
}

export const WAKE_PRESETS = ["1h", "4h", "tomorrow", "3d", "7d"] as const satisfies readonly WakePreset[];
// Compile-time completeness assertion, not dead code: a WakePreset left out above fails here.
const _WAKE_PRESETS_COMPLETE: Exclude<WakePreset, (typeof WAKE_PRESETS)[number]> extends never ? true : false = true;

export function isWakePreset(x: string): x is WakePreset {
  return WAKE_PRESETS.some((p) => p === x);
}

/**
 * Phone snooze presets: hours are exact; day presets are morning-anchored
 * (the `t` unit: tomorrow = next day, 3d/7d = +3/+7, all at 8AM local).
 */
export function presetWakeAt(now: number, preset: WakePreset): number {
  if (preset === "1h") return wakeAt(now, 1, "h");
  if (preset === "4h") return wakeAt(now, 4, "h");
  return wakeAt(now, preset === "tomorrow" ? 1 : preset === "3d" ? 3 : 7, "t");
}

/** A snoozed session whose wake moment has passed — a full attention event. */
export function isDue(until: number, now: number): boolean {
  return until <= now;
}

/** Compact "how long ago" for the wake banner: 3d / 16h / 5m (never 0m). */
export function snoozeSpan(snoozedAt: number, now: number): string {
  const span = now - snoozedAt;
  return span >= 86_400_000
    ? `${Math.round(span / 86_400_000)}d`
    : span >= 3_600_000
      ? `${Math.round(span / 3_600_000)}h`
      : `${Math.max(1, Math.round(span / 60_000))}m`;
}

/**
 * The line echoed above claude's UI in an auto-reopened wake window, so
 * walking into it later explains why the window exists.
 */
export function wakeBanner(snoozedAt: number, now: number): string {
  return `-- snooze wake: snoozed ${snoozeSpan(snoozedAt, now)} ago, due now - reopened automatically --`;
}

// ── section derivation ────────────────────────────────────────────────────

/** Which section a session renders in right now. null = History, off the sidebar. */
export function sectionOf(s: InboxSession, now: number): Section | null {
  if (s.archivedAt) {
    if (s.empty) return null;
    return now - s.archivedAt < 86_400_000 ? "done" : null; // >24h → History
  }
  if (s.disposition) {
    if (s.disposition.kind === "snoozed" && s.disposition.until <= now) {
      return "needs-you"; // woken — full attention event
    }
    return "parked";
  }
  if (s.running) {
    if (s.running.finishAt > now) return "running";
    return "needs-you"; // finished while unattended — the timestamp IS the transition
  }
  // Every live session sitting at a prompt is unfinished business: it files
  // under Needs You until dispatched — reply, snooze, block, or archive. (A
  // neutral OPEN bucket for prompt-sitters existed briefly; lived-with verdict
  // was that it just hid rows that still wanted a decision.)
  return "needs-you";
}

/** Effective "in this state since" for age display (accounts for derived flips). */
export function effectiveSince(s: InboxSession, now: number): number {
  if (s.running && s.running.finishAt <= now && !s.disposition && !s.archivedAt) {
    return s.running.finishAt; // finished while unattended — age from finish
  }
  if (s.disposition?.kind === "snoozed" && s.disposition.until <= now) {
    return s.disposition.until; // age from the wake moment
  }
  return s.since;
}

export function isWoken(s: InboxSession, now: number): boolean {
  return !s.archivedAt && s.disposition?.kind === "snoozed" && s.disposition.until <= now;
}

/**
 * The ⏰ woke mark, shared by the sidebar and portkey: a Needs You row whose
 * snooze came due, until the user's first reply after the wake (for a
 * prompted wake, the first reply after the prompt's turn).
 */
export function showsWokeMark(s: InboxSession, now: number): boolean {
  return sectionOf(s, now) === "needs-you" && (isWoken(s, now) || !!s.fromSnooze);
}

export interface InboxSections {
  needsYou: InboxSession[];
  running: InboxSession[];
  parked: InboxSession[];
  done: InboxSession[];
}

export function deriveSections(sessions: InboxSession[], now: number): InboxSections {
  const by = (sec: Section) => sessions.filter((s) => sectionOf(s, now) === sec);
  // running sorts longest-first on the same anchor its age displays
  // (script-waiters age from the handover, turns from the prompt)
  const runningSince = (s: InboxSession) => s.scriptSince ?? s.since;
  return {
    // oldest-ignored first, whatever the reason: the question/approval glyph
    // on the row says what kind of reply is due, the order says how long
    // you've owed it
    needsYou: by("needs-you").sort((a, b) => effectiveSince(a, now) - effectiveSince(b, now)),
    running: by("running").sort((a, b) => runningSince(a) - runningSince(b)),
    // snoozed before blocked; snoozed by wake (soonest first), blocked by
    // time spent blocked (least first)
    parked: by("parked").sort((a, b) => {
      const ad = a.disposition!;
      const bd = b.disposition!;
      if (ad.kind !== bd.kind) return ad.kind === "snoozed" ? -1 : 1;
      if (ad.kind === "snoozed" && bd.kind === "snoozed") return ad.until - bd.until;
      return bd.at - ad.at;
    }),
    done: by("done").sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)),
  };
}

// ── store composition ─────────────────────────────────────────────────────

import type { InboxStore } from "./inbox-store";

/**
 * Authored facts (disposition, archived, autoResumed) live in their own
 * tables; the activity snapshot must never shadow them.
 */
export function stripOverlay(s: InboxSession): InboxSession {
  const { disposition, archivedAt, autoResumed, group, ...rest } = s;
  return rest;
}

/**
 * Refresh `unread` from the monitor's live attention flags. The snapshot's
 * copy is one discovery tick behind (monitor → state.json → discovery →
 * snapshot), so the window name would drop ⚡ seconds before the row did;
 * reading state.json per paint closes that gap. Pane-less rows keep the
 * snapshot value — they have no pane to key on.
 */
export function overlayAttention(sessions: InboxSession[], flags: Record<string, { needsAttention: boolean }>): void {
  for (const s of sessions) {
    if (s.real) s.unread = flags[s.real.paneId]?.needsAttention || undefined;
  }
}

/** Compose render state: snapshot rows + authored overlay from the tables. */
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
        ? { kind: "snoozed", until: d.until!, at: d.createdAt }
        : { kind: "blocked", note: d.note ?? "", at: d.createdAt };
    s.autoResumed = d.autoResumed;
  }
  for (const [id, at] of store.archivedAt()) {
    const s = byId.get(id);
    if (s) s.archivedAt = at;
  }
  return sessions;
}
