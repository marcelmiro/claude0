/**
 * Runs `cleanup`, a shell command, once this process is gone. For a run that is killed, whose `afterAll`
 * never comes: a private tmux server or a Chrome it started would live on.
 */
export function whenGone(cleanup: string): void {
  Bun.spawn(["/bin/sh", "-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 2; done; ${cleanup}`], {
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  }).unref();
}
