import { test, expect } from "bun:test";
import { burstAction, withTimeout, BURST_WINDOW_MS } from "./reconnect.js";

test("a resume retries until the stream opens, the app hides or the window ends", () => {
  const base = { burstStartedAt: 1_000, lastOpenAt: 0, hidden: false, now: 1_000 };
  const cases: [name: string, state: Partial<typeof base>, want: "retry" | "stop"][] = [
    ["not open yet", {}, "retry"],
    ["at the window's end", { now: 1_000 + BURST_WINDOW_MS }, "retry"],
    ["past the window", { now: 1_001 + BURST_WINDOW_MS }, "stop"],
    ["opened as the burst began", { lastOpenAt: 1_000 }, "stop"],
    ["open since before the burst: the zombie stream", { lastOpenAt: 999 }, "retry"],
    ["hidden: sendGoodbye owns the backgrounded stream", { hidden: true }, "stop"],
  ];
  for (const [name, state, want] of cases) expect(burstAction({ ...base, ...state }), name).toBe(want);
});

test("a request gets a signal that aborts it in time, and keeps one the caller set", async () => {
  const opts = withTimeout({ method: "POST" }, 5);
  expect(opts.method).toBe("POST");
  await Bun.sleep(20);
  expect(opts.signal?.aborted).toBe(true);
  expect(withTimeout(undefined, 50).signal).toBeInstanceOf(AbortSignal);
  const mine = new AbortController().signal;
  expect(withTimeout({ signal: mine }, 50).signal).toBe(mine);
});
