import { AsyncLocalStorage } from "node:async_hooks";

type Cleanup = () => Promise<unknown>;
const cleanups = new AsyncLocalStorage<Cleanup[]>();

/** Runs `cleanup` when the scenario calling this ends, passed or failed. Outside one it does nothing. */
export function atScenarioEnd(cleanup: Cleanup) {
  cleanups.getStore()?.push(cleanup);
}

const CLEANUP_MS = 10_000;
async function inTime(cleanup: Cleanup) {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`a scenario's cleanup took over ${CLEANUP_MS / 1000}s`)), CLEANUP_MS);
  try {
    await Promise.race([cleanup(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Fails with the scenario's own error, or a cleanup's when it had none. */
export async function runScenario(run: () => Promise<void>) {
  const mine: Cleanup[] = [];
  const [ran] = await Promise.allSettled([cleanups.run(mine, run)]);
  const cleaned = await Promise.allSettled(mine.map(inTime));
  const failed = [ran, ...cleaned].filter((end) => end.status === "rejected");
  for (const also of failed.slice(1)) console.error("and a cleanup failed:", also.reason);
  if (failed[0]) throw failed[0].reason;
}
