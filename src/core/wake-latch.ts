/**
 * Lets a polling loop sleep until its next tick or a change, and never lose a change that lands
 * while it is busy: call `clear()` right before the work starts, and `wait` returns at once if a
 * `wake()` has come in since.
 */
interface WakeLatch {
  wake(): void;
  clear(): void;
  wait(ms: number): Promise<void>;
}

export function wakeLatch(): WakeLatch {
  let pending = false;
  let release: (() => void) | null = null;
  return {
    wake() {
      pending = true;
      release?.();
    },
    clear() {
      pending = false;
    },
    wait(ms) {
      if (pending) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          release = null;
          resolve();
        };
        const timer = setTimeout(done, ms);
        release = done;
      });
    },
  };
}
