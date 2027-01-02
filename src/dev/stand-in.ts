import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { shellQuote } from "../core/launch-command";

/** Writes a `claude` into `bin` that runs the stand-in (src/e2e/fake-claude.ts); the caller puts `bin` first on PATH. */
export async function installStandIn(bin: string): Promise<void> {
  mkdirSync(bin, { recursive: true });
  const script = resolve(import.meta.dir, "../e2e/fake-claude.ts");
  // `exec -a`: claude0 finds a Claude by its command line in `ps`.
  await Bun.write(join(bin, "claude"), `#!/bin/bash\nexec -a claude ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  // Never the machine's own, which would snooze a real session.
  await Bun.write(join(bin, "snooze-self"), "#!/bin/sh\n");
  chmodSync(join(bin, "snooze-self"), 0o755);
}
