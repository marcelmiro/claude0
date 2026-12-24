import { expect, test } from "bun:test";
import { inOrder } from "./key-queue";

test("one session's requests type one after another, in order, and a failed one doesn't hold up the next", async () => {
  const keys: string[] = [];
  const typing =
    (name: string, fail = false) =>
    async () => {
      keys.push(`${name}<`);
      await Bun.sleep(5);
      keys.push(`${name}>`);
      if (fail) throw new Error(name);
      return name;
    };
  const results = await Promise.allSettled([
    inOrder("s1", typing("send")),
    inOrder("s1", typing("stop", true)),
    inOrder("s1", typing("clear")),
  ]);
  expect(keys).toEqual(["send<", "send>", "stop<", "stop>", "clear<", "clear>"]);
  expect(results.map((r) => (r.status === "fulfilled" ? r.value : "failed"))).toEqual(["send", "failed", "clear"]);
});

test("another session doesn't wait", async () => {
  const order: string[] = [];
  await Promise.all([
    inOrder("s1", async () => {
      await Bun.sleep(20);
      order.push("s1");
    }),
    inOrder("s2", async () => void order.push("s2")),
  ]);
  expect(order).toEqual(["s2", "s1"]);
});
