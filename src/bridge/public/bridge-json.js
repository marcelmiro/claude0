// The one place portkey trusts the shape of a bridge body (docs/portkey.md § Typed bridge
// responses). Imports nothing, so the report page can use it without the inbox's modules.

/**
 * A bridge body's JSON as the type its caller declares. server.ts writes each body with the
 * same src/types.ts type the caller names, so the shape is checked at both ends of the wire,
 * not here.
 * @template T
 * @param {string} text
 * @returns {T}
 */
export const bridgeBody = (text) => /** @type {T} */ (JSON.parse(text));

/**
 * A bridge response's body (`bridgeBody`).
 * @template T
 * @param {Response} r
 * @returns {Promise<T>}
 */
export const bridgeJson = async (r) => bridgeBody(await r.text());

/** The shell build this page runs: index.html's claude0-build meta, which the bridge stamps (`shellBuild`, server.ts); "" without one. */
export const pageBuild = () => globalThis.document?.querySelector('meta[name="claude0-build"]')?.getAttribute("content") ?? "";

/** A bridge body kept for a later page life, stamped with the build that saved it (`savedBody`). @param {unknown} body */
export const saveBody = (body) => JSON.stringify({ build: pageBuild(), body });

/**
 * A body `saveBody` kept, or null when there is none or another build saved it: only the build
 * that wrote it was typed against it, so a newer shell starts from a fresh fetch instead.
 * @template T
 * @param {string | null | undefined} text
 * @returns {T | null}
 */
export function savedBody(text) {
  if (!text) return null;
  /** @type {{ build?: unknown, body?: T } | null} */
  const saved = bridgeBody(text);
  return saved?.build && saved.build === pageBuild() && saved.body !== undefined ? saved.body : null;
}
