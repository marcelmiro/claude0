import { extractTicketId } from "./git";
import type { Session } from "../types";

/**
 * Adds ` 2`, ` 3`… to a name several sessions share. The earliest-named one (lowest `order`, see
 * `nameOrder`) keeps the base name, so an existing session is never renamed under you; ids without an
 * order follow, by id. Input order and status must not matter, or surfaces would show different suffixes.
 */
export function disambiguateNames(items: Array<{ id: string; name: string }>, order?: Map<string, number>): Map<string, string> {
  const out = new Map<string, string>();
  for (const { id, name } of items) out.set(id, name);
  // The same session can appear on several panes; that is not a collision.
  const byName = new Map<string, string[]>(); // name → distinct sessionIds
  const seenPerName = new Map<string, Set<string>>();
  for (const { id, name } of items) {
    if (!name) continue;
    let seen = seenPerName.get(name);
    let ids = byName.get(name);
    if (!seen || !ids) {
      seen = new Set();
      ids = [];
      seenPerName.set(name, seen);
      byName.set(name, ids);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  // Reserve every base name first, so a suffix can't produce a name that already exists (an AI name can be "Foo 2").
  const used = new Set(byName.keys());
  for (const [name, ids] of byName) {
    if (ids.length < 2) continue;
    const rank = (id: string) => order?.get(id) ?? Infinity;
    const ordered = [...ids].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
    for (const id of ordered.slice(1)) {
      let n = 2;
      while (used.has(`${name} ${n}`)) n++;
      const candidate = `${name} ${n}`;
      used.add(candidate);
      out.set(id, candidate);
    }
  }
  return out;
}

const SNIPPET_MAX = 80;

/** One line, for use as a temporary session title. */
export function snippet(text: string): string {
  const one = (text || "").replace(/\s+/g, " ").trim();
  return one.length > SNIPPET_MAX ? `${one.slice(0, SNIPPET_MAX - 1)}…` : one;
}

/** Suffixes collisions within each repo. Every surface must go through this, so a colliding pair gets the same suffixes everywhere. */
export function disambiguateByRepo(
  items: Array<{ id: string; name: string; repo: string }>,
  order?: Map<string, number>,
): Map<string, string> {
  const byRepo = new Map<string, Array<{ id: string; name: string }>>();
  for (const { id, name, repo } of items) {
    const bucket = byRepo.get(repo);
    if (bucket) bucket.push({ id, name });
    else byRepo.set(repo, [{ id, name }]);
  }
  const out = new Map<string, string>();
  for (const bucket of byRepo.values()) {
    for (const [id, name] of disambiguateNames(bucket, order)) out.set(id, name);
  }
  return out;
}

export function buildSessionLabel(session: Session): string {
  const ticket = extractTicketId(session.branch);
  const name = session.name;
  if (ticket && name) return `${ticket} · ${name}`;
  if (ticket) {
    let suffix = session.branch.includes("/") ? session.branch.split("/").pop()! : session.branch;
    suffix = suffix.replace(new RegExp(`^${ticket}-?`, "i"), "");
    return suffix ? `${ticket} · ${suffix}` : ticket;
  }
  if (name) return name;
  return session.branch;
}
