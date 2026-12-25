/** What is left unsent in each session's composer, kept in localStorage: the text, and the Mac draft it copied. */
import { traceCatch } from "./trace.js";

// Drafts survive leaving the thread, a reload and iOS evicting the app. Saved from syncHasText, which
// every change to the box calls, so a send (value → "") clears the entry too.
const DRAFTS_KEY = "claude0-drafts";
/** @returns {Record<string, { text: string, at: number }>} */
export function readDrafts() {
  /** @type {Record<string, { text: string, at: number }>} */
  const drafts = {};
  try {
    for (const [sid, d] of storedEntries(DRAFTS_KEY))
      if (d && typeof d === "object" && "text" in d && typeof d.text === "string" && "at" in d && typeof d.at === "number")
        drafts[sid] = { text: d.text, at: d.at };
  } catch (err) {
    traceCatch(err);
  }
  return drafts;
}
/**
 * Each value is unchecked.
 * @param {string} key
 * @returns {[string, unknown][]}
 */
function storedEntries(key) {
  const v = JSON.parse(localStorage.getItem(key) || "null");
  return v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v) : [];
}
// Session id → the Mac draft text "use" copied into its composer. The Mac-draft row stays hidden for
// that text until the user empties the composer or the Mac draft changes, and a send carries it as
// `usedDraft` so the bridge cuts the Mac copy instead of stashing it.
const MAC_USED_KEY = "claude0-mac-used";
// Session id → a sent copy, which hides the row until the stream shows the Mac's box without it. Out
// here so it survives a composer remount during the request.
/** @type {Map<string | null, string>} */
export const sentMacUsed = new Map();
/** @returns {Record<string, string>} */
export function readMacUsed() {
  /** @type {Record<string, string>} */
  const used = {};
  try {
    for (const [sid, text] of storedEntries(MAC_USED_KEY)) if (typeof text === "string") used[sid] = text;
  } catch (err) {
    traceCatch(err);
  }
  return used;
}
// Whitespace-free, because the bridge infers a draft's line breaks from the pane's width
// (`draftText`): a resized pane re-reads the same draft differently.
/** @param {string} a @param {string} b */
export function sameDraftText(a, b) {
  return a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
}
/** @param {string | null} sid @param {string} text */
export function setMacUsed(sid, text) {
  if (!sid) return;
  try {
    const used = readMacUsed();
    if (text) used[sid] = text;
    else delete used[sid];
    localStorage.setItem(MAC_USED_KEY, JSON.stringify(used));
  } catch (err) {
    traceCatch(err);
  }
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
