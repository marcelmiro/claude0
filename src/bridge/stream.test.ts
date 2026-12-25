import { test, expect } from "bun:test";
import { addClient, deltaTurns, pushTranscript, removeClient, subscribe, transcriptGetBody, turnKey } from "./stream";
import { applyTranscriptEvent, withAppend } from "../shared/sync.js";
import type { TranscriptAppend, TranscriptEvent, TranscriptPayload, SlimTurn } from "../types";
import { isRecord, parseJson } from "../core/parse";

/** Trusts the shape below the `kind` it checks: these are pushTranscript's own frames. */
function transcriptFrames(out: string[]): TranscriptEvent[] {
  return out
    .map((f) => parseJson(f.replace(/^data: /, "").trim()))
    .filter(
      (f): f is TranscriptEvent =>
        isRecord(f) && f.type === "transcript" && typeof f.sessionId === "string" && (f.kind === "snapshot" || f.kind === "append"),
    );
}

const keys = (...texts: string[]) => texts.map((t) => turnKey({ role: "user", text: t }));

test.each<[string, string[] | null, string[], number | null]>([
  ["nothing held: a snapshot", null, ["a"], null],
  ["new turns", ["a", "b"], ["a", "b", "c"], 2],
  ["only the other fields changed", ["a", "b"], ["a", "b"], 2],
  ["the last turn grew (streaming text)", ["a", "partial"], ["a", "partial grown", "next"], 1],
  ["a rewind", ["a", "b", "c"], ["a"], 1],
  ["a result landing on an earlier turn (parallel tool calls)", ["p", "t1", "t2", "t3"], ["p", "t1 done", "t2", "t3", "t4"], 1],
])("the changed tail: %s", (_name, held, now, fromIndex) => {
  expect(deltaTurns(held && keys(...held), keys(...now))).toEqual(
    fromIndex === null ? { kind: "snapshot" } : { kind: "append", fromIndex },
  );
});

// A fake SSE connection for one device.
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

test("a device that holds the current rev gets no turns, only the other fields; the next push builds on it", () => {
  const dev = connect("dev-held");
  subscribe("dev-held", "s1", "rev-1");
  pushTranscript(
    "s1",
    tx("rev-1", turnsOf("a", "b"), { approval: { sessionId: "s1", ts: 1, tool: "Bash", tool_use_id: "t1", input: {} } }),
  );
  pushTranscript("s1", tx("rev-2", turnsOf("a", "b", "c")));
  expect(dev.frames()).toMatchObject([
    { kind: "append", fromIndex: 2, newTurns: [], payload: { rev: "rev-1", approval: { tool: "Bash" } } },
    { kind: "append", baseRev: "rev-1", fromIndex: 2, newTurns: turnsOf("c") },
  ]);
  dev.close();
});

test("a rev the bridge never handed out gets the full snapshot, whose rev the next subscribe can hold", () => {
  const dev = connect("dev-stale");
  subscribe("dev-stale", "s-stale", "rev-unknown");
  expect(pushTranscript("s-stale", tx("rev-1", turnsOf("a", "b")))).toMatchObject([{ kind: "snapshot", fromIndex: 0 }]); // what the push trace logs
  subscribe("dev-stale", "s-stale", "rev-1");
  pushTranscript("s-stale", tx("rev-2", turnsOf("a", "b", "c")));
  expect(dev.frames()).toMatchObject([
    { kind: "snapshot", payload: { turns: turnsOf("a", "b") } },
    { kind: "append", baseRev: "rev-1", fromIndex: 2, newTurns: turnsOf("c") },
  ]);
  dev.close();
});

test("a push the device never received makes the next append refetch, not keep a stale turn", () => {
  // On the device's r1 copy, r3's append from index 2 would keep t1 without its result.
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
  removeClient(c1); // the stream drops; the subscription survives the grace period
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

function deltaBody(body: TranscriptPayload | TranscriptAppend): TranscriptAppend {
  if (!("append" in body)) throw new Error("expected a delta body");
  return body;
}

test("a delta GET ships from the first turn that changed and rebuilds the full payload; its rev then serves the stream", () => {
  const held = tx("g1", turnsOf("p", "call 1", "call 2"));
  transcriptGetBody("s-get", held, null); // the GET that handed out g1
  const approval = { sessionId: "s-get", ts: 1, tool: "Bash", tool_use_id: "t1", input: {} };
  const now = tx("g2", turnsOf("p", "call 1 done", "call 2", "c"), { approval });
  const body = transcriptGetBody("s-get", now, "g1");
  expect(body).toEqual({
    rev: "g2",
    approval,
    dialog: null,
    macDraft: null,
    append: { baseRev: "g1", fromIndex: 1, newTurns: turnsOf("call 1 done", "call 2", "c") },
  });
  expect(withAppend(held, deltaBody(body))).toEqual(now);

  const dev = connect("dev-get");
  subscribe("dev-get", "s-get", "g2");
  pushTranscript("s-get", tx("g3", [...now.turns, ...turnsOf("d")]));
  expect(dev.frames()).toMatchObject([{ kind: "append", baseRev: "g2", fromIndex: 4, newTurns: turnsOf("d") }]);
  dev.close();
});

test("a GET gets the full payload when its rev is unknown, when it didn't ask for a delta, or for a tail slice", () => {
  transcriptGetBody("s-full", tx("g1", turnsOf("a")), null);
  const now = tx("g2", turnsOf("a", "b"));
  expect(transcriptGetBody("s-full", now, "never-handed-out")).toBe(now);
  expect(transcriptGetBody("s-full", now, null)).toBe(now);
  const tail: TranscriptPayload = { approval: null, dialog: null, macDraft: null, turns: turnsOf("b"), partial: true };
  expect(transcriptGetBody("s-full", tail, "g1")).toBe(tail);
});
