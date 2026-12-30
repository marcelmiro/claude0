import { AsyncLocalStorage } from "node:async_hooks";

type Cleanup = () => Promise<unknown>;
const cleanups = new AsyncLocalStorage<Cleanup[]>();

/** Runs `cleanup` when the scenario calling this ends, passed or failed. Outside one it does nothing. */
export function atScenarioEnd(cleanup: Cleanup) {
  cleanups.getStore()?.push(cleanup);
}

export async function runScenario(run: () => Promise<void>) {
  const mine: Cleanup[] = [];
  try {
    await cleanups.run(mine, run);
  } finally {
    await Promise.all(mine.map((cleanup) => cleanup()));
  }
}
