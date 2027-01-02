// The one way portkey POSTs (docs/portkey.md § Typed bridge requests). Only the diagnostics
// (net.js, crash.js, trace.js, dictation.js) and the page's goodbye beacon send on their own:
// nothing waits on them, and one that failed must not trace itself.
import { ranOut } from "/net-trace.js";
import { uncertainFailure } from "./failed-sends.js";
import { reasonText } from "./feedback.js";
import { bridgeJson } from "./bridge-json.js";
import { NO_RESPONSE } from "./net.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").BridgePosts} BridgePosts
 * @typedef {import("../../types").SessionVerbBodies} SessionVerbBodies
 */
/**
 * @template R
 * @typedef {R extends { reason?: infer C } ? NonNullable<C> : never} CodeOf the refusal codes a reply can carry
 */
/**
 * `reason` is what to show; `code` is the bridge's own, to compare with. `status` is 0 when no
 * response came (`timedOut`: because the `signal` you passed ran out). `uncertain`: it may have
 * landed anyway.
 * @template R
 * @typedef {{ ok: false, reason: string, code?: CodeOf<R>, status: number, timedOut?: boolean, uncertain: boolean }} PostFailure
 */
/**
 * @template R
 * @typedef {(R & { ok: true }) | PostFailure<R>} PostResult
 */
/**
 * @template {keyof SessionVerbBodies} V
 * @typedef {SessionVerbBodies[V] | (V extends "message" ? FormData : never)} VerbBody a message with attachments goes as form data
 */

/**
 * Never rejects. It worked only when the bridge said `ok: true`, so a proxy's page or a cut-off
 * body reads as uncertain, not done.
 * @template R
 * @param {string} path
 * @param {unknown} body form data, or anything JSON can carry
 * @param {AbortSignal} [signal] default: net.js's 12s timeout
 * @param {string} [sendId] what to ask the bridge about it by, should its answer get lost (confirm-sends.js)
 * @returns {Promise<PostResult<R>>}
 */
async function send(path, body, signal, sendId) {
  try {
    // The browser supplies the multipart boundary for form data.
    const form = body instanceof FormData;
    const r = await fetch(path, {
      method: "POST",
      headers: { ...(!form && { "content-type": "application/json" }), ...(sendId && { "x-send-id": sendId }) },
      body: form ? body : JSON.stringify(body),
      signal,
    });
    /** @type {(R & { ok: true }) | { ok?: false, reason?: CodeOf<R> & string, applied?: false }} */
    let reply = {};
    try {
      reply = await bridgeJson(r);
    } catch (err) {
      traceCatch(err);
    }
    if (r.ok && reply.ok === true) return reply;
    const { reason: code } = reply.ok === true ? {} : reply;
    return {
      ok: false,
      reason: r.ok && !code ? NO_RESPONSE : `${reasonText({ reason: code }, r.status)}`,
      code,
      status: r.status,
      uncertain: uncertainFailure(r, reply),
    };
  } catch (err) {
    traceCatch(err);
    return { ok: false, reason: NO_RESPONSE, status: 0, timedOut: ranOut(signal), uncertain: true };
  }
}

/**
 * @template {keyof BridgePosts} P
 * @param {P} path
 * @param {BridgePosts[P]["body"]} body
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<PostResult<BridgePosts[P]["reply"]>>}
 */
export const post = (path, body, { signal } = {}) => send(path, body, signal);

/**
 * @template {keyof SessionVerbBodies} V
 * @param {string} id
 * @param {V} verb
 * @param {VerbBody<V>} body
 * @param {{ signal?: AbortSignal, sendId?: string }} [opts]
 * @returns {Promise<PostResult<import("../../types").SessionVerbReply<V>>>}
 */
export const postVerb = (id, verb, body, { signal, sendId } = {}) =>
  send(`/sessions/${encodeURIComponent(id)}/${verb}`, body, signal, sendId);
