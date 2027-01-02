import { test } from "bun:test";
import { runScenario } from "./scenario-end";

/** `test.concurrent`, but only `count` run at once: the machine is shared, and a starved scenario times out. */
export function lanes(count: number) {
  const lanes: Promise<void>[] = Array.from({ length: count }, () => Promise.resolve());
  let started = 0;
  return (name: string, run: () => Promise<void>) => {
    test.concurrent(name, async () => {
      const lane = started++ % count; // taken here, not outside: one that `-t` leaves out would never give its lane back
      const before = lanes[lane]!;
      const { promise, resolve } = Promise.withResolvers<void>();
      lanes[lane] = promise;
      await before.then(() => runScenario(run)).finally(resolve);
    });
  };
}
