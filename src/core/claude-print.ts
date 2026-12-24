import { homedir } from "node:os";
import { traceCatch } from "./debug";

function resolveClaudePath(): string {
  const found = Bun.which("claude");
  if (found) return found;
  // tmux #() inherits a limited PATH.
  const home = homedir();
  const candidates = [`${home}/.local/bin`, `${home}/.claude/bin`, "/usr/local/bin"];
  for (const dir of candidates) {
    const path = Bun.which("claude", { PATH: dir });
    if (path) return path;
  }
  return "claude"; // fails at spawn
}

const CLAUDE_PATH = resolveClaudePath();

const oneLine = (s: string) => s.trim().replace(/\s+/g, " ").slice(0, 200);

/**
 * The only way claude0 runs `claude -p`. No tools, MCP servers or skills: their definitions would
 * be ~22K of a dictation cleanup's ~32K input tokens, and with them haiku tried to read files a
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
      // `claude -p` loads workspace context from its cwd, which biased names toward the caller's repo.
      cwd: homedir(),
      // CLAUDECODE=1 and the cli entrypoint bill it to the subscription, like a session.
      env: { ...process.env, TMUX: "", TMUX_PANE: "", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" },
    });
    // The kill alone isn't enough: a child of `claude -p` can outlive it with the pipes open, and
    // a caller holding a lock would then never release it.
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
