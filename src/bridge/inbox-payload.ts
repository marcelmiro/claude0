/**
 * Inbox sections for the /sessions payload (ADR 13). The store (composeSessions → deriveSections)
 * alone decides them, so the sidebar and the phone can't disagree; the bridge's own discovery
 * places only a session the daemon hasn't snapshotted yet.
 */
import { deriveSections, effectiveSince, showsWokeMark, type InboxSession } from "../core/inbox-model";

import type { InboxRowMeta, Section, Session } from "../types";

export interface DiscoverySeen {
  status: Session["status"];
  live: boolean;
  /** A pending approval, question or dialog, or an unread ⚡. */
  needsYou: boolean;
  /**
   * A newborn row's age anchor. Must not change across recomputes: a fresh `now` each pass makes
   * every payload differ, so every recompute is pushed for as long as a newborn exists.
   */
  since?: number;
}

function metaOf(s: InboxSession, section: Section, now: number): InboxRowMeta {
  const m: InboxRowMeta = {
    section,
    since:
      section === "done"
        ? (s.archivedAt ?? s.since)
        : section === "parked" && s.disposition
          ? s.disposition.at
          : section === "running" && s.scriptSince
            ? s.scriptSince
            : effectiveSince(s, now),
  };
  if (s.runFrom !== undefined && (section === "needs-you" || section === "running")) m.runFrom = s.runFrom;
  if (s.disposition?.kind === "snoozed" && s.disposition.until > now) {
    m.wakeAt = s.disposition.until;
    if (s.disposition.prompt) m.wakePrompt = s.disposition.prompt;
  }
  if (s.disposition?.kind === "blocked") m.note = s.disposition.note;
  if (showsWokeMark(s, now)) m.woken = true;
  return m;
}

interface InboxRow {
  id: string;
  meta: InboxRowMeta;
  /** Absent for a session only discovery has seen. */
  snapshot?: InboxSession;
}

/**
 * Sections in display order, each followed by its newborns: sessions born since the daemon's last
 * snapshot, placed by their status. One that is neither running, at a prompt nor flagged
 * pending/unread stays out of the inbox.
 */
export function orderInboxRows(composed: InboxSession[], discovery: Map<string, DiscoverySeen>, now: number): InboxRow[] {
  const sections = deriveSections(composed, now);
  const inInbox = new Set(composed.map((s) => s.id));
  type Newborn = { id: string; since: number };
  const newborn: { "needs-you": Newborn[]; running: Newborn[] } = { "needs-you": [], running: [] };
  for (const [id, d] of discovery) {
    if (inInbox.has(id)) continue;
    const born = { id, since: d.since ?? now };
    if (d.live && d.status === "running") newborn.running.push(born);
    else if ((d.live && (d.status === "waiting" || d.status === "ready")) || d.needsYou) {
      newborn["needs-you"].push(born);
    }
  }
  const out: InboxRow[] = [];
  const pushSection = (list: InboxSession[], section: Section, extras: Newborn[] = []) => {
    for (const s of list) out.push({ id: s.id, meta: metaOf(s, section, now), snapshot: s });
    for (const b of extras) out.push({ id: b.id, meta: { section, since: b.since } });
  };
  pushSection(sections.needsYou, "needs-you", newborn["needs-you"]);
  pushSection(sections.running, "running", newborn.running);
  pushSection(sections.parked, "parked");
  pushSection(sections.done, "done");
  return out;
}
