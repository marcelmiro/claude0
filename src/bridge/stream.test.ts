import { test, expect } from "bun:test";
import { addClient, deltaTurns, pushTranscript, rememberRev, removeClient, subscribe, transcriptGetBody, turnKey } from "./stream";
import { applyTranscriptEvent, withAppend } from "../shared/sync.js";
import type { TranscriptAppend, TranscriptEvent, TranscriptPayload, SlimTurn } from "../types";
import { isRecord, parseJson } from "../core/parse";

/** The transcript frames in a connection's output. Below the `kind` it checks, the shape is trusted: these are pushTranscript's own frames, built from typed payloads. */
function transcriptFrames(out: string[]): TranscriptEvent[] {
  return out
    .map((f) => parseJson(f.replace(/^data: /, "").trim()))
    .filter(
      (f): f is TranscriptEvent =>
        isRecord(f) && f.type === "transcript" && typeof f.sessionId === "string" && (f.kind === "snapshot" || f.kind === "append"),
    );
}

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
function connect(deviceId: string): { frames: () => TranscriptEvent[]; close: () => void } {
  const out: string[] = [];
  const decoder = new TextDecoder();
  const c = { enqueue: (b: Uint8Array) => void out.push(decoder.decode(b)) };
  addClient(c, deviceId);
  return {
    frames: () => transcriptFrames(out),
    close: () => {
      removeClient(c);
      subscribe(deviceId, null);
    },
  };
}

const turnsOf = (...texts: string[]): SlimTurn[] => texts.map((t) => ({ role: "user", content: [{ type: "text", text: t }] }));
const tx = (rev: string, turns: SlimTurn[], fields: Partial<TranscriptPayload> = {}): TranscriptPayload => ({
  approval: null,
  dialog: null,
  macDraft: null,
  ...fields,
  rev,
  turns,
});

test("subscribing with the current rev pushes a zero-turn append carrying the volatile fields", () => {
  const dev = connect("dev-held");
  subscribe("dev-held", "s1", "rev-1");
  pushTranscript(
    "s1",
    tx("rev-1", turnsOf("a", "b"), { approval: { sessionId: "s1", ts: 1, tool: "Bash", tool_use_id: "t1", input: {} } }),
  );
  const [f] = dev.frames();
  expect(f).toMatchObject({ kind: "append", fromIndex: 2, newTurns: [], payload: { rev: "rev-1", approval: { tool: "Bash" } } });
  dev.close();
});

test("subscribing with a rev the bridge never handed out gets the full snapshot", () => {
  const dev = connect("dev-stale");
  subscribe("dev-stale", "s1", "rev-unknown");
  pushTranscript("s1", tx("rev-1", turnsOf("a", "b")));
  expect(dev.frames()[0]).toMatchObject({ kind: "snapshot", payload: { turns: turnsOf("a", "b") } });
  dev.close();
});

test("the held rev is consumed by the first push — later pushes delta against what was pushed", () => {
  const dev = connect("dev-next");
  subscribe("dev-next", "s1", "rev-1");
  pushTranscript("s1", tx("rev-1", turnsOf("a")));
  pushTranscript("s1", tx("rev-2", turnsOf("a", "b")));
  expect(dev.frames()[1]).toMatchObject({ kind: "append", fromIndex: 1, newTurns: turnsOf("b") });
  dev.close();
});

test("subscribing with a stale but remembered rev appends only what changed since it", () => {
  const dev = connect("dev-moved");
  rememberRev("s-moved", { rev: "rev-1", turns: turnsOf("a", "b") }); // the GET the device applied
  subscribe("dev-moved", "s-moved", "rev-1");
  pushTranscript("s-moved", tx("rev-2", turnsOf("a", "b", "c")));
  expect(dev.frames()[0]).toMatchObject({ kind: "append", fromIndex: 2, newTurns: turnsOf("c"), payload: { rev: "rev-2" } });
  dev.close();
});

test("a pushed rev is remembered for the next subscribe", () => {
  const dev = connect("dev-again");
  subscribe("dev-again", "s-again", null);
  pushTranscript("s-again", tx("rev-1", turnsOf("a"))); // snapshot: nothing known
  subscribe("dev-again", "s-again", "rev-1"); // e.g. the stream reconnected
  pushTranscript("s-again", tx("rev-2", turnsOf("a", "b")));
  expect(dev.frames().map((f) => f.kind)).toEqual(["snapshot", "append"]);
  expect(dev.frames()[1]).toMatchObject({ fromIndex: 1, newTurns: turnsOf("b") });
  dev.close();
});

test("pushTranscript reports each device's frame kind and size", () => {
  const dev = connect("dev-report");
  subscribe("dev-report", "s-report", null);
  const sent = pushTranscript("s-report", tx("r", turnsOf("a")));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ kind: "snapshot", fromIndex: 0 });
  expect(sent[0]!.bytes).toBeGreaterThan(0);
  dev.close();
});

