import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { TEST_HOME } from "../../test/helpers/home";
import { InboxStore } from "./inbox-store";
import { forkParent, linkForks } from "./fork-origin";

const PARENT = "11111111-1111-1111-1111-111111111111";
const CHILD = "22222222-2222-2222-2222-222222222222";

async function transcript(name: string, records: object[]): Promise<string> {
  const path = join(TEST_HOME, `fork-origin-${name}.jsonl`);
  await Bun.write(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

test("forkParent: the first assistant record's requestSessionId names the parent", async () => {
  const user = { type: "user", sessionId: CHILD, uuid: "u1", message: { content: "hi" } };
  const reply = { type: "assistant", sessionId: CHILD, uuid: "a1" };
  const copied = { ...reply, requestSessionId: PARENT };
  const cases: [name: string, records: object[], parent: string | null | undefined][] = [
    ["Claude's own fork", [{ type: "mode", sessionId: CHILD }, user, copied, { ...reply, uuid: "a2" }], PARENT],
    // Its source may be a parked job, and the launcher links the parent.
    [
      "a copy claude0 seeded",
      [
        { type: "mode", sessionId: PARENT },
        { ...reply, sessionId: PARENT },
      ],
      null,
    ],
    ["a session's own first reply", [{ type: "file-history-snapshot" }, user, reply, copied], null],
    ["no reply yet", [user], undefined],
  ];
  for (const [name, records, parent] of cases)
    expect([name, await forkParent(CHILD, await transcript("forkparent", records))]).toEqual([name, parent]);
  expect(await forkParent(CHILD, join(TEST_HOME, "missing.jsonl"))).toBeUndefined();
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
      return files[id] ? [files[id]] : [];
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
});
