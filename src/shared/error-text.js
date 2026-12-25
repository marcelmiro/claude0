// The service worker is a classic script and can't import this file: sw.js keeps its own short
// copy.

/** @param {unknown} err */
export function errorText(err) {
  if (err instanceof Error) return err.message;
  // Not only an Error's message: iOS's OverconstrainedError may not be one.
  if (err !== null && typeof err === "object" && "message" in err) return String(err.message);
  return String(err);
}

/** @param {unknown} thrown */
export function describe(thrown) {
  try {
    if (thrown instanceof Error) return `${thrown.name}: ${thrown.message}`;
    if (typeof thrown === "string") return thrown;
    return JSON.stringify(thrown) ?? String(thrown);
  } catch {
    return Object.prototype.toString.call(thrown);
  }
}

/** `fn@https://host/data.js:379:12` (WebKit) or `at [async] fn (/abs/data.js:379:12)` (V8, Bun) → `data.js:379 fn`, less a module's `?b=<build>`. @param {string} frame */
function frameSite(frame) {
  const loc = /([^/\s()@?]+)(?:\?b=\w*)?:(\d+):\d+\)?\s*$/.exec(frame);
  if (!loc) return frame.trim();
  const fn = frame.includes("@") ? frame.slice(0, frame.indexOf("@")).trim() : (/^\s*at\s+(?:async\s+)?(\S+)\s+\(/.exec(frame)?.[1] ?? "");
  return `${loc[1]}:${loc[2]}${fn ? ` ${fn}` : ""}`;
}

/**
 * The frame that called the function which made `stack` (a traceCatch) and the one above it, so a
 * shared helper's catch names its caller too. A caller ending in `return traceCatch(e)` is a tail
 * call in WebKit and would show its own caller (lint forbids that form).
 * @param {string | undefined} stack
 */
export function callerSite(stack) {
  const frames = (stack ?? "").split("\n").filter((f) => /:\d+:\d+\)?\s*$/.test(f));
  const [site, caller] = frames.slice(1, 3).map(frameSite);
  return site ? (caller ? `${site} ← ${caller}` : site) : "unknown";
}

/** One entry stays one debug.log line, and a newline can't forge another writer's. @param {string} text */
export function firstLine(text) {
  return text.split(/[\r\n]/)[0] ?? "";
}

/** @param {number} skipped how many entries the once-a-minute limit held back */
export function repeatsNote(skipped) {
  return skipped > 0 ? ` (+${skipped} like it since the last line)` : "";
}
