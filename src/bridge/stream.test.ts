import { test, expect } from "bun:test";
import {
  addClient,
  deltaTurns,
  heldUpTo,
  marksOf,
  pushSessions,
  pushTranscript,
  removeClient,
  subscribe,
  transcriptGetBody,
  turnKey,
} from "./stream";
import { applyTranscriptEvent, withAppend, withRows } from "../shared/sync.js";
import type { SessionsPayload, TranscriptAppend, TranscriptEvent, TranscriptPayload, SlimTurn } from "../types";
import { fixtureSessions } from "./fixtures";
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
  ...fields,
  rev,
  turns,
});

/** What a device holding `turns` says it holds. */
const holds = (rev: string, turns: SlimTurn[], bulk = "") => ({ rev, marks: marksOf(turns.map(turnKey)), bulk });

test("marks: what still fits is found within twice the turns that changed, and never past them", () => {
  const thread = Array.from({ length: 1000 }, (_, i) => `turn ${i}`);
  const marks = marksOf(keys(...thread));
  expect(marks.split("_").length).toBeLessThan(12);
  for (const changed of [999, 998, 990, 700, 1]) {
    const now = thread.map((t, i) => (i === changed ? "landed" : t));
    const from = heldUpTo(marks, keys(...now)) ?? 0;
    expect(from).toBeLessThanOrEqual(changed);
    expect(1000 - from).toBeLessThanOrEqual(2 * (1000 - changed));
  }
  expect(heldUpTo(marks, keys(...thread, "new"))).toBe(1000);
  expect(heldUpTo(marks, keys(...thread.slice(0, 600)))).toBeLessThanOrEqual(600); // a rewind
  expect(heldUpTo(marks, keys("another thread"))).toBeNull();
  for (const odd of ["", "x", "3", "-1.a", "1e9.zz"]) expect(heldUpTo(odd, keys("a", "b"))).toBeNull();
});

