import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "./inbox-store";
import { forkParent, linkForks } from "./fork-origin";

const PARENT = "11111111-1111-1111-1111-111111111111";
const CHILD = "22222222-2222-2222-2222-222222222222";

async function transcript(name: string, records: object[]): Promise<string> {
  const path = join(tmpdir(), `fork-origin-${name}-${Date.now()}.jsonl`);
  await Bun.write(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

describe("forkParent", () => {
  test("Claude's own fork: the copied assistant record's requestSessionId names the parent", async () => {
    const path = await transcript("native", [
      { type: "mode", sessionId: CHILD },
      { type: "user", sessionId: CHILD, uuid: "u1", message: { content: "one" } },
      { type: "assistant", sessionId: CHILD, uuid: "a1", requestSessionId: PARENT },
      { type: "assistant", sessionId: CHILD, uuid: "a2" },
    ]);
    expect(await forkParent(CHILD, path)).toBe(PARENT);
  });

  test("claude0's seeded copy is not read as a fork: its source may be a parked job, and the launcher links the parent", async () => {
    const path = await transcript("seeded", [
      { type: "mode", sessionId: PARENT },
      { type: "assistant", sessionId: PARENT, uuid: "a1" },
    ]);
    expect(await forkParent(CHILD, path)).toBeNull();
  });

  test("a session's own first reply proves it isn't a fork", async () => {
    const path = await transcript("plain", [
      { type: "file-history-snapshot" },
      { type: "user", sessionId: CHILD, uuid: "u1", message: { content: "hi" } },
      { type: "assistant", sessionId: CHILD, uuid: "a1" },
      { type: "assistant", sessionId: CHILD, uuid: "a2", requestSessionId: PARENT },
    ]);
    expect(await forkParent(CHILD, path)).toBeNull();
  });

  test("no reply yet, or no file: undecided", async () => {
    const path = await transcript("fresh", [{ type: "user", sessionId: CHILD, uuid: "u1", message: { content: "hi" } }]);
    expect(await forkParent(CHILD, path)).toBeUndefined();
    expect(await forkParent(CHILD, join(tmpdir(), "fork-origin-missing.jsonl"))).toBeUndefined();
  });
});

describe("linkForks", () => {
  test("links a fork once, remembers a non-fork, retries an undecided session", async () => {
    const OTHER = "33333333-3333-3333-3333-333333333333";
    const FRESH = "44444444-4444-4444-4444-444444444444";
    const files: Record<string, string> = {
      [CHILD]: await transcript("lf-fork", [{ type: "assistant", sessionId: CHILD, requestSessionId: PARENT }]),
      [OTHER]: await transcript("lf-plain", [{ type: "assistant", sessionId: OTHER }]),
      [FRESH]: await transcript("lf-fresh", [{ type: "user", sessionId: FRESH }]),
    };
    const reads: string[] = [];
    const paths = async (id: string) => {
      reads.push(id);
      return files[id] ? [files[id]!] : [];
    };
    const store = new InboxStore(":memory:");
    await linkForks(store, [CHILD, OTHER, FRESH], paths);
    expect(store.links()).toEqual([{ child: CHILD, parent: PARENT }]);
    reads.length = 0;
    await linkForks(store, [CHILD, OTHER, FRESH], paths);
    expect(reads).toEqual([FRESH]);
  });

  test("a fork that moved project dirs and back: the copied history may sit in a later file", async () => {
    const back = await transcript("lf-moved-back", [{ type: "assistant", sessionId: CHILD }]);
    const original = await transcript("lf-original", [{ type: "assistant", sessionId: CHILD, requestSessionId: PARENT }]);
    const store = new InboxStore(":memory:");
    await linkForks(store, [CHILD], async () => [back, original]);
    expect(store.links()).toEqual([{ child: CHILD, parent: PARENT }]);
  });

  test("a session already linked by a launcher or a handoff keeps its link", async () => {
    const store = new InboxStore(":memory:");
    store.link(CHILD, "55555555-5555-5555-5555-555555555555", "handoff", 1);
    const file = await transcript("lf-linked", [{ type: "assistant", sessionId: CHILD, requestSessionId: PARENT }]);
    await linkForks(store, [CHILD], async () => [file]);
    expect(store.parentOf(CHILD)).toEqual({ parentId: "55555555-5555-5555-5555-555555555555", kind: "handoff" });
  });
});
