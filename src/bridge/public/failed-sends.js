// A failed request owns its exact message, separate from whatever is now in the composer.
import { signal } from "@preact/signals";

/** @typedef {{ kind: "image" | "file", name: string, blob?: Blob, url?: string }} Attachment */
/** @typedef {Attachment & { blob: Blob }} HeldAttachment An attachment whose file is in memory. */
/** @typedef {HeldAttachment & { url: string }} TrayAttachment An attachment staged in the composer: its file, and the object URL its thumbnail shows. */
/**
 * A message as the composer sends it; `keepFailed` adds `reason`, `uncertain` and
 * `retrying`. Items read back from storage have no `blob`.
 * @typedef {{ id: string, sid: string, title: string, text: string, items: Attachment[], usedDraft?: string, dictated: { id?: string | null, raw: string, final: string }[], after: number, reason?: string | number, uncertain?: boolean, retrying?: boolean }} FailedSend
 * @typedef {Omit<FailedSend, "items"> & { items: HeldAttachment[] }} SendableMessage a message whose files are all in memory, so it can go out
 */

const KEY = "claude0-failed-sends";
/** @returns {FailedSend[]} */
function readFailures() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "null") || [];
  } catch {
    return [];
  }
}

export const failedSends = signal(readFailures());
// View opens the original thread with a way back
export const reviewFrom = signal(
  /** @type {{ id: string, from: string | null, title: string | null, notice: string, session?: import("../../types").SessionRow | null } | null} */ (
    null
  ),
);

/** @param {FailedSend[]} entries */
function saveFailures(entries) {
  failedSends.value = entries;
  // Files stay in memory. After an iOS eviction keep the text and require reattachment,
  // even for an empty caption, so a retry can never silently omit part of a message.
  try {
    if (entries.length)
      localStorage.setItem(
        KEY,
        JSON.stringify(entries, (key, value) => (key === "blob" || key === "retrying" ? undefined : value)),
      );
    else localStorage.removeItem(KEY);
  } catch {
    /* Storage unavailable — keep the full message for this page life. */
  }
}

/**
 * @param {Response} response
 * @param {Record<string, unknown>} data the response's JSON body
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

// The bridge types one keystroke sequence at a time into a pane. A second POST
// must wait for the first response, not for the entire Claude turn to finish.
export const sendInFlight = (/** @type {string | null} */ sid) => failedSends.value.some((m) => m.sid === sid && m.retrying);

// Persist before clearing the draft. Only this page knows there's a live request.
// An eviction mid-POST leaves an unconfirmed message requiring explicit review.
/**
 * @param {FailedSend} message
 * @param {string | null} sid
 * @returns {message is SendableMessage}
 */
export function beginSend(message, sid) {
  if (message.sid !== sid || sendInFlight(sid) || message.items.some((a) => !a.blob)) return false;
  // Claim a retry synchronously. A second tap on the same button is a no-op.
  if (message.reason && !failedSends.value.includes(message)) return false;
  keepFailed(message, { retrying: true, reason: "Delivery unconfirmed", uncertain: true });
  return true;
}

// Blob URLs belong to a mounted tray or an optimistic bubble. Navigation revokes
// those URLs. Neither an unfinished draft nor a failed upload stores them.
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