test("a device that holds the current rev gets no turns, only the other fields; the next push builds on it", () => {
  const dev = connect("dev-held");
  subscribe("dev-held", "s1", holds("rev-1", turnsOf("a", "b")));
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

test("a device whose copy the bridge never saw gets what follows it, and one that holds something else the whole thread", () => {
  const dev = connect("dev-stale");
  subscribe("dev-stale", "s-stale", holds("before-a-restart", turnsOf("a", "b")));
  pushTranscript("s-stale", tx("rev-2", turnsOf("a", "b", "c")));
  subscribe("dev-stale", "s-stale", holds("rev-x", turnsOf("x", "y")));
  expect(pushTranscript("s-stale", tx("rev-2", turnsOf("a", "b")))).toMatchObject([{ kind: "snapshot", fromIndex: 0 }]); // what the push trace logs
  expect(dev.frames()).toMatchObject([
    { kind: "append", baseRev: "before-a-restart", fromIndex: 2, newTurns: turnsOf("c") },
    { kind: "snapshot", payload: { turns: turnsOf("a", "b") } },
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

test("a GET that says what it holds gets what changed since, and rebuilds the full payload; its rev then serves the stream", () => {
  const held = transcriptGetBody(tx("g1", turnsOf("p", "q", "call 1", "call 2")), null);
  if (!("turns" in held)) throw new Error("expected the whole thread");
  const approval = { sessionId: "s-get", ts: 1, tool: "Bash", tool_use_id: "t1", input: {} };
  const now = tx("g2", turnsOf("p", "q", "call 1", "call 2 done", "c"), { approval });
  const body = deltaBody(transcriptGetBody(now, { rev: "g1", marks: held.marks!, bulk: "" }));
  expect(body).toMatchObject({ rev: "g2", approval, append: { baseRev: "g1", fromIndex: 3, newTurns: turnsOf("call 2 done", "c") } });
  const rebuilt = withAppend(held, body);
  expect(rebuilt).toEqual({ ...now, marks: holds("g2", now.turns).marks, bulk: {} });

  const dev = connect("dev-get");
  subscribe("dev-get", "s-get", { rev: "g2", marks: rebuilt!.marks!, bulk: "" });
  pushTranscript("s-get", tx("g3", [...now.turns, ...turnsOf("d")]));
  expect(dev.frames()).toMatchObject([{ kind: "append", baseRev: "g2", fromIndex: 5, newTurns: turnsOf("d") }]);
  dev.close();
});

test("a GET gets the full payload when nothing it holds fits, when it holds nothing, or for a tail slice", () => {
  const now = tx("g2", turnsOf("a", "b"));
  const whole = { ...now, marks: holds("g2", now.turns).marks, bulk: {} };
  expect(transcriptGetBody(now, holds("g1", turnsOf("x")))).toEqual(whole);
  expect(transcriptGetBody(now, null)).toEqual(whole);
  const tail: TranscriptPayload = { approval: null, dialog: null, turns: turnsOf("b"), partial: true };
  expect(transcriptGetBody(tail, holds("g1", turnsOf("b")))).toBe(tail);
});

test("the agents and the report images come once, then as a hash until they change; a page with another version asks again", () => {
  const agent = (status: "running" | "done") => [{ agentId: "a1", agentType: "agent", description: "Review", status }];
  const reports = { r1: [{ width: 1, height: 2, type: "image/png" }] };
  const dev = connect("dev-bulk");
  subscribe("dev-bulk", "s-bulk", null);
  const steps = [
    tx("r1", turnsOf("a"), { subagents: agent("running"), reports }),
    tx("r2", turnsOf("a", "b"), { subagents: agent("running"), reports }),
    tx("r3", turnsOf("a", "b", "c"), { subagents: agent("done"), reports }),
    tx("r4", turnsOf("a", "b", "c", "d"), { reports }), // no agents: cleared
  ];
  let held: TranscriptPayload | null = null;
  for (const now of steps) {
    pushTranscript("s-bulk", now);
    const got = applyTranscriptEvent(held, dev.frames().at(-1)!);
    if ("needsFetch" in got) throw new Error("expected the push to fit");
    held = got.data;
    expect(held).toMatchObject(now);
    expect(held.subagents).toEqual(now.subagents);
  }
  const [, second, third] = dev.frames().map((f) => Object.keys(f.payload));
  expect(second).not.toContain("subagents");
  expect(third).toContain("subagents");
  expect(third).not.toContain("reports");

  // A GET answers the same way, and what fits another version of a field doesn't fit this one.
  const body = deltaBody(transcriptGetBody(steps[2]!, holds("r2", turnsOf("a", "b"), "x_" + held!.bulk!.reports)));
  expect(Object.keys(body)).toContain("subagents");
  expect(Object.keys(body)).not.toContain("reports");
  expect(withAppend({ ...tx("r2", turnsOf("a", "b")), reports, bulk: { reports: held!.bulk!.reports } }, body)?.reports).toEqual(reports);
  expect(withAppend({ ...tx("r2", turnsOf("a", "b")), bulk: { reports: "other" } }, body)).toBeNull();
  dev.close();
});

/** A connected page: what it was sent, and the list it shows for it. */
function page(rows: boolean) {
  const frames: Record<string, unknown>[] = [];
  let list: SessionsPayload | null = null;
  const c = {
    enqueue: (b: Uint8Array) => {
      const f = parseJson(new TextDecoder().decode(b).replace(/^data: /, ""));
      if (!isRecord(f)) throw new Error("not a frame");
      frames.push(f);
      list = isList(f.payload) ? f.payload : isChange(f) ? withRows(list, f) : null;
    },
  };
  addClient(c, undefined, rows);
  return { c, frames, list: () => list, close: () => removeClient(c) };
}
// Trusts the shape below what it checks: these are pushSessions' own frames.
const isList = (v: unknown): v is SessionsPayload => isRecord(v) && Array.isArray(v.sessions);
const isChange = (v: Record<string, unknown>): v is Record<string, unknown> & Parameters<typeof withRows>[1] => Array.isArray(v.rows);

test("a page gets the list whole, then only the rows that changed, and always shows what the bridge has", () => {
  const [a, b, c] = fixtureSessions().sessions;
  if (!a || !b || !c) throw new Error("the fixtures have fewer than three sessions");
  const now = page(true);
  const older = page(false); // a build from before the rows
  const lists: SessionsPayload[] = [
    { sessions: [a, b], inboxStale: false },
    { sessions: [a, { ...b, name: "renamed" }], inboxStale: false },
    { sessions: [{ ...b, name: "renamed" }, a], inboxStale: false }, // moved
    { sessions: [{ ...b, name: "renamed" }, c, a], inboxStale: false }, // one more
    { sessions: [c], inboxStale: true }, // two gone
  ];
  for (const payload of lists) {
    pushSessions(payload, 1);
    pushSessions(structuredClone(payload), 2); // unchanged: nobody hears of it
    expect(now.list()).toEqual(payload);
    expect(older.list()).toEqual(payload);
  }
  expect(older.frames).toHaveLength(lists.length);
  expect(now.frames.map((f) => (isChange(f) ? f.rows.length : "whole"))).toEqual(["whole", 1, 0, 1, 0]);
  now.close();
  older.close();
});

test("a page that connects while nothing changes still gets the list, and one shown an old copy hears that it holds", () => {
  const payload = fixtureSessions();
  const first = page(true);
  pushSessions(payload, 1);
  const late = page(true); // the bridge's cache was just dropped, so nothing could be sent on connect
  pushSessions(payload, 2);
  expect(late.list()).toEqual(payload);
  expect(first.frames).toHaveLength(1);

  const back = page(true);
  pushSessions(payload, 3, { only: back.c, old: true });
  pushSessions(payload, 4);
  expect(back.frames).toMatchObject([{ computedAt: 3 }, { computedAt: 4, rows: [] }]);
  expect(back.list()).toEqual(payload);
  expect(first.frames).toHaveLength(1);
  for (const p of [first, late, back]) p.close();
});
