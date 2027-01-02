/**
 * A stand-in for the Claude Code TUI, for the end-to-end tests: it draws 2.1.358's screens, takes its
 * keys, runs the hooks in settings.json and writes the same transcript and status files. It knows only
 * what the scenarios ask of it. `c0 dev up --stand-in` runs it too. `bun run test:claude` runs
 * sessions.test.ts against the real Claude, which is what keeps this one honest: when the two differ,
 * this file is wrong.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { traceCatch } from "../core/debug";
import { parseClaudeSettings, parseRecord } from "../core/claude-formats";
import { jsonlLines } from "../core/jsonl-reader";
import { isRecord, parseJson, str } from "../core/parse";
import { projectDirName } from "../core/project-dir";

const config = process.env.CLAUDE_CONFIG_DIR;
if (!config || !process.env.TMUX_PANE) throw new Error("fake-claude runs only in a test's or c0 dev's sandbox");

const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
  return i < 0 ? undefined : (argv[i]!.split("=")[1] ?? argv[i + 1]);
};
const resumed = option("--resume");
const forked = argv.includes("--fork-session");
const sessionId = option("--session-id") ?? resumed ?? crypto.randomUUID();
let offers = option("--permission-mode") === "auto";
const firstPrompt = argv.includes("--") ? argv[argv.indexOf("--") + 1] : undefined;

const cwd = process.cwd();
const projectDir = `${config}/projects/${projectDirName(cwd)}`;
const transcript = `${projectDir}/${sessionId}.jsonl`;
const nativeFile = `${config}/sessions/${process.pid}.json`;
const startedAt = Date.now();

type Row = Record<string, unknown> & { uuid?: string; parentUuid?: string | null };
/** A typed prompt on the current branch, and where a rewind to it cuts. */
type Prompt = { text: string; parent: string | null; line: number };
type Screen =
  | { kind: "box" }
  | { kind: "question"; question: string; options: string[]; pick: (label: string | null) => void }
  | { kind: "permission"; command: string; pick: (allow: boolean) => void }
  | { kind: "offer"; at: number }
  | { kind: "rewind"; at: number }
  | { kind: "rewind-mode"; prompt: Prompt; at: number };

let leaf: string | null = null;
let prompts: Prompt[] = [];
let lines: string[] = [" ▐▛███▛█   Claude Code v2.1.358", "▝▜██████▀  Sonnet 5.6 · API Usage Billing", ` ▝▝   ▝▝   ${cwd}`, ""];
let screen: Screen = { kind: "box" };
let input = "";
let shell = false;
let stash: { text: string; shell: boolean } | null = null;
let killed = "";
let hint = "";
let model = "Sonnet 5.6";
let effort = "medium";
let ultracode = false;
let exitArmed = 0;
let turn: { abort: AbortController } | null = null;
const queue: string[] = [];

function status(value: "busy" | "idle" | "waiting"): void {
  mkdirSync(dirname(nativeFile), { recursive: true });
  const file = { pid: process.pid, sessionId, cwd, startedAt, version: "2.1.358", kind: "interactive", entrypoint: "cli" };
  writeFileSync(nativeFile, JSON.stringify({ ...file, updatedAt: Date.now(), status: value }));
}

function write(row: Row): void {
  mkdirSync(projectDir, { recursive: true });
  appendFileSync(transcript, JSON.stringify(row) + "\n");
}

/** Appends to the conversation's current branch. */
function record(row: Row): void {
  const uuid = crypto.randomUUID();
  const at = { uuid, timestamp: new Date().toISOString(), cwd, sessionId, version: "2.1.358", gitBranch: "master" };
  write({ parentUuid: leaf, isSidechain: false, ...at, userType: "external", entrypoint: "cli", ...row });
  leaf = uuid;
}

