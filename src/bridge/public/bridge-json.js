// docs/portkey.md § Typed bridge responses. Imports nothing, so the report page can use it without
// the inbox's modules.

/**
 * Trusted, not checked: server.ts writes each body with the same src/types.ts type the caller names.
 * @template T
 * @param {string} text
 * @returns {T}
 */
export const bridgeBody = (text) => /** @type {T} */ (JSON.parse(text));

/**
 * @template T
 * @param {Response} r
 * @returns {Promise<T>}
 */
export const bridgeJson = async (r) => bridgeBody(await r.text());

/** index.html's claude0-build meta, which the bridge stamps (`shellBuild`, server.ts); "" without one. */
export const pageBuild = () => globalThis.document?.querySelector('meta[name="claude0-build"]')?.getAttribute("content") ?? "";

/** @param {unknown} body */
export const saveBody = (body) => JSON.stringify({ build: pageBuild(), body });

/**
 * Null when there is none or another build saved it: its type holds only in the build that wrote it.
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
