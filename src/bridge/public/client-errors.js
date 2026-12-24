/**
 * Caps the phone and the bridge both apply (docs/portkey.md § Client errors). The phone clears what
 * it posted once the bridge answers, so the bridge must read every entry a full queue sends.
 */

/**
 * @typedef {import("../../types").ClientError} ClientError
 * @typedef {import("../../types").CaughtError} CaughtError
 */

/** The newest are kept. Also the most one post carries. */
export const CLIENT_ERROR_QUEUE_CAP = 20;

/**
 * In characters. The phone caps message and stack, the bridge every field.
 * @type {Record<Exclude<keyof ClientError, "kind">, number>}
 */
export const CLIENT_ERROR_FIELD_CAPS = { message: 500, stack: 2_000, source: 300, at: 40, screen: 40, build: 40 };

/** The newest are kept. Also the most one `POST /client/caught` carries. */
export const CAUGHT_BATCH_CAP = 50;

/**
 * In characters.
 * @type {Record<Exclude<keyof CaughtError, "repeats">, number>}
 */
export const CAUGHT_FIELD_CAPS = { at: 40, site: 300, message: 500 };
