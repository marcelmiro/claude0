/**
 * Client error caps, shared by portkey (served to the browser as `/client-errors.js`) and the
 * bridge's `POST /client/errors` (docs/portkey.md § Client errors). The phone clears what it
 * posted once the bridge answers, so the bridge must read every entry a full queue sends.
 */

/** @typedef {import("../../types").ClientError} ClientError */

/** Entries queued on the phone (newest kept), and so the most one post carries. */
export const CLIENT_ERROR_QUEUE_CAP = 20;

/**
 * Each text field's cap in characters: the phone caps message and stack, the bridge every field.
 * @type {Record<Exclude<keyof ClientError, "kind">, number>}
 */
export const CLIENT_ERROR_FIELD_CAPS = { message: 500, stack: 2_000, source: 300, at: 40, screen: 40, build: 40 };
