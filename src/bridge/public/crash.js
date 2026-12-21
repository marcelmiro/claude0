// Uncaught errors and unhandled rejections (docs/portkey.md § Client errors). iOS shows the
// installed app no console, so each one queues in localStorage (surviving iOS evicting the
// page) and is posted to the bridge, which logs it as a `client-error:` line.
import { selectedId, showHistory, showNewSession, showShell } from "./state.js";
import { CLIENT_ERROR_FIELD_CAPS, CLIENT_ERROR_QUEUE_CAP } from "./client-errors.js";

/**
 * @typedef {import("../../types").ClientError} ClientError
 * @typedef {import("../../types").ClientErrorRequest} ClientErrorRequest
 * @typedef {import("../../types").ClientScreen} ClientScreen
 * @typedef {Pick<Storage, "getItem" | "setItem">} QueueStore
 */

const QUEUE_KEY = "claude0-client-errors";
export const PAGE_CAP = 20; // reports per page life, so a render loop can't flood the log
export const REPEAT_WINDOW_MS = 10_000; // the same error again within this is a repeat, not a report
const FLUSH_GAP_MS = 10_000; // a retry rides the app's own requests, at most this often

/** The thrown value as text: an Error as `Name: message`, anything else as JSON or String(). @param {unknown} thrown */
function describe(thrown) {
  if (thrown instanceof Error) return `${thrown.name}: ${thrown.message}`;
  if (typeof thrown === "string") return thrown;
  try {
    return JSON.stringify(thrown) ?? String(thrown);
  } catch {
    return String(thrown);
  }
}

/**
 * One report. A window `error` event's `thrown` is its `error` (null for a cross-origin
 * "Script error.", so `message` stands in); a rejection's is its `reason`. `source` drops
 * the origin: every script is the bridge's own.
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
 * The browser's own notice, not an exception: a ResizeObserver callback changed layout and
 * the rest waits a frame (WebKit and Chrome raise it as an `error` event with no error object,
 * on every thread open here).
 * @param {{ thrown: unknown, message?: string }} what
 */
export const isBrowserNotice = ({ thrown, message }) =>
  (thrown === null || thrown === undefined) && !!message?.startsWith("ResizeObserver loop");

/**
 * Whether a report goes out: not when the same error (kind, message, source) was seen within
 * `windowMs` — the window slides with each repeat, so a loop stays one report — and not past
 * `cap` reports in this page life.
 * @param {number} [cap]
 * @param {number} [windowMs]
 * @returns {(entry: ClientError, now: number) => boolean}
 */
export function reportGate(cap = PAGE_CAP, windowMs = REPEAT_WINDOW_MS) {
  /** @type {Map<string, number>} */
  const lastSeen = new Map();
  let reported = 0;
  return (entry, now) => {
    const key = `${entry.kind}|${entry.message}|${entry.source ?? ""}`;
    const last = lastSeen.get(key);
    lastSeen.set(key, now);
    if ((last !== undefined && now - last < windowMs) || reported >= cap) return false;
    reported++;
    return true;
  };
}

/** @type {readonly ClientScreen[]} */
const SCREENS = ["session", "shell", "new-session", "history", "home"];

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** A queued entry read back, or null when it isn't one (another build's shape, a torn write). @param {unknown} v @returns {ClientError | null} */
function queuedEntry(v) {
  if (!isRecord(v)) return null;
  const { kind, at, message, stack, source, screen, build } = v;
  if (kind !== "error" && kind !== "rejection") return null;
  if (typeof at !== "string" || typeof message !== "string" || typeof build !== "string") return null;
  const onScreen = SCREENS.find((s) => s === screen);
  if (!onScreen) return null;
  return {
    kind,
    at,
    message,
    stack: typeof stack === "string" ? stack : undefined,
    source: typeof source === "string" ? source : undefined,
    screen: onScreen,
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
  } catch {
    return [];
  }
}

/** @param {QueueStore} store @param {ClientError[]} queue */
function writeQueue(store, queue) {
  try {
    store.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch {
    /* private mode / quota — reporting is best-effort */
  }
}

/** @param {QueueStore} store @param {ClientError} entry */
export function enqueue(store, entry) {
  writeQueue(store, [...readQueue(store), entry].slice(-CLIENT_ERROR_QUEUE_CAP));
}

/**
 * Post the queue; `post` resolves to the response status. A 2xx, or a 400 (the bridge refused
 * the body, which a resend won't change), drops what was sent and keeps what was queued
 * meanwhile; anything else (a 403 while the bridge re-reads its tailnet, a 404 from a bridge
 * older than this route, a 5xx) or no response keeps it all for the next try.
 * @param {QueueStore} store
 * @param {(body: ClientErrorRequest) => Promise<number>} post
 */
export async function flushQueue(store, post) {
  const sent = readQueue(store);
  if (!sent.length) return;
  try {
    const status = await post({ errors: sent });
    if ((status >= 200 && status < 300) || status === 400) {
      // By content, not position: an error queued meanwhile may have pushed the oldest sent ones out.
      const sentKeys = new Set(sent.map((e) => JSON.stringify(e)));
      writeQueue(
        store,
        readQueue(store).filter((e) => !sentKeys.has(JSON.stringify(e))),
      );
    }
  } catch {
    /* still down — the queue waits for the next try */
  }
}

/** App's screen precedence (app.js). @returns {ClientScreen} */
const screenOnTop = () =>
  selectedId.value ? "session" : showShell.value ? "shell" : showNewSession.value ? "new-session" : showHistory.value ? "history" : "home";

let flushing = false;
let flushAgain = false; // an error queued while a post was in flight goes out when it answers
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
  } finally {
    flushing = false;
    if (flushAgain) {
      flushAgain = false;
      void flush();
    }
  }
}

/**
 * Report every uncaught error and unhandled rejection from here on, and send what an earlier
 * page life queued. `onRequestSettled` (net.js) retries a queue the network kept back. Returns
 * the reporter for an error the caller caught itself (app.js's boot render), which no window
 * event would surface.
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
    } catch {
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
