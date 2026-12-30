// Whether someone is at this screen, told to the bridge: an alert goes to the device used last, and not while it is
// being used (docs/notifications.md § Where an alert goes).
import { IN_USE_MS } from "/in-use-ms.js";
import { post } from "./request.js";

const TELL_MS = 10_000;
/** A phone's screen turns itself off, a desk's stays on. */
const onDesk = navigator.maxTouchPoints === 0;
/** An iPad calls itself a Macintosh. */
const phone = /iPhone|Android.+Mobile/.test(navigator.userAgent);

let usedAt = Date.now();
let toldAt = 0;
/** @type {() => void} */
let onUse = () => {};

/** Also on every stream open: a bridge that restarted has forgotten it. */
export function tellUse() {
  // It keeps its subscription until a push fails, and must not take the alerts.
  if (typeof Notification !== "undefined" && Notification.permission === "denied") return;
  toldAt = Date.now();
  void post("/device/use", { ago: toldAt - usedAt, phone }).then((r) => {
    if (!r.ok) toldAt = 0; // the next use says it again
  });
}
function used() {
  usedAt = Date.now();
  if (usedAt - toldAt > TELL_MS) tellUse();
  onUse();
}
/** @param {() => void} run */
export const whenUsed = (run) => (onUse = run);
/**
 * Whether what came at `since` has been seen: on a desk only something done after it says so, while a phone that is on
 * has someone looking at it.
 * @param {number} since
 */
export const seenSince = (since) => usedAt >= since || (!onDesk && Date.now() - usedAt < IN_USE_MS);

if (typeof document !== "undefined") {
  let at = "";
  /** The browser also reports a move when only the page under the pointer did. @param {MouseEvent} e */
  const moved = (e) => {
    const now = `${e.screenX},${e.screenY}`;
    if (at && now !== at) used();
    at = now;
  };
  document.addEventListener("mousemove", moved, { capture: true, passive: true });
  for (const type of ["pointerdown", "touchmove", "wheel", "keydown"])
    document.addEventListener(type, used, { capture: true, passive: true });
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && used());
}
