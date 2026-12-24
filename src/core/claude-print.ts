import { homedir } from "node:os";
import { traceCatch } from "./debug";

/** Resolve the full path to `claude` CLI, searching common install locations beyond PATH. */
function resolveClaudePath(): string {
  const found = Bun.which("claude");
  if (found) return found;
  // tmux #() inherits a limited PATH — check common install locations
  const home = homedir();
  const candidates = [`${home}/.local/bin`, `${home}/.claude/bin`, "/usr/local/bin"];
  for (const dir of candidates) {
    const path = Bun.which("claude", { PATH: dir });
    if (path) return path;
  }
  return "claude"; // fallback — will fail at spawn
}

const CLAUDE_PATH = resolveClaudePath();

/** Error text cut to one log line. */
const oneLine = (s: string) => s.trim().replace(/\s+/g, " ").slice(0, 200);

/**
 * One `claude -p` call: the text it printed, or why there isn't any. The only way claude0 runs
 * one. Text in, text out: no tools, MCP servers or skills, whose definitions otherwise make up
 * ~22K of a dictation cleanup's ~32K input tokens, and with which haiku tried to read files a
 * naming prompt mentioned instead of naming.
 */
export async function claudePrint(opts: {
  /** Absent: Claude Code's own system prompt. */
  system?: string;
  input: string;
  timeoutMs?: number;
}): Promise<{ text: string } | { error: string }> {
  const { system, input, timeoutMs = 30_000 } = opts;
  const args = ["-p", "--model", "haiku", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--disable-slash-commands"];
  if (system) args.push("--system-prompt", system);
  try {
    const proc = Bun.spawn([CLAUDE_PATH, ...args], {
      stdin: new Response(input),
      stdout: "pipe",
      stderr: "pipe",
      // Neutral cwd: `claude -p` loads workspace context from its working directory, and the
      // caller's biased names toward the CALLER'S repo.
      cwd: homedir(),
      // CLAUDECODE=1 and the cli entrypoint bill it to the subscription, like a session.
      env: { ...process.env, TMUX: "", TMUX_PANE: "", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" },
    });
    // The kill alone doesn't bound this: a child of `claude -p` can outlive it with the pipes
    // open, and a caller that holds a lock (naming) would then never release it.
    let killTimer: Timer | undefined;
    const timeout = new Promise<null>((resolve) => {
      killTimer = setTimeout(() => {
        proc.kill();
        resolve(null);
      }, timeoutMs);
    });
    const done = await Promise.race([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
      timeout,
    ]);
    clearTimeout(killTimer);
    if (!done) return { error: `timeout ${timeoutMs}ms` };
    const [out, err, exitCode] = done;
    if (exitCode !== 0) return { error: `exit ${exitCode}: ${oneLine(err || out)}` };
    return { text: out.trim() };
  } catch (e) {
    traceCatch(e);
    return { error: `spawn: ${oneLine(String(e))}` };
  }
}
