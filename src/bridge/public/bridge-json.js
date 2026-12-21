// The one place portkey trusts the shape of a bridge body (docs/portkey.md § Typed bridge
// responses). Imports nothing, so the report page can use it without the inbox's modules.

/**
 * A bridge body's JSON as the type its caller declares, or a copy of one the page saved.
 * server.ts writes each body with the same src/types.ts type the caller names, so the
 * shape is checked at both ends of the wire, not here.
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
