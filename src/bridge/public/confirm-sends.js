// A message whose answer got lost: what became of it is asked of the bridge as soon as it can be reached,
// so nobody has to look for it in the conversation. Nothing is ever sent again from here.
import { effect } from "@preact/signals";
import { connected, sessions } from "./state.js";
import { slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { failedSends, forgetFailed, keepFailed } from "./failed-sends.js";
import { outgoingSends } from "./outgoing.js";
import { traceCatch } from "./trace.js";

/** @typedef {import("./failed-sends.js").FailedSend} FailedSend */

const AGAIN_MS = 2000;
const SETTLE_MS = 3000; // the request may still be on its way when the phone gives up on it
/** Left to the owner: neither the bridge nor the conversation can tell. @type {Set<string>} */
const untold = new Set();
const attempt = (/** @type {FailedSend} */ m) => `${m.id} ${m.at}`;

/** @template T @param {string} url @returns {Promise<T>} */
async function get(url) {
  const r = await fetch(url, { signal: slowTimeout() });
  if (!r.ok) throw new Error(String(r.status));
  return bridgeJson(r);
}
/** @param {FailedSend} m @returns {Promise<boolean>} whether to ask again */
async function confirmSend(m) {
  /** @type {import("../../types").SendReceipt} */
  const { state, reason, upMs } = await get(`/send?id=${encodeURIComponent(m.id)}`);
  if (!failedSends.value.includes(m)) return true; // it went out again meanwhile, or is gone
  if (state === "sent") return (forgetFailed(m), false);
  if (state === "refused") return (keepFailed(m, { uncertain: false, reason }), false);
  if (state === "busy") return true;
  const age = Date.now() - (m.at ?? 0);
  if (state === "unknown" && upMs > age) {
    if (age < SETTLE_MS) return true;
    return (keepFailed(m, { uncertain: false, reason: undefined }), false);
  }
  // It may have reached the bridge before this one, or broke it off: the conversation knows.
  /** @type {import("../../types").TranscriptPayload} */
  const t = await get(`/sessions/${encodeURIComponent(m.sid)}/transcript`);
  if (!failedSends.value.includes(m)) return true;
  if (outgoingSends(t, sessions.value.find((s) => s.id === m.sid)?.status ?? "", t.turns).arrived(m)) forgetFailed(m);
  else untold.add(attempt(m));
  return false;
}

/** Call once. */
export function confirmSends() {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let asking = false;
  const unsure = () => failedSends.value.filter((m) => m.uncertain && !m.retrying && !untold.has(attempt(m)));
  const ask = async () => {
    if (asking || document.hidden) return;
    asking = true;
    const asked = unsure();
    let again = false;
    for (const m of asked) {
      try {
        again = (await confirmSend(m)) || again;
      } catch (err) {
        traceCatch(err); // out of reach
        again = true;
      }
    }
    asking = false;
    clearTimeout(timer);
    const since = unsure().some((m) => !asked.includes(m)); // one lost while these were asked about
    if ((again || since) && unsure().length) timer = setTimeout(() => void ask(), AGAIN_MS);
  };
  effect(() => {
    if (!unsure().length || !connected.value) return;
    clearTimeout(timer);
    timer = setTimeout(() => void ask(), 0);
  });
  document.addEventListener("visibilitychange", () => unsure().length && void ask());
}
