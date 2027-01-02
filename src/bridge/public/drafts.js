/** What is left unsent in each session's composer: the text in localStorage, the files in a cache of their own. */
import { traceCatch } from "./trace.js";

// Drafts survive leaving the thread, a reload and iOS evicting the app. Saved from syncHasText, which
// every change to the box calls, so a send (value → "") clears the entry too.
const DRAFTS_KEY = "claude0-drafts";
/** @returns {Record<string, { text: string, at: number }>} */
export function readDrafts() {
  /** @type {Record<string, { text: string, at: number }>} */
  const drafts = {};
  try {
    /** @type {unknown} */
    const stored = JSON.parse(localStorage.getItem(DRAFTS_KEY) || "null");
    if (!stored || typeof stored !== "object") return drafts;
    /** @type {[string, unknown][]} */
    const entries = Object.entries(stored);
    for (const [sid, d] of entries)
      if (d && typeof d === "object" && "text" in d && typeof d.text === "string" && "at" in d && typeof d.at === "number")
        drafts[sid] = { text: d.text, at: d.at };
  } catch (err) {
    traceCatch(err);
  }
  return drafts;
}
/** @param {string | null} sid @param {string} text */
export function saveDraft(sid, text) {
  if (!sid) return;
  try {
    const drafts = readDrafts();
    if (text.trim()) drafts[sid] = { text, at: Date.now() };
    else delete drafts[sid];
    const ids = Object.entries(drafts)
      .sort(([, a], [, b]) => b.at - a.at)
      .map(([id]) => id);
    for (const id of ids.slice(20)) delete drafts[id];
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
  } catch (err) {
    traceCatch(err);
  }
}

/** @param {string} text @param {string} [typed] */
export const above = (text, typed = "") => (typed.trim() ? text + "\n\n" + typed : text);

const FILES_CACHE = "claude0-draft-files"; // never "claude0-shell-*": sw.js prunes those on update
const FILES_TTL_MS = 7 * 24 * 60 * 60_000;
const filesOf = (/** @type {string} */ sid) => `/draft-files/${encodeURIComponent(sid)}/`;
const filesStore = () => (typeof caches === "undefined" ? null : caches.open(FILES_CACHE));
/** @param {string} sid @returns {Promise<import("./failed-sends.js").HeldAttachment[]>} */
export async function readDraftFiles(sid) {
  try {
    const store = await filesStore();
    const mine = (await store?.keys())?.filter((r) => new URL(r.url).pathname.startsWith(filesOf(sid))) ?? [];
    mine.sort((a, b) => a.url.localeCompare(b.url));
    const found = await Promise.all(
      mine.map(async (r) => {
        const kept = await store?.match(r);
        const name = decodeURIComponent(kept?.headers.get("x-name") ?? "");
        const kind = kept?.headers.get("x-kind") === "file" ? /** @type {const} */ ("file") : /** @type {const} */ ("image");
        return kept ? [{ kind, name, blob: await kept.blob() }] : [];
      }),
    );
    return found.flat();
  } catch (err) {
    traceCatch(err);
    return [];
  }
}
/** One write at a time: two at once would leave a mix. */
let writing = Promise.resolve();
/** @param {string} sid @param {import("./failed-sends.js").HeldAttachment[]} items */
export function saveDraftFiles(sid, items) {
  writing = writing.then(async () => {
    try {
      const store = await filesStore();
      if (!store) return;
      for (const r of await store.keys()) {
        const old = Date.now() - Number((await store.match(r))?.headers.get("x-saved-at")) > FILES_TTL_MS;
        if (old || new URL(r.url).pathname.startsWith(filesOf(sid))) await store.delete(r);
      }
      for (const [i, { kind, name, blob }] of items.entries()) {
        const headers = {
          "content-type": blob.type || "application/octet-stream",
          "x-kind": kind,
          "x-name": encodeURIComponent(name),
          "x-saved-at": String(Date.now()),
        };
        await store.put(filesOf(sid) + String(i).padStart(3, "0"), new Response(blob, { headers }));
      }
    } catch (err) {
      traceCatch(err); // storage is full or refused: they stay for as long as the page does
    }
  });
}
