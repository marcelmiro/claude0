import { expect, test } from "bun:test";
import { InboxStore } from "./inbox-store";
import { closeOut, type CloseVerb } from "./inbox-verbs";

const VERBS: CloseVerb[] = [{ kind: "archive" }, { kind: "snooze", until: 5000 }, { kind: "block", note: "on review" }];

test("closeOut: each verb is filed before its pane closes, so discovery never sees a closed pane with nothing filed", async () => {
  for (const verb of VERBS) {
    const store = new InboxStore(":memory:");
    let filed = false;
    const ok = await closeOut(store, "a", verb, 1, async () => {
      filed = verb.kind === "archive" ? store.isArchived("a") : store.dispositions().has("a");
    });
    expect([verb.kind, ok, filed]).toEqual([verb.kind, true, true]);
    store.close();
  }
});

test("closeOut: a snooze or block on an archived session is refused with its pane left open; Done again closes it", async () => {
  const store = new InboxStore(":memory:");
  store.archive("a", 1);
  let closed = 0;
  const run = (verb: CloseVerb) => closeOut(store, "a", verb, 2, async () => void closed++);
  expect(await run({ kind: "snooze", until: 5000 })).toBe(false);
  expect(await run({ kind: "block", note: "" })).toBe(false);
  expect(closed).toBe(0);
  expect(await run({ kind: "archive" })).toBe(true);
  expect(closed).toBe(1);
  store.close();
});

test("closeOut: a snooze keeps the device that set it and its wake prompt", async () => {
  const store = new InboxStore(":memory:");
  await closeOut(store, "a", { kind: "snooze", until: 5000, deviceId: "phone", wakePrompt: "check it" }, 1, async () => {});
  expect(store.dispositions().get("a")).toMatchObject({ until: 5000, deviceId: "phone", note: "check it" });
  expect(store.checks()).toEqual([{ sessionId: "a", at: 5000, prompt: "check it", createdAt: 1 }]);
  store.close();
});
