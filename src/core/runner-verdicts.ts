/**
 * Whether a background task's runner is still alive, for every process that asks (daemon, monitor,
 * bridge). Verdicts are on disk because the monitor is a fresh process per tick and would prove the
 * same ones again each time. One file per task (harness task ids are unique across sessions), because
 * the writers run at once with different tasks: in a shared file the loser's would be dropped.
 * A dead verdict is final, since a runner never revives.
 */
import { mkdir, readdir, readlink, unlink } from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { PATHS, writeAtomicAsync } from "./config";
import { withDeadline } from "./deadline";
import { has, isRecord, parseJson } from "./parse";
import { traceCatch } from "./debug";

/** PATH under tmux's status command can lack both lsof directories, and a bare "lsof" that isn't found
 *  would report every runner as dead. */
export const LSOF = Bun.which("lsof") ?? ["/usr/sbin/lsof", "/usr/bin/lsof"].find(existsSync) ?? "lsof";

const VERDICTS_DIR = `${PATHS.dir}/verdicts`;
const ALIVE_TTL_MS = 15_000;
/** Verdicts untouched for this long are dropped, so the store stays bounded. */
const PRUNE_MS = 7 * 24 * 60 * 60 * 1000;

/** `outputPath` is the file the task's runner holds open. */
export interface ProbeTarget {
  key: string;
  outputPath: string;
}

export type RunnerProbe = (outputPaths: string[]) => Promise<Map<string, boolean>>;

interface Verdict {
  ts: number;
  alive: boolean;
}

/** Encoded so no key can escape the directory. */
const fileFor = (key: string) => `${VERDICTS_DIR}/${encodeURIComponent(key)}`;

/**
 * A runner holds its output file open for its whole life, so a path no process holds, or that is
 * gone, means the runner is dead. The transcript can't tell: a session resumed under a new Claude
 * process orphans its tasks, and they read "pending" there forever.
 *
 * One fd walk for the whole set, never one per path: a walk reads every process's fd table, so it
 * costs the same however many paths it looks for.
 */
export const runnersAlive: RunnerProbe = async (outputPaths) => {
  const verdicts = new Map<string, boolean>(outputPaths.map((p) => [p, false]));
  if (outputPaths.length === 0) return verdicts;

  // The fd walk reports resolved paths, so a target under a symlink (`/tmp` is `/private/tmp` on macOS)
  // would read dead. A path that can't be resolved no longer exists, and its runner is gone.
  const byResolved = new Map<string, string[]>();
  await Promise.all(
    outputPaths.map(async (p) => {
      try {
        const resolved = await realpath(p);
        const same = byResolved.get(resolved);
        if (same) same.push(p);
        else byResolved.set(resolved, [p]);
      } catch (err) {
        traceCatch(err);
      }
    }),
  );
  if (byResolved.size === 0) return verdicts;

  const wanted = new Set(byResolved.keys());
  const held = process.platform === "linux" ? await heldViaProc(wanted) : await heldViaLsof(wanted);
  for (const r of held) for (const p of byResolved.get(r) ?? []) verdicts.set(p, true);
  return verdicts;
};

/** Linux reads the `/proc/<pid>/fd` links itself: `lsof` also stats every fd and mount, ~1.2s of CPU per
 *  run on the VM against ~30-60ms for this. */
async function heldViaProc(wanted: Set<string>): Promise<Set<string>> {
  const held = new Set<string>();
  try {
    const pids = (await readdir("/proc")).filter((d) => /^\d+$/.test(d));
    await Promise.all(
      pids.map(async (pid) => {
        let fds: string[];
        try {
          fds = await readdir(`/proc/${pid}/fd`);
        } catch (err) {
          traceCatch(err);
          return; // another user's process, or it exited
        }
        for (const fd of fds) {
          try {
            const target = await readlink(`/proc/${pid}/fd/${fd}`);
            if (wanted.has(target)) held.add(target);
          } catch (err) {
            traceCatch(err);
          }
        }
      }),
    );
  } catch (err) {
    traceCatch(err);
  }
  return held;
}

async function heldViaLsof(wanted: Set<string>): Promise<Set<string>> {
  const held = new Set<string>();
  try {
    const proc = Bun.spawn([LSOF, "-F", "n", "--", ...wanted], {
      stdout: "pipe",
      stderr: "ignore",
    });
    // Read before awaiting exit, or a large fd list fills the pipe and deadlocks. The exit code is
    // unused on purpose: one missing path makes `lsof` fail while it still reports the others.
    const out = await new Response(proc.stdout).text();
    // At EOF lsof is done and this only reaps it. Bun can lose a child's exit when many spawn at once,
    // which would leave this await pending forever.
    await withDeadline(proc.exited, 2000, "lsof exit").catch((err: unknown) => {
      traceCatch(err);
    });
    for (const line of out.split("\n")) {
      if (line.startsWith("n") && wanted.has(line.slice(1))) held.add(line.slice(1));
    }
  } catch (err) {
    traceCatch(err);
    // Reads dead, rather than showing ⏳ forever.
  }
  return held;
}

async function readVerdict(key: string): Promise<Verdict | null> {
  try {
    const v = parseJson(await Bun.file(fileFor(key)).text());
    return isRecord(v) && has(v, "ts", "number") && has(v, "alive", "boolean") ? { ts: v.ts, alive: v.alive } : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

async function writeVerdict(key: string, verdict: Verdict): Promise<void> {
  try {
    await writeAtomicAsync(fileFor(key), JSON.stringify(verdict));
  } catch (err) {
    traceCatch(err);
  }
}

/** Runs only when something was probed, so it is off the hot path. */
async function prune(now: number): Promise<void> {
  try {
    const files = await readdir(VERDICTS_DIR);
    await Promise.all(
      files.map(async (f) => {
        if (f.endsWith(".tmp")) return; // in-flight atomic write
        const v = await readVerdict(decodeURIComponent(f));
        if (v && now - v.ts > PRUNE_MS)
          await unlink(`${VERDICTS_DIR}/${f}`).catch((err: unknown) => {
            traceCatch(err);
          });
      }),
    );
  } catch (err) {
    traceCatch(err);
  }
}

export async function resolveVerdicts(
  targets: ProbeTarget[],
  now: number = Date.now(),
  probe: RunnerProbe = runnersAlive,
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (targets.length === 0) return out;

  const stale: ProbeTarget[] = [];
  await Promise.all(
    targets.map(async (t) => {
      const v = await readVerdict(t.key);
      if (v && (!v.alive || now - v.ts < ALIVE_TTL_MS)) out.set(t.key, v.alive);
      else stale.push(t);
    }),
  );
  if (stale.length === 0) return out;

  const probed = await probe(stale.map((t) => t.outputPath));
  await mkdir(VERDICTS_DIR, { recursive: true }).catch((err: unknown) => {
    traceCatch(err);
  });
  await Promise.all(
    stale.map(async (t) => {
      const alive = probed.get(t.outputPath) ?? false;
      out.set(t.key, alive);
      await writeVerdict(t.key, { ts: now, alive });
    }),
  );
  await prune(now);
  return out;
}