const assistant = (block: Record<string, unknown>, stop: "end_turn" | "tool_use") =>
  record({
    type: "assistant",
    message: {
      model: "claude-sonnet-5-6",
      id: `msg_${crypto.randomUUID()}`,
      type: "message",
      role: "assistant",
      content: [block],
      stop_reason: stop,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });

const userText = (content: string) =>
  record({
    type: "user",
    message: { role: "user", content },
    promptId: crypto.randomUUID(),
    origin: { kind: "human" },
    promptSource: "typed",
    permissionMode: "default",
  });

const toolResult = (id: string, content: string, isError = false) =>
  record({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });

/** Runs every hook settings.json registers for the event, at once, and returns their parsed output. */
async function hooks(event: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>[]> {
  const settings = parseClaudeSettings(readFileSync(`${config}/settings.json`, "utf8"));
  const entries = (settings?.hooks?.[event] ?? []).filter((e) => !e.matcher || e.matcher === payload.tool_name);
  const stdin = JSON.stringify({
    session_id: sessionId,
    transcript_path: transcript,
    cwd,
    permission_mode: "default",
    hook_event_name: event,
    ...payload,
  });
  const outputs = await Promise.all(
    entries
      .flatMap((e) => e.hooks ?? [])
      .map(async (h) => {
        const p = Bun.spawn(["/bin/sh", "-c", String(h.command)], {
          stdin: new Blob([stdin]),
          env: { ...process.env, CLAUDE_PID: String(process.pid) },
        });
        return parseJson(await new Response(p.stdout).text());
      }),
  );
  return outputs.flatMap((o) => (isRecord(o) && isRecord(o.hookSpecificOutput) ? [o.hookSpecificOutput] : []));
}

/** Between words, at the width the real input wraps at. */
function wrap(text: string, width: number): string[] {
  return text.split("\n").flatMap((line) => {
    const rows: string[] = [];
    let row = "";
    for (const word of line.split(/(?<= )/)) {
      if (row && row.length + word.trimEnd().length > width) {
        rows.push(row.trimEnd());
        row = "";
      }
      row += word;
      while (row.length > width) {
        rows.push(row.slice(0, width));
        row = row.slice(width);
      }
    }
    return [...rows, row];
  });
}

const DIM = "\x1b[38;5;246m";
const OFF = "\x1b[39m";

function draw(): void {
  const width = process.stdout.columns;
  const height = process.stdout.rows;
  const rule = "─".repeat(width);
  const said = [...lines, ...(turn ? ["", `✳ Working… (${Math.round((Date.now() - startedAt) / 1000)}s)`] : []), ""];
  const out: string[] = []; // the box or the dialog, which sits at the bottom of the window
  if (screen.kind === "offer") {
    const { at } = screen;
    out.push(
      `${DIM}${rule}${OFF}`,
      "  Teach auto mode about your environment?",
      "",
      "  Auto mode works better when it knows your environment. Takes about a minute.",
      "",
      ...["Yes", "Not now", "Don't show again"].map((r, i) => `  ${i === at ? "❯ " : "  "}${i + 1}. ${r}`),
      "",
      "  enter to confirm · esc to cancel",
    );
  }
  if (screen.kind === "box" || screen.kind === "offer") {
    const all = wrap(input, width - 4);
    // The cursor is always at the end, so a scrolled box hides only its first rows.
    const rows = all.slice(-Math.max(3, Math.floor(height / 2) - 5));
    const above = all.length - rows.length;
    const label = ultracode ? " ultracode ─" : "";
    const lead = shell ? "!\u00a0" : above ? "  " : "❯\u00a0";
    out.push(
      `${DIM}${(above ? `─── ↑ ${above} more ` : "").padEnd(width - label.length, "─")}${label}${OFF}`,
      ...rows.map((r, i) => `${i ? "  " : lead}${r}${i === rows.length - 1 ? "\x1b[7m \x1b[0m" : ""}`),
      `${DIM}${rule}${OFF}`,
    );
    const footer = `  0/1M (0%) • master • ${model} (${effort})`;
    const right = [hint, stash ? "draft stashed" : ""].filter(Boolean).join(" · ");
    const fits = footer.length + right.length + 4 < width;
    out.push(`${footer}${right && fits ? `${" ".repeat(width - footer.length - right.length - 2)}${DIM}${right}${OFF}` : ""}`);
    out.push(shell ? "  ! for shell mode" : "  ⏸ manual mode on");
    if (right && !fits) out.push(`${" ".repeat(width - right.length - 2)}${DIM}${right}${OFF}`);
  } else if (screen.kind === "question") {
    const options = screen.options.flatMap((o, i) => [`  ${i ? "  " : "❯ "}${i + 1}. ${o}`, `       The colour ${o}`]);
    const n = screen.options.length;
    out.push(
      rule,
      "  Ask · Colour",
      "",
      `  ${screen.question}`,
      "",
      ...options,
      `    ${n + 1}. Type something else`,
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    );
  } else if (screen.kind === "permission") {
    const frame = "╌".repeat(width);
    out.push(
      rule,
      " Bash command",
      " Run it",
      "",
      frame,
      ` ${screen.command}`,
      frame,
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and always allow access to this folder",
      "   3. Yes, and switch to auto mode",
      "   4. No",
      "",
      " tab to amend · esc to cancel",
    );
  } else if (screen.kind === "rewind") {
    const { at } = screen;
    const rows = [...prompts.map((p) => p.text.split("\n")[0]!), "(current)"];
    out.push(
      "▔".repeat(width),
      "  Rewind",
      "",
      "  Restore the code and/or conversation to the point before…",
      "",
      ...rows.map((r, i) => `  ${i === at ? "❯ " : "  "}${r}`),
      "",
      "  ↑/↓ to navigate · enter to continue · esc to exit",
    );
  } else {
    const { at } = screen;
    const rows = ["Restore conversation", "Summarize from here", "Never mind"];
    out.push("▔".repeat(width), "  Rewind", "", ...rows.map((r, i) => `  ${i === at ? "❯ " : "  "}${i + 1}. ${r}`), "");
  }
  const fit = (rows: string[]) => rows.flatMap((l) => (l.includes("\x1b") ? [l] : wrap(l, width)));
  const widget = fit(out);
  const above = fit(said).slice(-Math.max(1, height - widget.length));
  const blank = Array<string>(Math.max(0, height - widget.length - above.length)).fill("");
  const rows = [...above, ...blank, ...widget].slice(-height);
  // Each row is cleared before it is written: a frame drawn as the window narrowed leaves tmux's wrap mark
  // on a row, and `capture-pane -J` would go on joining it to the next.
  process.stdout.write(`\x1b[H${rows.map((l) => `\x1b[2K${l}`).join("\r\n")}\x1b[J`);
}

const say = (...rows: string[]) => lines.push(...rows);

/** Resolves true when an Escape came first. */
async function stopped(ms: number): Promise<boolean> {
  const signal = turn?.abort.signal;
  if (signal?.aborted) return true; // an Escape during a hook: a listener added now never fires
  return Promise.race([Bun.sleep(ms).then(() => false), new Promise<boolean>((r) => signal?.addEventListener("abort", () => r(true)))]);
}

/** Starts it and leaves it running, with its output in a file it holds open. Its end is not reported. */
function launch(command: string): string {
  const task = `b${crypto.randomUUID().slice(0, 8)}`;
  const output = `${config}/tasks/${task}.output`;
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, "");
  Bun.spawn(["/bin/sh", "-c", command], { stdout: Bun.file(output) });
  return `Command running in background with ID: ${task}. Output is being written to: ${output}. You will be notified when it completes.`;
}

async function runBash(command: string, background = false): Promise<void> {
  const id = `toolu_${crypto.randomUUID().replaceAll("-", "")}`;
  const input = { command, description: "Run it", ...(background && { run_in_background: true }) };
  assistant({ type: "tool_use", id, name: "Bash", input }, "tool_use");
  const [answer] = await hooks("PreToolUse", { tool_name: "Bash", tool_input: input, tool_use_id: id });
  let allow = answer?.permissionDecision === "allow";
  if (!answer) {
    status("waiting");
    allow = await new Promise<boolean>((pick) => {
      screen = { kind: "permission", command, pick };
      draw();
    });
    screen = { kind: "box" };
    status("busy");
  }
  if (!allow) {
    toolResult(id, "The user doesn't want to proceed with this tool use.", true);
    say("  ⎿  Interrupted · What should Claude do instead?");
    userText("[Request interrupted by user for tool use]");
    return;
  }
  const out = background ? launch(command) : Bun.spawnSync(["/bin/sh", "-c", command]).stdout.toString().trim();
  toolResult(id, out);
  await hooks("PostToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: id });
  say(`● Bash(${command})`, `  ⎿  ${out || "(No output)"}`, "● Done.");
  assistant({ type: "text", text: "Done." }, "end_turn");
}

async function ask(question: string, options: string[]): Promise<void> {
  const id = `toolu_${crypto.randomUUID().replaceAll("-", "")}`;
  const questions = [
    { question, header: "Colour", multiSelect: false, options: options.map((label) => ({ label, description: `The colour ${label}` })) },
  ];
  assistant({ type: "tool_use", id, name: "AskUserQuestion", input: { questions } }, "tool_use");
  const [held] = await hooks("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions }, tool_use_id: id });
  let label: string | null;
  if (held?.permissionDecision === "deny") {
    toolResult(id, str(held.permissionDecisionReason) ?? "", true);
    say("● Go ahead.");
    return assistant({ type: "text", text: "Go ahead." }, "end_turn");
  }
  const updated = isRecord(held?.updatedInput) ? held.updatedInput.answers : undefined;
  if (isRecord(updated)) label = str(updated[question]) ?? null;
  else {
    status("waiting");
    label = await new Promise<string | null>((pick) => {
      screen = { kind: "question", question, options, pick };
      draw();
    });
    screen = { kind: "box" };
    status("busy");
  }
  if (label === null) {
    toolResult(id, "The user doesn't want to proceed with this tool use.", true);
    return userText("[Request interrupted by user for tool use]");
  }
  toolResult(id, `Your questions have been answered: "${question}"="${label}".`);
  say("● Answered Claude's questions:", `  ⎿  · ${question} → ${label}`, `● ${label}`);
  assistant({ type: "text", text: label }, "end_turn");
}

async function answer(text: string): Promise<void> {
  const replies = [...text.matchAll(/Reply with just:? (\w+)/g)].map((m) => m[1]!);
  const line = text.match(/Reply with exactly this line: (.+)$/m);
  if (line) replies.push(line[1]!);
  const page = text.match(/Reply with exactly this text:\n([\s\S]+)$/);
  if (page) replies.push(page[1]!);
  const bash = text.match(/exactly this Bash command( in the background)?: (.+)$/m);
  const question = text.match(/question "(.+?)" with options (.+?)\./);
  if (bash) return runBash(bash[2]!, !!bash[1]);
  if (question) return ask(question[1]!, question[2]!.split(", "));
  const thinks = text.startsWith("Think until");
  if (thinks || text.startsWith("Count slowly")) {
    for (let n = 1; n <= 1000; n++) {
      if (await stopped(n > 1 ? 100 : thinks ? 60_000 : 1500)) {
        if (n > 1) {
          assistant({ type: "text", text: Array.from({ length: n - 1 }, (_, i) => i + 1).join("\n") }, "end_turn");
          userText("[Request interrupted by user]");
          return void say("  ⎿  Interrupted · What should Claude do instead?");
        }
        // Nothing streamed yet: the prompt goes back into the box, unless something is typed there.
        const undone = prompts.pop()!;
        lines = lines.slice(0, undone.line);
        leaf = undone.parent;
        if (!input) input = undone.text;
        return;
      }
      say(n === 1 ? "● 1" : `  ${n}`);
      draw();
    }
  }
  await Bun.sleep(1000); // no real answer is quicker, and the phone counts on seeing the turn run
  const said = replies.join("\n") || "OK";
  say(...said.split("\n").map((l, i) => `${i ? "  " : "● "}${l}`), "", "✻ Baked for 0s");
  assistant({ type: "text", text: said }, "end_turn");
}

/** One turn. Messages queued during the last one go in together and get one answer. */
async function run(...texts: string[]): Promise<void> {
  turn = { abort: new AbortController() };
  status("busy");
  for (const text of texts) {
    const prompt = { text, parent: leaf, line: lines.length };
    prompts.push(prompt);
    say("", ...text.split("\n").map((l, i) => (i ? `  ${l}` : `❯ ${l}`)), "");
    draw();
    await hooks("UserPromptSubmit", { prompt: text });
    prompt.parent = leaf;
    userText(text);
  }
  await answer(texts.join("\n"));
  if (!turn.abort.signal.aborted) await hooks("Stop", { stop_hook_active: false });
  turn = null; // after the hooks: a message sent while they run is queued
  const next = queue.splice(0);
  for (const _ of next) write({ type: "queue-operation", operation: "dequeue", timestamp: new Date().toISOString(), sessionId });
  if (next.length) return run(...next);
  status("idle");
  if (offers) screen = { kind: "offer", at: 0 };
  offers = false;
  draw();
}

function start(text: string): void {
  void run(text).catch((err: unknown) => {
    traceCatch(err);
    say(`fake-claude failed: ${String(err)}`);
    draw();
  });
}

function submit(): void {
  const text = input.trim();
  if (!text || text.includes("still taking in the picture")) return; // as Claude drops an Enter until it has
  const wasShell = shell;
  input = "";
  shell = false;
  hint = "";
  if (stash) {
    ({ text: input, shell } = stash);
    stash = null;
    hint = "draft restored";
  }
  const [, kind, value] = text.match(/^\/(model|effort) (\S+)$/) ?? [];
  if (wasShell) say(`! ${text}`, `  ⎿  ${Bun.spawnSync(["/bin/sh", "-c", text]).stdout.toString().trim()}`);
  else if (text === "/rewind") screen = { kind: "rewind", at: prompts.length };
  else if (kind) {
    if (value === "ultracode") {
      ultracode = true;
      say("", `❯ ${text}`, `  ⎿  Ultracode on (this session only): dynamic workflows on every task. Effort stays ${effort}.`);
      return;
    }
    if (kind === "model") model = `${value!.replace(/^./, (c) => c.toUpperCase()).replace("[1m]", "")} 5.6`;
    else effort = value!;
    const done = kind === "model" ? `Set model to ${model}` : `Set effort level to ${value}`;
    say("", `❯ ${text}`, `  ⎿  ${done} and saved as your default for new sessions`);
  } else if (turn) {
    queue.push(text);
    write({ type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), sessionId, content: text });
  } else start(text);
}

function escape(): void {
  if (screen.kind === "question") screen.pick(null);
  else if (screen.kind === "permission") {
    turn?.abort.abort(); // an Escape fires no Stop hook
    screen.pick(false);
  } else if (screen.kind !== "box") screen = { kind: "box" };
  else turn?.abort.abort();
}

function rewindTo(p: Prompt): void {
  leaf = p.parent;
  lines = lines.slice(0, p.line);
  prompts = prompts.slice(0, prompts.indexOf(p));
  input = p.text;
  screen = { kind: "box" };
}

function quit(): never {
  rmSync(nativeFile, { force: true });
  process.stdout.write(`\x1b[?1049l${prompts.length ? `claude --resume ${sessionId}\r\n` : ""}`);
  process.exit(0);
}

const CONTROL: Record<string, () => void> = {
  "\x13": () => {
    if (input) {
      stash = { text: input, shell };
      input = "";
      shell = false;
    } else if (stash) {
      ({ text: input, shell } = stash);
      stash = null;
    }
  },
  "\x15": () => {
    // One display row per press, from the bottom up, and one more for a typed newline.
    const cut = input.length - (wrap(input, process.stdout.columns - 4).at(-1)!.length || 1);
    killed = input.slice(cut) + killed;
    input = input.slice(0, cut);
    hint = "ctrl+y to paste deleted text";
  },
  "\x19": () => {
    input += killed;
  },
  "\x03": () => {
    if (input) input = "";
    else if (Date.now() - exitArmed < 2000) quit();
    exitArmed = Date.now();
    hint = "ctrl+c again to exit";
  },
  "\x7f": () => {
    if (input) input = input.slice(0, -1);
    else shell = false;
  },
};

function menuKey(chunk: string): void {
  if (screen.kind === "offer") {
    const picked = chunk === "\r" ? screen.at : "123".indexOf(chunk);
    if (chunk === "\x1b[B") screen = { kind: "offer", at: Math.min(2, screen.at + 1) };
    else if (picked >= 0) {
      if (picked === 0) say("  Scanning your repo and recent sessions…");
      screen = { kind: "box" };
    }
    return;
  }
  if (screen.kind === "question") {
    const label = screen.options[Number(chunk) - 1];
    if (label) screen.pick(label);
  } else if (screen.kind === "permission") {
    if (chunk === "\r" || chunk === "1") screen.pick(true);
    else if (chunk === "4") screen.pick(false);
  } else if (screen.kind === "rewind") {
    if (chunk === "\x1b[A") screen = { kind: "rewind", at: Math.max(0, screen.at - 1) };
    const chosen = prompts[screen.at];
    if (chunk === "\r") screen = chosen ? { kind: "rewind-mode", prompt: chosen, at: 0 } : { kind: "box" };
  } else if (screen.kind === "rewind-mode") {
    if (chunk === "\x1b[B") screen = { ...screen, at: Math.min(2, screen.at + 1) };
    else if (chunk === "\r") {
      if (screen.at === 0) rewindTo(screen.prompt);
      else screen = { kind: "box" };
    }
  }
}

const KEY = /\x1b\[200~[^]*?\x1b\[201~|\x1b\r|\x1b\[[\d;]*[A-Z~]|[^\x00-\x1f\x7f]+|[^]/g;

function type(text: string): void {
  if (!input && !shell && text === "?") return; // it opens the shortcuts
  if (!input && !shell && text.startsWith("!")) {
    shell = true;
    input = text.slice(1);
  } else input += text;
}

function key(k: string, burst: boolean): void {
  if (k === "\x1b") escape();
  else if (screen.kind !== "box") menuKey(k);
  else if (k === "\n" || k === "\x1b\r" || (k === "\r" && burst)) type("\n");
  else if (k === "\r") submit();
  else if (CONTROL[k]) CONTROL[k]();
  else if (k.startsWith("\x1b[200~")) type(k.slice(6, -6));
  else if (!k.startsWith("\x1b")) type(k);
}

function read(chunk: string): void {
  const keys = chunk.match(KEY) ?? [];
  if (keys.length > 60 && keys.every((k) => k === keys[0])) return; // as the real one drops it
  // Text and Enter in one burst read as a paste, and the Enter becomes a newline.
  for (const k of keys) key(k, keys.length > 1);
  draw();
}

/** The conversation a `--resume` continues, from the file in this directory's project folder. */
async function resume(id: string): Promise<void> {
  const from = `${projectDir}/${id}.jsonl`;
  if (!existsSync(from)) {
    console.log(`No conversation found with session ID: ${id}`);
    process.exit(1);
  }
  const rows = (await Array.fromAsync(jsonlLines(from))).map(parseRecord).filter((r) => r !== null);
  if (forked) for (const r of rows) write({ ...r, sessionId });
  for (const r of rows) {
    if (!r.uuid || !r.message) continue;
    const { content } = r.message;
    if (typeof content === "string") {
      prompts.push({ text: content, parent: r.parentUuid ?? null, line: lines.length });
      say("", `❯ ${content}`, "");
    } else if (content?.[0]?.type === "text") say(`● ${content[0].text}`);
    leaf = r.uuid;
  }
}

if (resumed) await resume(resumed);
process.stdin.setRawMode(true);
process.stdout.write("\x1b[?1049h"); // full-screen, as Claude draws by default
process.stdin.on("data", (d) => read(d.toString()));
process.stdout.on("resize", draw);
status("idle");
draw();
await hooks("SessionStart", { source: resumed ? "resume" : "startup", ...(forked ? { session_id: resumed } : {}) });
if (firstPrompt) start(firstPrompt);
