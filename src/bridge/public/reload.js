// What a reload brings back (docs/portkey.md § A reload). Each part of the page says what it shows as the page goes, and
// takes that back as it is first drawn again.
import { bridgeBody } from "./bridge-json.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {typeof import("./state.js")} State
 * @typedef {{
 *   thread: { sid: string, from: number, spot: import("./reading-position.js").Spot },
 *   folds: string[],
 *   over: { sid: string, files: boolean, work: boolean, diff: State["diffView"]["value"], agent: State["openSubagent"]["value"], hit: State["searchJump"]["value"], old: State["historySession"]["value"] },
 *   scrolls: Record<string, number>,
 *   search: { q: string, repo: string },
 *   picker: string,
 *   keys: { place: "list" | "messages" | "box", row: string },
 * }} Kept
 *   `thread.from`: the first turn drawn. `folds`: the open ones. `over`: the pages over a session, its search hit, and the
 *   session itself when only search still lists it. `scrolls`: by page.
 */

const KEY = "claude0-reload"; // in sessionStorage: a reload keeps it, a new start of the app doesn't
const SHAPE = 1; // one more when `Kept` changes: what another build wrote is read as it is
const KEEP_MS = 10 * 60_000; // iOS drops a page in the background and loads it again hours later

/** @type {Map<string, () => unknown>} */
const says = new Map();
/** @returns {Partial<Kept>} */
function read() {
  if (typeof sessionStorage === "undefined") return {};
  try {
    const text = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    /** @type {{ shape: number, at: number, kept: Partial<Kept> } | null} */
    const saved = text ? bridgeBody(text) : null;
    return saved?.shape === SHAPE && Date.now() - saved.at < KEEP_MS ? saved.kept : {};
  } catch (err) {
    traceCatch(err);
    return {};
  }
}
const kept = read();

/** @template {keyof Kept} K @param {K} what @param {() => Kept[K] | null} say null: nothing to keep */
export const overReload = (what, say) => void says.set(what, say);
/** Once: after that it is the page's own again. @template {keyof Kept} K @param {K} what @returns {Kept[K] | undefined} */
export function shownBefore(what) {
  const was = kept[what];
  delete kept[what];
  return was;
}

function save() {
  if (!says.size) return;
  try {
    const now = Object.fromEntries([...says].map(([what, say]) => [what, say() ?? undefined]));
    sessionStorage.setItem(KEY, JSON.stringify({ shape: SHAPE, at: Date.now(), kept: now }));
  } catch (err) {
    traceCatch(err);
  }
}
if (typeof document !== "undefined") {
  addEventListener("pagehide", save);
  // iOS can drop a page it has hidden without another word.
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && save());
}
