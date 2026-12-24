import { expect, test } from "bun:test";
import { wakeLatch } from "./wake-latch";

const elapsed = async (p: Promise<void>) => {
  const t = performance.now();
  await p;
  return performance.now() - t;
};

test("a wake during the wait releases it early", async () => {
  const l = wakeLatch();
  setTimeout(() => l.wake(), 20);
  const ms = await elapsed(l.wait(1000));
  expect(ms).toBeGreaterThanOrEqual(15);
  expect(ms).toBeLessThan(200);
});

test("a wake that lands mid-pass (after clear, before wait) is not lost", async () => {
  const l = wakeLatch();
  l.clear();
  l.wake(); // the change arrives while the pass is still running
  expect(await elapsed(l.wait(1000))).toBeLessThan(50);
});

test("clear() forgets wakes the coming pass will already see, and the wait runs out its fallback", async () => {
  const l = wakeLatch();
  l.wake();
  l.clear();
  expect(await elapsed(l.wait(60))).toBeGreaterThanOrEqual(55);
});
