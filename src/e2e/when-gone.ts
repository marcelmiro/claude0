import { shellQuote } from "../core/launch-command";

/**
 * Runs `commands`, then deletes `dir`, once this process is gone. For a run that is killed, whose
 * `afterAll` never comes: a private tmux server or a Chrome it started would live on. The watcher is nobody's child (`&`), or
 * stopping the run with every process under it would stop the watcher too.
 */
export function whenGone(dir: string, ...commands: string[][]): void {
  const cleanup = [...commands, ["rm", "-rf", dir]].map((argv) => argv.map(shellQuote).join(" ")).join("; ");
  Bun.spawn(["/bin/sh", "-c", `(while kill -0 ${process.pid} 2>/dev/null; do sleep 2; done; ${cleanup}) &`], {
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  }).unref();
}
