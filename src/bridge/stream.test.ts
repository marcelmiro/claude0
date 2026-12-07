import { test, expect } from "bun:test";
import { addClient, deltaTurns, pushTranscript, rememberRev, removeClient, subscribe, turnKey } from "./stream";

const keys = (...texts: string[]) => texts.map((t) => turnKey({ role: "user", text: t }));

test("first push (no prior keys) is a snapshot", () => {
  expect(deltaTurns(null, keys("a"))).toEqual({ kind: "snapshot" });
});

test("pure extension appends from the prefix end", () => {
  expect(deltaTurns(keys("a", "b"), keys("a", "b", "c"))).toEqual({ kind: "append", fromIndex: 2 });
});

test("identical turn lists append zero turns (volatile-only change)", () => {
  expect(deltaTurns(keys("a", "b"), keys("a", "b"))).toEqual({ kind: "append", fromIndex: 2 });
});

test("last turn amended in place (streaming text) appends from that turn", () => {
  expect(deltaTurns(keys("a", "partial"), keys("a", "partial grown", "next"))).toEqual({
    kind: "append",
    fromIndex: 1,
  });
});

test("one-turn truncation is an append with no new turns", () => {
  expect(deltaTurns(keys("a", "b"), keys("a"))).toEqual({ kind: "append", fromIndex: 1 });
});

test("rewind (shrink past the last turn) appends nothing from the kept prefix", () => {
  expect(deltaTurns(keys("a", "b", "c"), keys("a"))).toEqual({ kind: "append", fromIndex: 1 });
});

test("branch flip (diverging prefix) appends from the divergence", () => {
  expect(deltaTurns(keys("a", "b", "c"), keys("a", "x", "y", "z"))).toEqual({ kind: "append", fromIndex: 1 });
});

test("a result landing on an earlier turn (parallel tool calls) appends from that turn", () => {
  expect(deltaTurns(keys("p", "t1", "t2", "t3"), keys("p", "t1 done", "t2", "t3", "t4"))).toEqual({
    kind: "append",
    fromIndex: 1,
  });
});

test("turnKey is stable for equal turns and differs for different ones", () => {
  const t = { role: "assistant", content: [{ type: "text", text: "hi" }] };
  expect(turnKey(t)).toBe(turnKey(structuredClone(t)));
  expect(turnKey(t)).not.toBe(turnKey({ ...t, role: "user" }));
});

// A fake SSE connection for one device: decodes every transcript frame pushed to it.
function connect(deviceId: string): { frames: () => Record<string, unknown>[]; close: () => void } {
  const out: string[] = [];
  const decoder = new TextDecoder();
  const c = { enqueue: (b: Uint8Array) => out.push(decoder.decode(b)) } as unknown as ReadableStreamDefaultController;
  addClient(c, deviceId);
  return {
    frames: () =>
      out.map((f) => JSON.parse(f.replace(/^data: /, "").trim())).filter((f) => f.type === "transcript"),
    close: () => {
      removeClient(c);
      subscribe(deviceId, null);
    },
  };
}

const turnsOf = (...texts: string[]) => texts.map((t) => ({ role: "user", text: t }));

test("subscribing with the current rev pushes a zero-turn append carrying the volatile fields", () => {
  const dev = connect("dev-held");
  subscribe("dev-held", "s1", "rev-1");
  pushTranscript("s1", { rev: "rev-1", turns: turnsOf("a", "b"), approval: { tool: "Bash" } });
  const [f] = dev.frames();
  expect(f).toMatchObject({ kind: "append", fromIndex: 2, newTurns: [], payload: { rev: "rev-1", approval: { tool: "Bash" } } });
  dev.close();
});

test("subscribing with a rev the bridge never handed out gets the full snapshot", () => {
  const dev = connect("dev-stale");
  subscribe("dev-stale", "s1", "rev-unknown");
  pushTranscript("s1", { rev: "rev-1", turns: turnsOf("a", "b") });
  expect(dev.frames()[0]).toMatchObject({ kind: "snapshot", payload: { turns: turnsOf("a", "b") } });
  dev.close();
});

test("the held rev is consumed by the first push — later pushes delta against what was pushed", () => {
  const dev = connect("dev-next");
  subscribe("dev-next", "s1", "rev-1");
  pushTranscript("s1", { rev: "rev-1", turns: turnsOf("a") });
  pushTranscript("s1", { rev: "rev-2", turns: turnsOf("a", "b") });
  expect(dev.frames()[1]).toMatchObject({ kind: "append", fromIndex: 1, newTurns: turnsOf("b") });
  dev.close();
});

test("subscribing with a stale but remembered rev appends only what changed since it", () => {
  const dev = connect("dev-moved");
  rememberRev("s-moved", { rev: "rev-1", turns: turnsOf("a", "b") }); // the GET the device applied
  subscribe("dev-moved", "s-moved", "rev-1");
  pushTranscript("s-moved", { rev: "rev-2", turns: turnsOf("a", "b", "c") });
  expect(dev.frames()[0]).toMatchObject({ kind: "append", fromIndex: 2, newTurns: turnsOf("c"), payload: { rev: "rev-2" } });
  dev.close();
});

test("a pushed rev is remembered for the next subscribe", () => {
  const dev = connect("dev-again");
  subscribe("dev-again", "s-again", null);
  pushTranscript("s-again", { rev: "rev-1", turns: turnsOf("a") }); // snapshot: nothing known
  subscribe("dev-again", "s-again", "rev-1"); // e.g. the stream reconnected
  pushTranscript("s-again", { rev: "rev-2", turns: turnsOf("a", "b") });
  expect(dev.frames().map((f) => f.kind)).toEqual(["snapshot", "append"]);
  expect(dev.frames()[1]).toMatchObject({ fromIndex: 1, newTurns: turnsOf("b") });
  dev.close();
});

test("pushTranscript reports each device's frame kind and size", () => {
  const dev = connect("dev-report");
  subscribe("dev-report", "s-report", null);
  const sent = pushTranscript("s-report", { rev: "r", turns: turnsOf("a") });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ kind: "snapshot", fromIndex: 0 });
  expect(sent[0]!.bytes).toBeGreaterThan(0);
  dev.close();
});
