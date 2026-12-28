import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { loadAllSessions, readSearchArtifacts } from "./search";

let dir: string;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/c0-search-`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(lines: object[]): string {
  const path = `${dir}/t${n++}.jsonl`;
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

const turn = (type: "user" | "assistant", text: string, timestamp: string) => ({
  type,
  timestamp,
  message: { role: type, content: text },
});

test("the last reply and turn time come from the transcript's newest turns, not from bookkeeping after them", () => {
  const filler = Array.from({ length: 700 }, (_, i) =>
    turn("assistant", `filler block ${i} ${"x".repeat(80)}`, "2026-07-01T10:00:00.000Z"),
  );
  const path = transcript([
    ...filler,
    turn("assistant", "z".repeat(300), "2026-07-01T12:00:00.000Z"),
    turn("user", "one more thing", "2026-07-01T12:01:00.000Z"),
    { type: "file-history-snapshot", messageId: "x" },
    { type: "last-prompt", prompt: "..." },
  ]);
  expect(readSearchArtifacts(path)).toEqual({
    lastAssistant: "z".repeat(200) + "...",
    lastTurnAt: Date.parse("2026-07-01T12:01:00.000Z"),
  });
});

test("every session is listed with its name and first prompt, however late or long that is", async () => {
  mkdirSync(`${dir}/-home-x-dev-repo`);
  const at = { cwd: "/home/x/dev/repo", gitBranch: "main" };
  const prompt = (text: string) => ({ type: "user", ...at, message: { role: "user", content: text } });
  const long = "x".repeat(40_000);
  const sessions: Record<string, object[]> = {
    "its first record with a cwd is longer than 32KB": [{ type: "permission-mode" }, prompt(`pasted ${long}`)],
    "a compaction comes before its prompt": [
      { type: "summary", summary: long },
      { type: "system", subtype: "compact_boundary", ...at },
      prompt("after the compaction"),
    ],
    "its long prompt is behind a record with a cwd": [
      { type: "attachment", ...at, attachment: { type: "hook_success" } },
      prompt(`read this log: ${long}`),
    ],
  };
  for (const [id, lines] of Object.entries(sessions))
    writeFileSync(`${dir}/-home-x-dev-repo/${id}.jsonl`, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const names = { "a compaction comes before its prompt": "Fix Login" };
  const rows = await loadAllSessions({ version: 6, names, sources: {} }, [], dir);
  expect(rows.map((r) => r.name).sort()).toEqual(["", "", "Fix Login"]);
  expect(Object.fromEntries(rows.map((r) => [r.sessionId, r.firstPrompt.slice(0, 20)]))).toEqual({
    "its first record with a cwd is longer than 32KB": "pasted xxxxxxxxxxxxx",
    "a compaction comes before its prompt": "after the compaction",
    "its long prompt is behind a record with a cwd": "read this log: xxxxx",
  });
  expect(rows[0]).toMatchObject({ projectPath: "/home/x/dev/repo", branch: "main" });
});

test("loading every session leaves the event loop free between batches: the bridge does it while the phone waits", async () => {
  const project = `${dir}/-home-x-dev-repo`;
  mkdirSync(project);
  for (let i = 0; i < 100; i++) {
    const record = { type: "user", cwd: "/home/x/dev/repo", sessionId: `s${i}`, message: { role: "user", content: "hi" } };
    writeFileSync(`${project}/s${i}.jsonl`, JSON.stringify(record) + "\n");
  }
  let turns = 0;
  const other = setInterval(() => turns++, 0);
  try {
    expect(await loadAllSessions({ version: 6, names: {}, sources: {} }, [], dir)).toHaveLength(100);
  } finally {
    clearInterval(other);
  }
  expect(turns).toBeGreaterThanOrEqual(4);
});

test("a session a program started is marked: a print run, another T3 thread's agent, but not one you started in T3", async () => {
  const project = `${dir}/-home-x-dev-repo`;
  mkdirSync(project);
  const agent = '[T3 Code: the agent in T3 thread "a1" sent this message, not the user.] Review the diff';
  const own = (id: string, entrypoint: string, content: string) => ({
    type: "user",
    cwd: "/home/x/dev/repo",
    sessionId: id,
    entrypoint,
    message: { role: "user", content },
  });
  const files: Record<string, object[]> = {
    print: [own("print", "sdk-cli", "summarize this")],
    agent: [own("agent", "t3-code", agent)],
    "by hand in t3": [own("by hand in t3", "t3-code", "fix the login"), own("by hand in t3", "t3-code", agent)],
    terminal: [own("terminal", "cli", "fix the login")],
    "your fork of an agent's": [own("agent", "t3-code", agent), own("your fork of an agent's", "cli", "now explain it")],
    "a program's fork": [
      own("terminal", "cli", "fix the login"),
      ...Array.from({ length: 9 }, () => ({ ...own("terminal", "cli", "x".repeat(9000)), type: "assistant" })),
      own("a program's fork", "sdk-cli", "summarize this"),
    ],
  };
  for (const [id, lines] of Object.entries(files))
    writeFileSync(`${project}/${id}.jsonl`, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const rows = await loadAllSessions({ version: 6, names: {}, sources: {} }, [], dir);
  expect(
    rows
      .filter((r) => r.automated)
      .map((r) => r.sessionId)
      .sort(),
  ).toEqual(["a program's fork", "agent", "print"]);
  expect(rows).toHaveLength(6);
});

test("a second load reads only what changed since the first, and forgets deleted sessions", async () => {
  const project = `${dir}/-home-x-dev-repo`;
  mkdirSync(project);
  const line = (text: string, timestamp: string) =>
    JSON.stringify({ type: "user", cwd: "/home/x/dev/repo", timestamp, message: { role: "user", content: text } }) + "\n";
  for (const id of ["idle", "live", "deleted"]) writeFileSync(`${project}/${id}.jsonl`, line(`start ${id}`, "2026-07-01T10:00:00.000Z"));
  const load = async () =>
    (await loadAllSessions({ version: 6, names: {}, sources: {} }, [], dir)).map((r) => [r.sessionId, r.modified.getUTCHours()]);
  expect(await load()).toHaveLength(3);
  appendFileSync(`${project}/live.jsonl`, line("one more", "2026-07-01T12:00:00.000Z"));
  rmSync(`${project}/deleted.jsonl`);
  const read = spyOn(Bun, "file");
  try {
    expect(await load()).toEqual([
      ["live", 12],
      ["idle", 10],
    ]);
    const paths = new Set(read.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith(project)));
    expect([...paths]).toEqual([`${project}/live.jsonl`]);
  } finally {
    read.mockRestore();
  }
});
