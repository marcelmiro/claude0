import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname } from "path";
import { SEARCH_DB, indexOnce, indexProgress, searchIndex } from "./search-index";

let projects: string;
const ID = "11111111-1111-1111-1111-111111111111";
const FORK = "22222222-2222-2222-2222-222222222222";

beforeEach(() => {
  projects = mkdtempSync(`${tmpdir()}/c0-index-`);
  mkdirSync(`${projects}/-home-x-dev-repo`);
  mkdirSync(dirname(SEARCH_DB), { recursive: true });
  for (const s of ["", "-wal", "-shm"]) rmSync(`${SEARCH_DB}${s}`, { force: true });
});
afterEach(() => {
  rmSync(projects, { recursive: true, force: true });
});

const file = (id = ID) => `${projects}/-home-x-dev-repo/${id}.jsonl`;
const user = (text: string, sessionId = ID) => JSON.stringify({ type: "user", sessionId, message: { role: "user", content: text } });
const reply = (text: string, sessionId = ID) =>
  JSON.stringify({
    type: "assistant",
    sessionId,
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secretthought" },
        { type: "text", text },
        { type: "tool_use", id: "t", name: "Bash", input: { command: "toolinputword" } },
      ],
    },
  });
const toolResult = (text: string) =>
  JSON.stringify({
    type: "user",
    sessionId: ID,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: text }] },
  });
const index = () => indexOnce({ projectsDir: projects });
/** The sessions holding a word, or anything starting with it. */
function hits(word: string): string[] {
  const owner = new Map(searchIndex.passages().map((p) => [p.id, p.session]));
  return [...new Set(searchIndex.find(`"${word}"*`).map((id) => owner.get(id) ?? "nobody"))];
}

test("prose is indexed; tool traffic and thinking are not", async () => {
  writeFileSync(
    file(),
    [user("please fix the zeppelin"), reply("fixed the zeppelin mooring"), toolResult("tooloutputword")].join("\n") + "\n",
  );
  await index();
  expect(hits("zeppelin")).toEqual([ID]);
  expect(hits("moor")).toEqual([ID]); // prefix
  expect(hits("tooloutputword")).toEqual([]);
  expect(hits("toolinputword")).toEqual([]);
  expect(hits("secretthought")).toEqual([]);
  expect(searchIndex.text(searchIndex.find('"mooring"')[0]!)).toBe("please fix the zeppelin fixed the zeppelin mooring");
  expect(searchIndex.terms()).toContain("mooring");
});

test("appends are read from the byte offset; an unterminated line waits for its newline", async () => {
  writeFileSync(file(), `${user("café première ünïcode 🚀 alpha")}\n${user("half-written bravo")}`);
  await index();
  expect(hits("alpha")).toEqual([ID]);
  expect(hits("bravo")).toEqual([]); // no newline yet
  appendFileSync(file(), `\n${user("charlie")}\n`);
  await index();
  expect(hits("bravo")).toEqual([ID]);
  expect(hits("charlie")).toEqual([ID]);
  // each record indexed once despite the multi-byte text before the offset
  const db = new Database(SEARCH_DB, { readonly: true });
  const text = db.query<{ t: string }, []>("SELECT group_concat(text, ' ') AS t FROM prose").get()!.t;
  db.close();
  expect(text.match(/alpha/g)).toHaveLength(1);
  expect(text.match(/bravo/g)).toHaveLength(1);
});

test("a rewritten file is indexed from scratch, and a deleted one's words are gone", async () => {
  writeFileSync(file(), `${user("firstword")}\n`);
  await index();
  writeFileSync(`${projects}/replacement`, `${user("replacedword, in a file that is longer and has a new inode")}\n`);
  renameSync(`${projects}/replacement`, file());
  await index();
  expect([hits("firstword"), hits("replacedword")]).toEqual([[], [ID]]);
  writeFileSync(file(), `${user("shrunk")}\n`); // same inode, smaller
  await index();
  expect([hits("replacedword"), hits("shrunk")]).toEqual([[], [ID]]);
  rmSync(file());
  expect((await index()).dropped).toBe(1);
  expect(hits("shrunk")).toEqual([]);
});

test("a fork's copied parent records are skipped (the parent's file holds them)", async () => {
  writeFileSync(file(FORK), `${user("parentword", ID)}\n${user("forkword", FORK)}\n`);
  await index();
  expect(hits("parentword")).toEqual([]);
  expect(hits("forkword")).toEqual([FORK]);
});

test.each<[string, () => void]>([
  [
    "another schema version",
    () => {
      const db = new Database(SEARCH_DB);
      db.run("UPDATE meta SET value = 'old' WHERE key = 'schema_version'");
      db.run("DELETE FROM prose");
      db.close();
    },
  ],
  [
    "a corrupt file",
    () => {
      for (const s of ["-wal", "-shm"]) rmSync(`${SEARCH_DB}${s}`, { force: true }); // as the last writer leaves it
      writeFileSync(SEARCH_DB, "not a database ".repeat(100));
    },
  ],
])("%s: the index is rebuilt", async (_, spoil) => {
  writeFileSync(file(), `${user("survivor")}\n`);
  await index();
  spoil();
  await index();
  expect(hits("survivor")).toEqual([ID]);
});

test("a long conversation is kept in passages that split no word, and the version follows every change", async () => {
  const text = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ");
  writeFileSync(file(), `${user(text)}\n`);
  await index();
  const passages = searchIndex.passages();
  expect(passages.length).toBeGreaterThan(2);
  for (const p of passages) expect(searchIndex.text(p.id)!.length).toBeLessThanOrEqual(2000);
  expect(passages.map((p) => searchIndex.text(p.id)).join(" ")).toBe(text);
  const before = searchIndex.version();
  expect(searchIndex.version()).toBe(before);
  appendFileSync(file(), `${user("more")}\n`);
  await index();
  expect(searchIndex.version()).not.toBe(before);
});

test("a session a program started is left out, even when that shows only in a later pass", async () => {
  const agent = user("[T3 Code: the agent in T3 thread x sent this message, not the user.] zeppelin review");
  writeFileSync(file(), `${reply("zeppelin preamble")}\n`);
  await index();
  expect(hits("zeppelin")).toEqual([ID]);
  appendFileSync(file(), `${agent}\n`);
  await index();
  expect(hits("zeppelin")).toEqual([]);
  appendFileSync(file(), `${reply("zeppelin findings")}\n`);
  expect((await index()).files).toBe(0);
  expect(hits("zeppelin")).toEqual([]);
});

test("progress reads 0 before the first pass and null once built, even with no projects dir yet", async () => {
  expect(indexProgress()).toBe(0);
  expect((await indexOnce({ projectsDir: `${projects}/missing` })).files).toBe(0);
  expect(indexProgress()).toBeNull();
});
