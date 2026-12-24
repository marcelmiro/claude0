// docs/portkey.md § Client errors. iOS shows the installed app no console and often evicts the page,
// so errors queue in localStorage and are posted to the bridge.
import { screenOnTop } from "./state.js";
import { CLIENT_ERROR_FIELD_CAPS, CLIENT_ERROR_QUEUE_CAP } from "./client-errors.js";
import { withoutSent } from "/net-trace.js";
import { describe } from "/error-text.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").ClientError} ClientError
 * @typedef {import("../../types").ClientErrorRequest} ClientErrorRequest
 * @typedef {import("../../types").ClientScreen} ClientScreen
 * @typedef {Pick<Storage, "getItem" | "setItem">} QueueStore
 */

const QUEUE_KEY = "claude0-client-errors";
export const PAGE_CAP = 20; // per page life, so a render loop can't flood the log
export const REPEAT_WINDOW_MS = 10_000;
const FLUSH_GAP_MS = 10_000;

/**
 * `thrown` is null for a cross-origin "Script error.", so `message` stands in.
 * @param {{ kind: ClientError["kind"], thrown: unknown, message?: string, filename?: string, lineno?: number, colno?: number, at: number, screen: ClientScreen, build: string }} args
 * @returns {ClientError}
 */
export function clientError({ kind, thrown, message, filename, lineno, colno, at, screen, build }) {
  const text = thrown === null || thrown === undefined ? message || "unknown error" : describe(thrown);
  const stack = thrown instanceof Error && thrown.stack ? thrown.stack.slice(0, CLIENT_ERROR_FIELD_CAPS.stack) : undefined;
  return {
    kind,
    at: new Date(at).toISOString(),
    message: text.slice(0, CLIENT_ERROR_FIELD_CAPS.message),
    stack,
    source: filename ? `${new URL(filename, "http://x").pathname}:${lineno ?? 0}:${colno ?? 0}` : undefined,
    screen,
    build,
  };
}

/**
 * Not an exception: WebKit and Chrome raise this `error` event, with no error object, when a
 * ResizeObserver callback changed layout and the rest waits a frame. Every thread open here does it.
 * @param {{ thrown: unknown, message?: string }} what
 */
export const isBrowserNotice = ({ thrown, message }) =>
  (thrown === null || thrown === undefined) && !!message?.startsWith("ResizeObserver loop");

/**
 * The repeat window slides with each repeat, so a loop stays one report.
 * @returns {(entry: ClientError, now: number) => boolean}
 */
export function reportGate() {
  /** @type {Map<string, number>} */
  const lastSeen = new Map();
  let reported = 0;
  return (entry, now) => {
    const key = `${entry.kind}|${entry.message}|${entry.source ?? ""}`;
    const last = lastSeen.get(key);
    lastSeen.set(key, now);
    if ((last !== undefined && now - last < REPEAT_WINDOW_MS) || reported >= PAGE_CAP) return false;
    reported++;
    return true;
  };
}

/** @type {Record<ClientScreen, true>} */
const SCREENS = { session: true, shell: true, "new-session": true, history: true, home: true };
/** @param {unknown} s @returns {s is ClientScreen} */
const isScreen = (s) => typeof s === "string" && Object.hasOwn(SCREENS, s);

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Null for another build's shape or a torn write. @param {unknown} v @returns {ClientError | null} */
function queuedEntry(v) {
  if (!isRecord(v)) return null;
  const { kind, at, message, stack, source, screen, build } = v;
  if (kind !== "error" && kind !== "rejection") return null;
  if (typeof at !== "string" || typeof message !== "string" || typeof build !== "string") return null;
  if (!isScreen(screen)) return null;
  return {
    kind,
    at,
    message,
    stack: typeof stack === "string" ? stack : undefined,
    source: typeof source === "string" ? source : undefined,
    screen: screen,
    build,
  };
}

/** @param {QueueStore} store @returns {ClientError[]} */
export function readQueue(store) {
  try {
    /** @type {unknown} */
    const saved = JSON.parse(store.getItem(QUEUE_KEY) || "[]");
    if (!Array.isArray(saved)) return [];
    /** @type {unknown[]} */
    const items = saved;
    return items.map(queuedEntry).filter((e) => e !== null);
  } catch (err) {
    traceCatch(err);
    return [];
  }
}

/** @param {QueueStore} store @param {ClientError[]} queue */
function writeQueue(store, queue) {
  try {
    store.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch (err) {
    traceCatch(err);
  }
}

/** @param {QueueStore} store @param {ClientError} entry */
export function enqueue(store, entry) {
  writeQueue(store, [...readQueue(store), entry].slice(-CLIENT_ERROR_QUEUE_CAP));
}

/**
 * `post` resolves to the response status. A 400 drops the sent errors like a 2xx, since a resend won't
 * change the bridge's refusal. Anything else keeps them: a 403 while the bridge re-reads its tailnet,
 * a 404 from a bridge older than this route, a 5xx.
 * @param {QueueStore} store
 * @param {(body: ClientErrorRequest) => Promise<number>} post
 */
export async function flushQueue(store, post) {
  const sent = readQueue(store);
  if (!sent.length) return;
  try {
    const status = await post({ errors: sent });
    if ((status >= 200 && status < 300) || status === 400) {
      writeQueue(store, withoutSent(readQueue(store), sent));
    }
  } catch (err) {
    traceCatch(err);
  }
}

let flushing = false;
let flushAgain = false; // an error was queued while a post was in flight
let lastFlushAt = 0;
async function flush() {
  if (flushing) {
    flushAgain = true;
    return;
  }
  flushing = true;
  lastFlushAt = Date.now();
  try {
    await flushQueue(localStorage, async (body) => {
      const r = await fetch("/client/errors", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return r.status;
    });
  } catch (err) {
    traceCatch(err);
    /* a blocked localStorage throws on access */
  } finally {
    flushing = false;
    if (flushAgain) {
      flushAgain = false;
      void flush();
    }
  }
}

/**
 * `onRequestSettled` (net.js) retries a queue the network kept back. Returns the reporter for an error
 * the caller caught itself, which no window event would surface.
 * @param {(fn: () => void) => void} onRequestSettled
 * @returns {(thrown: unknown) => void}
 */
export function installCrashReport(onRequestSettled) {
  const build = document.querySelector('meta[name="claude0-build"]')?.getAttribute("content") ?? "";
  const gate = reportGate();
  /** @param {Pick<Parameters<typeof clientError>[0], "kind" | "thrown" | "message" | "filename" | "lineno" | "colno">} what */
  const report = (what) => {
    try {
      if (isBrowserNotice(what)) return;
      const entry = clientError({ ...what, at: Date.now(), screen: screenOnTop(), build });
      if (!gate(entry, Date.now())) return;
      enqueue(localStorage, entry);
      void flush();
    } catch (err) {
      traceCatch(err);
      /* reporting must never throw into the page */
    }
  };
  window.addEventListener("error", (e) =>
    report({ kind: "error", thrown: e.error, message: e.message, filename: e.filename, lineno: e.lineno, colno: e.colno }),
  );
  window.addEventListener("unhandledrejection", (e) => report({ kind: "rejection", thrown: e.reason }));
  onRequestSettled(() => {
    if (!flushing && Date.now() - lastFlushAt >= FLUSH_GAP_MS) void flush();
  });
  void flush();
  return (thrown) => report({ kind: "error", thrown });
}
