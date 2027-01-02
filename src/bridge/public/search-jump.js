import { isInterruptText } from "/message-text.js";

// Finds, in the active branch, the passage a History row showed (docs/search.md § Opening a result).
const compact = (/** @type {string} */ s) => s.replace(/\s+/g, " ").trim();

// A snippet can start or end in the neighbouring turn. Prefer the longest agreement
// inside this one. The first equal match wins, so an append doesn't move a hit.
/**
 * @param {string} text
 * @param {{ word: string, before: string, after: string }} target
 * @returns {{ start: number, score: number } | null}
 */
export function passage(text, { word, before, after }) {
  let best = null;
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + word.length)) {
    if (i && /[\p{L}\p{N}]/u.test(text[i - 1] ?? "")) continue;
    const end = i + word.length;
    const left = Math.min(before.length, i);
    const right = Math.min(after.length, text.length - end);
    if (!before.endsWith(text.slice(i - left, i)) || !after.startsWith(text.slice(end, end + right))) continue;
    if (!best || left + right > best.score) best = { start: i, score: left + right };
  }
  return best;
}

/**
 * @param {import("../../types").TranscriptTurn[]} turns
 * @param {{ passage?: import("../../types").SearchMatch["passage"] } | null} jump
 */
export function resolveSearchHit(turns, jump) {
  const { text = "", hits = [] } = jump?.passage ?? {};
  const [from, to] = hits[0] ?? [0, 0];
  if (from === to) return null;
  const target = {
    word: text.slice(from, to),
    before: text.slice(0, from).replace(/^…/, "").trimStart(),
    after: text.slice(to).replace(/…$/, "").trimEnd(),
  };
  let best = null;
  for (const [index, t] of turns.entries()) {
    if (t.command || t.bash || t.teammate || t.compactSummary || t.taskNotice) continue;
    for (const b of t.content) {
      if (b.type !== "text" || (t.role === "user" && isInterruptText(b.text))) continue;
      const match = passage(compact(b.text), target);
      if (match && (!best || match.score > best.score)) best = { ...target, index, score: match.score };
    }
  }
  return best;
}
