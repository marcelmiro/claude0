// Finds, in the active branch, the passage History's snippet showed. The snippet is for the one
// word that won ranking (docs/search.md), even when the query has others.
/**
 * @param {string} snippet
 * @param {string} query
 * @param {import("../../types").MatchField | undefined} field
 * @returns {{ start: number, word: string } | null}
 */
export function snippetHit(snippet, query, field) {
  for (const term of query.split(/\s+/)) {
    if (!term || /^repo:/i.test(term)) continue;
    if (field === "content") {
      // Must match like cutSnippet: "eng-2687" can match "ENG 2687", "auth" can't match "oauth".
      const tokens = term.match(/[\p{L}\p{N}]+/gu);
      const lastToken = tokens?.at(-1);
      if (!tokens || !lastToken || (tokens.length === 1 && lastToken.length < 2)) continue;
      const stop = lastToken.length < 2 ? "(?![\\p{L}\\p{N}])" : "";
      const match = new RegExp(`(?<![\\p{L}\\p{N}])${tokens.join("[^\\p{L}\\p{N}]+")}${stop}`, "iu").exec(snippet);
      if (match) return { start: match.index, word: match[0] };
    } else {
      const start = snippet.toLowerCase().indexOf(term.toLowerCase());
      if (start >= 0) return { start, word: snippet.slice(start, start + term.length) };
    }
  }
  return null;
}

const compact = (/** @type {string} */ s) => s.replace(/\s+/g, " ").trim();

// A snippet can start or end in the neighbouring turn. Prefer the longest agreement
// inside this one. The first equal match wins, so an append doesn't move a hit.
/**
 * @param {string} text
 * @param {{ word: string, before: string, after: string, prompt: boolean }} target
 * @returns {{ start: number, score: number } | null}
 */
export function passage(text, { word, before, after, prompt }) {
  let best = null;
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + word.length)) {
    if (!prompt && i && /[\p{L}\p{N}]/u.test(text[i - 1] ?? "")) continue;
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
 * @param {{ query: string, field?: import("../../types").MatchField, snippet?: string } | null} jump
 */
export function resolveSearchHit(turns, jump) {
  if (!jump?.snippet || (jump.field !== "content" && jump.field !== "firstPrompt")) return null;
  const prompt = jump.field === "firstPrompt";
  const snippet = compact(jump.snippet.replace(/^…|…$/g, ""));
  const hit = snippetHit(snippet, jump.query, jump.field);
  if (!hit) return null;
  const before = snippet.slice(0, hit.start);
  const tail = snippet.slice(hit.start + hit.word.length);
  const target = { word: hit.word, before, after: prompt ? tail.replace(/\.\.\.$/, "") : tail, prompt };
  let best = null;
  for (const [index, t] of turns.entries()) {
    if (prompt && t.role !== "user") continue;
    if (t.command || t.bash || t.teammate || t.compactSummary || t.taskNotice) continue;
    for (const b of t.content) {
      if (b.type !== "text" || (t.role === "user" && b.text.startsWith("[Request interrupted"))) continue;
      const match = passage(compact(b.text), target);
      if (match && (!best || match.score > best.score)) best = { ...target, index, score: match.score };
    }
  }
  return best;
}
