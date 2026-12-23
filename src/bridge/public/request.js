// The one way portkey POSTs (docs/portkey.md § Typed bridge requests): the path picks the
// body's and the reply's type, and one rule decides whether the request worked. Only the
// diagnostics (net.js, crash.js, trace.js, dictation.js) and the page's goodbye beacon send on
// their own: nothing waits on them, and one that failed must not trace itself.
import { uncertainFailure } from "./failed-sends.js";
import { reasonText } from "./feedback.js";
import { bridgeJson } from "./bridge-json.js";
import { API_TIMEOUT_MS, NO_RESPONSE } from "./net.js";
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
 * Why a POST failed. `reason` is what to show: the code in words, else the code, the HTTP
 * status, or that nothing answered. `code` is the bridge's own, to compare with. `status` is 0
 * when no response came (`timedOut`: because the wait ran out). `uncertain`: it may have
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
 * Never rejects: a request that got no answer is a failure like any other. It worked only when
 * the bridge said `ok: true`, so a proxy's page or a cut-off body reads as uncertain, not done.
 * @template R
 * @param {string} path
 * @param {unknown} body form data, or anything JSON can carry
 * @param {AbortSignal} [signal] the timeout; default 12s, as for every request
 * @returns {Promise<PostResult<R>>}
 */
async function send(path, body, signal = AbortSignal.timeout(API_TIMEOUT_MS)) {
  try {
    // The browser supplies the multipart boundary for form data.
    const form = body instanceof FormData;
    const r = await fetch(path, {
      method: "POST",
      headers: form ? undefined : { "content-type": "application/json" },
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
    // Read off the signal: iOS rejects a timed-out fetch as a plain AbortError.
    return { ok: false, reason: NO_RESPONSE, status: 0, timedOut: signal.aborted, uncertain: true };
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
 * `POST /sessions/:id/<verb>`.
 * @template {keyof SessionVerbBodies} V
 * @param {string} id
 * @param {V} verb
 * @param {VerbBody<V>} body
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<PostResult<import("../../types").SessionVerbReply<V>>>}
 */
export const postVerb = (id, verb, body, { signal } = {}) => send(`/sessions/${encodeURIComponent(id)}/${verb}`, body, signal);