test("a push the device never received makes the next append refetch, not keep a stale turn", () => {
  // r2 (t1 gets its result) goes out while the stream is down, then r3
  // (t2 gets its result) appends from index 2 — on the device's r1 copy that would keep t1
  // without its result, tagged r3. The append names its base, so the device refetches.
  const out: string[] = [];
  const dec = new TextDecoder();
  const mk = () => ({ enqueue: (b: Uint8Array) => void out.push(dec.decode(b)) });
  const frames = () => transcriptFrames(out);
  const c1 = mk();
  addClient(c1, "dev-flap");
  subscribe("dev-flap", "s-flap", null);
  pushTranscript("s-flap", tx("r1", turnsOf("p", "t1", "t2", "t3")));
  const held = applyTranscriptEvent(null, frames()[0]!);
  if ("needsFetch" in held) throw new Error("expected the snapshot to apply");
  removeClient(c1); // stream drops; the subscription survives the grace period
  pushTranscript("s-flap", tx("r2", turnsOf("p", "t1 done", "t2", "t3")));
  const c2 = mk();
  addClient(c2, "dev-flap");
  pushTranscript("s-flap", tx("r3", turnsOf("p", "t1 done", "t2 done", "t3")));
  const f = frames()[1]!;
  expect(f).toMatchObject({ kind: "append", baseRev: "r2", fromIndex: 2 });
  expect(applyTranscriptEvent(held.data, f)).toEqual({ needsFetch: true });
  removeClient(c2);
  subscribe("dev-flap", null);
});

test("appends name the rev they were built on: the declared held rev, then each pushed rev", () => {
  const dev = connect("dev-base");
  rememberRev("s-base", { rev: "r1", turns: turnsOf("a") });
  subscribe("dev-base", "s-base", "r1");
  pushTranscript("s-base", tx("r2", turnsOf("a", "b")));
  pushTranscript("s-base", tx("r3", turnsOf("a", "b", "c")));
  expect(dev.frames().map((f) => (f.kind === "append" ? f.baseRev : null))).toEqual(["r1", "r2"]);
  dev.close();
});

function deltaBody(body: TranscriptPayload | TranscriptAppend): TranscriptAppend {
  if (!("append" in body)) throw new Error("expected a delta body");
  return body;
}

test("a delta GET over a remembered rev ships only the changed tail, and rebuilds the full payload", () => {
  const held = tx("g1", turnsOf("a", "b"));
  transcriptGetBody("s-get", held, null); // the GET that handed out g1
  const approval = { sessionId: "s-get", ts: 1, tool: "Bash", tool_use_id: "t1", input: {} };
  const now = tx("g2", turnsOf("a", "b", "c"), { approval });
  const body = transcriptGetBody("s-get", now, "g1");
  expect(body).toEqual({
    rev: "g2",
    approval,
    dialog: null,
    macDraft: null,
    append: { baseRev: "g1", fromIndex: 2, newTurns: turnsOf("c") },
  });
  expect(withAppend(held, deltaBody(body))).toEqual(now);
});

test("a delta GET re-ships from a turn amended in place (a tool result landing on an earlier turn)", () => {
  const held = tx("g1", turnsOf("p", "call 1", "call 2"));
  transcriptGetBody("s-amend", held, null);
  const now = tx("g2", turnsOf("p", "call 1 done", "call 2"));
  const body = transcriptGetBody("s-amend", now, "g1");
  expect(deltaBody(body).append).toMatchObject({ fromIndex: 1, newTurns: turnsOf("call 1 done", "call 2") });
  expect(withAppend(held, deltaBody(body))).toEqual(now);
});

test("a GET whose held rev the bridge doesn't remember, or that didn't opt in, gets the full payload", () => {
  const now = tx("g2", turnsOf("a", "b"));
  expect(transcriptGetBody("s-full", now, "never-handed-out")).toBe(now);
  transcriptGetBody("s-full", tx("g1", turnsOf("a")), null);
  expect(transcriptGetBody("s-full", now, null)).toBe(now);
});

test("a full GET is remembered, so the next delta GET and subscribe both build on it", () => {
  transcriptGetBody("s-chain", tx("g1", turnsOf("a")), null);
  expect(deltaBody(transcriptGetBody("s-chain", tx("g2", turnsOf("a", "b")), "g1")).append).toMatchObject({ baseRev: "g1", fromIndex: 1 });
  const dev = connect("dev-chain");
  subscribe("dev-chain", "s-chain", "g2");
  pushTranscript("s-chain", tx("g3", turnsOf("a", "b", "c")));
  expect(dev.frames()[0]).toMatchObject({ kind: "append", baseRev: "g2", fromIndex: 2, newTurns: turnsOf("c") });
  dev.close();
});

test("a tail slice (no rev) passes through whole and is never remembered", () => {
  const tail: TranscriptPayload = { approval: null, dialog: null, macDraft: null, turns: turnsOf("b"), partial: true };
  expect(transcriptGetBody("s-tail", tail, "g1")).toBe(tail);
});
