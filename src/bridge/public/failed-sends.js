import { signal } from "@preact/signals";
import { traceCatch } from "./trace.js";

/** @typedef {{ kind: "image" | "file", name: string, blob?: Blob, url?: string }} Attachment */
/** @typedef {Attachment & { blob: Blob }} HeldAttachment */
/** @typedef {HeldAttachment & { url: string }} TrayAttachment `url`: the object URL its thumbnail shows */
/**
 * `keepFailed` adds `reason`, `uncertain` and `retrying`; `at`: when it last went out. Items read back from storage have no `blob`.
 * @typedef {{ id: string, sid: string, title: string, text: string, items: Attachment[], dictated: import("../../types").DictatedText[], after: number, reason?: string | number, uncertain?: boolean, retrying?: boolean, at?: number }} FailedSend
 * @typedef {Omit<FailedSend, "items"> & { items: HeldAttachment[] }} SendableMessage a message whose files are all in memory, so it can go out
 */

const KEY = "claude0-failed-sends";
/** @returns {FailedSend[]} */
function readFailures() {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || "null");
    /** @type {unknown[]} */
    const list = Array.isArray(stored) ? stored : [];
    return list.flatMap((v) => storedFailure(v) ?? []);
  } catch (err) {
    traceCatch(err);
    return [];
  }
}
/**
 * Null when it isn't one.
 * @param {unknown} v
 * @returns {FailedSend | null}
 */
function storedFailure(v) {
  if (!v || typeof v !== "object") return null;
  if (!("id" in v) || typeof v.id !== "string" || !("sid" in v) || typeof v.sid !== "string") return null;
  if (!("title" in v) || typeof v.title !== "string" || !("text" in v) || typeof v.text !== "string") return null;
  if (!("after" in v) || typeof v.after !== "number") return null;
  /** @type {unknown[]} */
  const items = !("items" in v) ? [] : Array.isArray(v.items) ? v.items : [null];
  /** @type {unknown[]} */
  const dictated = "dictated" in v && Array.isArray(v.dictated) ? v.dictated : [];
  const reason = "reason" in v && (typeof v.reason === "string" || typeof v.reason === "number") ? v.reason : undefined;
  return {
    id: v.id,
    sid: v.sid,
    title: v.title,
    text: v.text,
    // An item of another shape stays as a nameless file with no blob, so the send still needs a
    // reattach before a retry.
    items: items.map((a) =>
      a && typeof a === "object" && "kind" in a && (a.kind === "image" || a.kind === "file") && "name" in a && typeof a.name === "string"
        ? { kind: a.kind, name: a.name, url: "url" in a && typeof a.url === "string" ? a.url : undefined }
        : { kind: "file", name: "attachment" },
    ),
    dictated: dictated.flatMap((d) =>
      d && typeof d === "object" && "raw" in d && typeof d.raw === "string" && "final" in d && typeof d.final === "string"
        ? [{ id: !("id" in d) ? undefined : typeof d.id === "string" ? d.id : null, raw: d.raw, final: d.final }]
        : [],
    ),
    after: v.after,
    reason,
    uncertain: "uncertain" in v && typeof v.uncertain === "boolean" ? v.uncertain : undefined,
    at: "at" in v && typeof v.at === "number" ? v.at : undefined,
  };
}

export const failedSends = signal(readFailures());
export const reviewFrom = signal(
  /** @type {{ id: string, from: string | null, title: string | null, notice: string, session?: import("../../types").SessionRow | null } | null} */ (
    null
  ),
);

/** @param {FailedSend[]} entries */
function saveFailures(entries) {
  failedSends.value = entries;
  // Files stay in memory only, but their names are saved: after an iOS eviction the send needs its
  // files reattached, so a retry can't silently leave part of a message out.
  try {
    if (entries.length)
      localStorage.setItem(
        KEY,
        JSON.stringify(entries, (key, /** @type {unknown} */ value) => (key === "blob" || key === "retrying" ? undefined : value)),
      );
    else localStorage.removeItem(KEY);
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * @param {Response} response
 * @param {Record<string, unknown>} data
 */
export function uncertainFailure(response, data) {
  if (response.status >= 500) return data.ok !== false || data.applied !== false;
  return response.status === 408 || (response.ok && data.ok !== false);
}

/**
 * @param {FailedSend} message
 * @param {Pick<FailedSend, "reason" | "uncertain" | "retrying">} failure
 */
export function keepFailed(message, failure) {
  saveFailures([...failedSends.value.filter((m) => m.id !== message.id), { ...message, ...failure }]);
}

/** @param {FailedSend} message */
export function forgetFailed(message) {
  saveFailures(failedSends.value.filter((m) => m.id !== message.id));
}

// The bridge types one keystroke sequence at a time into a pane, so a second POST waits for the first
// response, not for the whole Claude turn.
export const sendInFlight = (/** @type {string | null} */ sid) => failedSends.value.some((m) => m.sid === sid && m.retrying);

// Saved as unconfirmed before the draft is cleared: only this page knows a request is live, and iOS
// may evict it mid-POST.
/**
 * @param {FailedSend} message
 * @param {string | null} sid
 * @returns {message is SendableMessage}
 */
export function beginSend(message, sid) {
  if (message.sid !== sid || sendInFlight(sid) || message.items.some((a) => !a.blob)) return false;
  // A second tap on the same Retry is a no-op.
  if (message.reason && !failedSends.value.includes(message)) return false;
  message.at = Date.now();
  keepFailed(message, { retrying: true, reason: "Delivery unconfirmed", uncertain: true });
  return true;
}

// Blob URLs belong to a mounted tray or an optimistic bubble, and navigation revokes them: never store
// one in a draft or a failed send.
export const withUrls = (/** @type {HeldAttachment[]} */ items) => items.map((a) => ({ ...a, url: URL.createObjectURL(a.blob) }));
/**
 * @template {Attachment} T
 * @param {T[]} items
 * @returns {Pick<T, "kind" | "name" | "blob">[]}
 */
export const withoutUrls = (items) => items.map(({ kind, name, blob }) => ({ kind, name, blob }));
/** @type {Map<string, HeldAttachment[]>} */
const staged = new Map();

/**
 * @param {string | null} sid
 * @param {HeldAttachment[]} items
 */
export function stageFiles(sid, items) {
  if (sid && items.length) staged.set(sid, [...(staged.get(sid) || []), ...items]);
}

/** @param {string} sid */
export function takeFiles(sid) {
  const items = staged.get(sid) || [];
  staged.delete(sid);
  return withUrls(items);
}
