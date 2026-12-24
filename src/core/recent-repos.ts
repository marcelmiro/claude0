import { readdir, stat } from "fs/promises";
import { WORKTREES_DIR } from "./git";
import { traceCatch } from "./debug";
import { projectDirNames } from "./project-dir";
import { PATHS } from "./config";

const RECENT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const RECENT_LIMIT = 6;

/** Most used first, by transcripts touched in the last 14 days under the repo and its managed worktrees, deleted
 *  ones included. Only stats the files, never reads them. */
export async function recentRepos(basePaths: string[], { projectsDir = PATHS.transcripts, now = Date.now() } = {}): Promise<string[]> {
  let dirs: string[];
  try {
    dirs = await readdir(projectsDir);
  } catch (err) {
    traceCatch(err);
    return [];
  }
  const keys = basePaths.map((base) => ({
    base,
    exact: projectDirNames(base),
    prefixes: projectDirNames(`${base}/${WORKTREES_DIR}/`),
  }));
  const usage = new Map<string, { count: number; latest: number }>();
  for (const dir of dirs) {
    const key = keys.find((k) => k.exact.includes(dir) || k.prefixes.some((p) => dir.startsWith(p)));
    if (!key) continue;
    let files: string[];
    try {
      files = await readdir(`${projectsDir}/${dir}`);
    } catch (err) {
      traceCatch(err);
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      try {
        const mtime = (await stat(`${projectsDir}/${dir}/${f}`)).mtimeMs;
        if (now - mtime > RECENT_WINDOW_MS) continue;
        const u = usage.get(key.base) ?? { count: 0, latest: 0 };
        u.count++;
        u.latest = Math.max(u.latest, mtime);
        usage.set(key.base, u);
      } catch (err) {
        traceCatch(err);
      }
    }
  }
  return [...usage.entries()]
    .sort(([, a], [, b]) => b.count - a.count || b.latest - a.latest)
    .slice(0, RECENT_LIMIT)
    .map(([base]) => base);
}
