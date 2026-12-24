/**
 * Bridge routes — the Web Push surface (`/push/*`) and the `/sw.js` no-cache
 * guarantee, exercised over a real `startBridge` server on an ephemeral port.
 * Access control is the real request guard (loopback bind Host); core state lands
 * under the temp HOME.
 *
 * `home` helper first — freezes PATHS/EVENTS_DIR under a temp HOME before
 * server.ts (via core/config) freezes them at import time.
 */

import "../../test/helpers/home";
import { test, expect, beforeAll, afterAll, spyOn, setSystemTime } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { pruneReports, saveReport } from "../core/report-images";
import { PATHS } from "../core/config";
import { DICTATION_LOG_PATH, OPENAI_KEY_PATH } from "../core/dictation";
import { EVENTS_DIR } from "../core/hook-events";
import { CONSUMERS_DIR, fromB64url, saveSubscription } from "../core/web-push";
import { markPortkeySource, SOURCE_DIR } from "../core/input-source";
import { DECISIONS_DIR, PENDING_DIR } from "../core/approval";
import { startBridge, applyTail, compressJson, historyPayload, isAllowedHost } from "./server";
import { isRecord, parseJson } from "../core/parse";
import type { CaughtError, ClientError, TranscriptPayload } from "../types";

let server: ReturnType<typeof startBridge>;
let base = "";

beforeAll(async () => {
  mkdirSync(EVENTS_DIR, { recursive: true });
  process.env.CLAUDE0_BRIDGE_PORT = "0"; // ephemeral — never collides with a live bridge
  server = startBridge();
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  void server?.stop(true);
});

const get = (path: string) => fetch(`${base}${path}`);
const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) });

test("a saved send can find its exact session beyond the first page of History", async () => {
  const entries = Array.from({ length: 55 }, (_, i) => ({
    sessionId: `old-${i}`,
    projectPath: "",
    fullPath: "",
    baseRepoPath: "",
    repo: "example",
    branch: "",
    summary: "",
    firstPrompt: "",
    name: "",
    modified: new Date(1000 - i),
    messageCount: 0,
    searchText: "",
    isActive: true,
  }));
  const ids = async (query: string) => (await historyPayload(new URLSearchParams(query), entries)).rows.map((row) => row.id);
  expect(await ids("")).not.toContain("old-54");
  expect(await ids("id=old-54")).toEqual(["old-54"]);
  expect(await ids("id=old-5")).toEqual(["old-5"]);
  expect(await ids("id=old-")).toEqual([]);
});

test("two History requests at once share one read of the transcripts", async () => {
  await post("/sessions/history-once/archive", {}); // drops the cached History
  const glob = spyOn(Bun, "Glob");
  try {
    for (const res of await Promise.all([get("/history"), get("/history")])) expect(res.status).toBe(200);
    expect(glob.mock.calls.map(String).filter((pattern) => pattern === "*/*.jsonl")).toHaveLength(1);
  } finally {
    glob.mockRestore();
  }
});

test("the guard refuses a foreign Host and cross-origin browser requests; the shell stays public", async () => {
  const status = async (path: string, headers: Record<string, string>, method = "GET") =>
    (await fetch(`${base}${path}`, { method, headers })).status;
  expect(await status("/sessions", { host: "evil.example:8473" })).toBe(403);
  expect(await status("/sessions", { "x-forwarded-for": "100.64.0.9" })).toBe(403); // proxied, loopback Host forged
  expect(await status("/sessions", { "x-forwarded-host": "127.0.0.1:8473" })).toBe(403);
  expect(await status("/sessions", { "sec-fetch-site": "cross-site" })).toBe(403);
  expect(await status("/sessions", { "sec-fetch-site": "same-site" })).toBe(403);
  expect(await status("/shell", { origin: "http://127.0.0.1:8921" }, "POST")).toBe(403);
  // A guarded route that does no work: `/sessions` would run real session discovery
  // (tmux, process scans) cold in this fresh server, which can outlast the test timeout.
  expect(await status("/push/vapid-key", { "sec-fetch-site": "same-origin" })).toBe(200);
  expect(await status("/", { host: "evil.example:8473", "sec-fetch-site": "cross-site" })).toBe(200);
});

test("private report images survive source removal, never expose paths and expire together", async () => {
  const sid = crypto.randomUUID();
  const original = await Bun.file(`${import.meta.dir}/public/icon-512.png`).bytes();
  const source = `${PATHS.dir}/${sid}.png`;
  await Bun.write(source, original);
  const { id } = await saveReport(sid, base, [source, source]);
  rmSync(source);
  const path = "/reports/" + id;
  const dir = PATHS.dir + path;
  try {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(dir + "/1").mode & 0o777).toBe(0o600);
    for (const route of [path, path + "?images", path + "/1"]) {
      expect((await fetch(base + route, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    }
    const image = { width: 512, height: 512, type: "image/png" };
    const images = [image, image];
    expect(await (await get(path + "?images")).json()).toEqual({ images });
    // No matching transcript yet. Only the saved images are available.
    expect(await (await get(path)).json()).toEqual({ images, origin: base });
    const res = await get(path + "/2");
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.bytes()).toEqual(original);
    expect((await get(path + "/3")).status).toBe(404);
    expect((await get(path + "/report.json")).status).toBe(404);
    for (const bad of ["/reports/..%2F..%2Fconfig.json", path.slice(0, -1), path + "x/1"]) {
      expect((await get(bad)).status).toBe(404);
    }
    const old = new Date(Date.now() - 91 * 86400000);
    utimesSync(dir + "/report.json", old, old);
    utimesSync(dir, old, old);
    expect((await get(path)).status).toBe(404);
    expect((await get(path + "/1")).status).toBe(404);
    await pruneReports();
    expect(existsSync(dir)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an image batch requires a session and decodable raster files", async () => {
  const icon = `${import.meta.dir}/public/icon-512.png`;
  const sid = crypto.randomUUID();
  await expect(saveReport("", base, [icon])).rejects.toThrow("Claude Code");
  await expect(saveReport(sid, base, [])).rejects.toThrow("Usage");
  await expect(saveReport(sid, base, new Array<string>(13).fill(icon))).rejects.toThrow("Usage");
  const truncated = `${PATHS.dir}/${sid}.png`;
  await Bun.write(truncated, Bun.file(icon).slice(0, 64));
  try {
    await expect(saveReport(sid, base, [icon, truncated])).rejects.toThrow();
    await expect(saveReport(sid, base, [import.meta.path])).rejects.toThrow();
  } finally {
    rmSync(truncated);
  }
});

test("/checkout names the checkout this bridge loaded and its HEAD", async () => {
  const body = await (await get("/checkout")).json();
  const repo = `${import.meta.dir}/../..`;
  expect(body).toMatchObject({
    dir: Bun.spawnSync(["git", "-C", repo, "rev-parse", "--show-toplevel"]).stdout.toString().trim(),
    head: Bun.spawnSync(["git", "-C", repo, "rev-parse", "--short", "HEAD"]).stdout.toString().trim(),
  });
});

test("the app shell refuses to be framed — a framed app passes the guard as same-origin", async () => {
  for (const path of ["/", "/app.js"]) {
    const res = await fetch(`${base}${path}`);
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  }
});

test("/push/vapid-key returns a 65-byte P-256 key", async () => {
  const res = await get("/push/vapid-key");
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(isRecord(body) && typeof body.key === "string" ? fromB64url(body.key).length : null).toBe(65);
});

test("/push/subscribe validates deviceId, https endpoint, and keys", async () => {
  const sub = {
    endpoint: "https://web.push.apple.com/route-test",
    keys: { p256dh: "BPKEY", auth: "AUTH" },
  };
  expect((await post("/push/subscribe", { deviceId: "../traversal", subscription: sub })).status).toBe(400);
  expect(
    (
      await post("/push/subscribe", {
        deviceId: "route-test-device",
        subscription: { ...sub, endpoint: "http://insecure" },
      })
    ).status,
  ).toBe(400);
  expect((await post("/push/subscribe", { deviceId: "route-test-device" })).status).toBe(400);
  const ok = await post("/push/subscribe", { deviceId: "route-test-device", subscription: sub });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true });
});

test("/push/subscribed reflects server truth per device", async () => {
  const subscription = { endpoint: "https://web.push.apple.com/subscribed-test", keys: { p256dh: "BPKEY", auth: "AUTH" } };
  expect((await post("/push/subscribe", { deviceId: "route-test-device", subscription })).status).toBe(200);
  expect(await (await get("/push/subscribed?device=route-test-device")).json()).toMatchObject({ subscribed: true });
  expect(await (await get("/push/subscribed?device=never-subscribed-dev")).json()).toMatchObject({ subscribed: false });
});

test("/push/goodbye unlinks the device's consumer marker (text/plain body)", async () => {
  mkdirSync(CONSUMERS_DIR, { recursive: true });
  const marker = `${CONSUMERS_DIR}/goodbye-dev-1`;
  writeFileSync(marker, "");
  const res = await fetch(`${base}/push/goodbye`, {
    method: "POST",
    body: "goodbye-dev-1",
  });
  expect(res.status).toBe(200);
  expect(existsSync(marker)).toBe(false);
});

test("/sw.js is served no-cache (a stale service worker would render old payloads)", async () => {
  const res = await fetch(`${base}/sw.js`); // static — public by design
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect(res.headers.get("content-type")).toContain("javascript");
});

// The worker installs a shell only when every file carries the build its own script was
// stamped with (sw.js install), and the page compares its stamped build to the worker's.
test("every shell file carries one build id, stamped into sw.js and the page", async () => {
  const builds = new Set<string | null>();
  for (const path of ["/", "/app.js", "/update.js", "/sync.js", "/vendor/preact.mjs", "/icon-512.png"]) {
    const res = await get(path);
    expect(res.status).toBe(200);
    builds.add(res.headers.get("x-claude0-build"));
  }
  expect(builds.size).toBe(1);
  const build = [...builds][0]!;
  expect(build).toMatch(/^[0-9a-f]{16}$/);
  expect(await (await get("/sw.js")).text()).toContain(`const BUILD = "${build}";`);
  expect(await (await get("/")).text()).toContain(`<meta name="claude0-build" content="${build}" />`);
});

// --- versioned state push (stream.ts protocol over a live server) -------------

// Read SSE frames from /stream until `pred` matches one parsed `data:` event (or
// the deadline passes). Returns the matched event, or null.
async function readStreamUntil(
  path: string,
  pred: (ev: Record<string, unknown>) => boolean,
  ms = 5000,
): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${base}${path}`, {});
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const line of buf.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const ev = parseJson(line.slice(6));
        if (isRecord(ev) && pred(ev)) return ev;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return null;
}

// This fresh server has no sessions cache yet, so the snapshot waits on a cold recompute:
// real discovery over the host's live sessions (pane captures, transcript scans), which
// took 5.5–7s on a loaded VM — past bun's 5s default.
const COLD_SESSIONS_MS = 30_000;
test(
  "/stream pushes a seq-stamped sessions snapshot on connect",
  async () => {
    const ev = await readStreamUntil("/stream?device=stream-test-dev", (e) => e.type === "sessions", COLD_SESSIONS_MS);
    expect(ev).not.toBeNull();
    expect(typeof ev!.seq).toBe("number");
    expect(typeof ev!.computedAt).toBe("number");
    const payload = ev!.payload;
    expect(isRecord(payload) && Array.isArray(payload.sessions)).toBe(true);
  },
  COLD_SESSIONS_MS,
);

test("/stream/open subscribes the device and pushes a transcript snapshot", async () => {
  const sub = await fetch(`${base}/stream/open`, {
    method: "POST",
    headers: { "x-claude0-device": "stream-test-dev" },
    body: JSON.stringify({ sessionId: "no-such-session" }),
  });
  expect(await sub.json()).toEqual({ ok: true });
  // A reconnect after subscribing must deliver the transcript snapshot on connect.
  const ev = await readStreamUntil("/stream?device=stream-test-dev", (e) => e.type === "transcript" && e.sessionId === "no-such-session");
  expect(ev).not.toBeNull();
  expect(ev!.kind).toBe("snapshot");
  const payload = ev!.payload;
  expect(isRecord(payload) && Array.isArray(payload.turns)).toBe(true);
});

test("/stream/open hands the push over only on an explicit open, never a reconnect", async () => {
  saveSubscription("handover-ipad", { endpoint: "https://push.example/x", keys: { p256dh: "k", auth: "a" } });
  markPortkeySource("handover-sess", { deviceId: "handover-iphone" });
  const target = () => {
    const marker = parseJson(readFileSync(`${SOURCE_DIR}/handover-sess.json`, "utf8"));
    return isRecord(marker) ? marker.deviceId : undefined;
  };
  const open = (body: object) =>
    fetch(`${base}/stream/open`, {
      method: "POST",
      headers: { "x-claude0-device": "handover-ipad" },
      body: JSON.stringify({ sessionId: "handover-sess", ...body }),
    });
  await open({}); // a reconnect or rebase re-declaring the subscription
  expect(target()).toBe("handover-iphone");
  await open({ handover: true });
  expect(target()).toBe("handover-ipad");
});

test("/stream/open validates its body and requires a device", async () => {
  const noDevice = await post("/stream/open", { sessionId: "x" });
  expect(noDevice.status).toBe(400);
  const badBody = await fetch(`${base}/stream/open`, {
    method: "POST",
    headers: { "x-claude0-device": "stream-test-dev" },
    body: JSON.stringify({ sessionId: 42 }),
  });
  expect(badBody.status).toBe(400);
});

// --- compressJson: the JSON response compression wrapper on every route ---

const jsonRes = (data: unknown) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const encodingReq = (encoding?: string) => new Request("http://x/", encoding ? { headers: { "accept-encoding": encoding } } : {});

test("large JSON uses Brotli when offered, preserving status and the exact bytes", async () => {
  const body = JSON.stringify({ text: "⚡".repeat(180_000) });
  const res = new Response(body, { status: 201, headers: { "content-type": "application/json", vary: "origin" } });
  const out = await compressJson(encodingReq("gzip, deflate, br"), res);
  expect(out.status).toBe(201);
  expect(out.headers.get("content-encoding")).toBe("br");
  expect(out.headers.get("vary")).toBe("origin, accept-encoding");
  expect(brotliDecompressSync(await out.bytes()).toString()).toBe(body);
});

test("large JSON respects encoding preferences and exclusions", async () => {
  const large = () => jsonRes({ text: "x".repeat(512 * 1024) });
  for (const [offer, expected] of [
    ["gzip", "gzip"],
    ["br", "br"],
    ["br;q=0, gzip", "gzip"],
    ["br;q=0.5, gzip;q=1", "gzip"],
    ["gzip;q=0, BR", "br"],
    ["br;q=0, *", "gzip"],
    ["br;q=0, gzip;q=0", null],
  ] as const) {
    const out = await compressJson(encodingReq(offer), large());
    expect(out.headers.get("content-encoding")).toBe(expected);
  }
});

test("smaller JSON still uses gzip and roundtrips", async () => {
  const data = { blob: "x".repeat(4096) };
  const out = await compressJson(encodingReq("gzip, deflate, br"), jsonRes(data));
  expect(out.headers.get("content-encoding")).toBe("gzip");
  expect(out.headers.get("vary")).toBe("accept-encoding");
  const body = Bun.gunzipSync(new Uint8Array(await out.arrayBuffer()));
  expect(JSON.parse(new TextDecoder().decode(body))).toEqual(data);
});

test("compressJson passes through small bodies, non-JSON, and clients without a supported encoding", async () => {
  const small = await compressJson(encodingReq("gzip"), jsonRes({ ok: true }));
  expect(small.headers.get("content-encoding")).toBeNull();
  expect(await small.json()).toEqual({ ok: true });

  const required = await compressJson(encodingReq("br, identity;q=0"), jsonRes({ ok: true }));
  expect(required.headers.get("content-encoding")).toBe("br");

  const sse = new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } });
  expect(await compressJson(encodingReq("gzip, br"), sse)).toBe(sse); // untouched, not rebuilt

  const noGzip = jsonRes({ blob: "x".repeat(4096) });
  expect(await compressJson(encodingReq(), noGzip)).toBe(noGzip);
});

test(
  "a gzip client can read /sessions over HTTP",
  async () => {
    const r = await fetch(`${base}/sessions`, { headers: { "accept-encoding": "gzip" } });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(isRecord(body) && Array.isArray(body.sessions)).toBe(true);
  },
  COLD_SESSIONS_MS,
);

// --- applyTail: the `?tail=` slice for tail-first initial paint ---

// Each turn's `at` is its index, so a slice shows which end it kept.
const tailPayload = (count: number): TranscriptPayload => ({
  turns: Array.from({ length: count }, (_, i) => ({ role: "user", content: [], at: String(i) })),
  rev: "rev-abc",
  usage: { tokens: 1 },
  approval: null,
  dialog: null,
  macDraft: null,
});

test("applyTail slices to the last n turns, sets partial, drops rev", () => {
  const out = applyTail(tailPayload(100), "40");
  expect(out.turns.length).toBe(40);
  expect(out.turns[0]!.at).toBe("60"); // suffix, not prefix
  expect(out.partial).toBe(true);
  expect("rev" in out).toBe(false);
  expect(out.usage).toEqual({ tokens: 1 }); // non-turn fields ride along
});

test("applyTail passes a payload at or under n through untouched", () => {
  const p = tailPayload(40);
  const out = applyTail(p, "40");
  expect(out).toBe(p); // same object — full, rev kept, no partial
  expect(out.partial).toBeUndefined();
  expect(out.rev).toBe("rev-abc");
});

test("applyTail ignores absent, zero, negative, huge, and garbage tail values", () => {
  const p = tailPayload(100);
  for (const bad of [null, "0", "-5", "501", "abc", "4.5", ""]) {
    expect(applyTail(p, bad)).toBe(p);
  }
});

test("GET /transcript?tail on an unknown session returns the (short) payload un-marked", async () => {
  const r = await fetch(`${base}/sessions/never-existed/transcript?tail=40`, {});
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(isRecord(body) && Array.isArray(body.turns)).toBe(true);
  expect(body).not.toHaveProperty("partial");
});

test("/stream/open rejects a sessionId with glob/path metacharacters", async () => {
  for (const bad of ["*", "../../etc/passwd", "a/b", "a?b", "a[b]", "**", "x".repeat(101)]) {
    const res = await fetch(`${base}/stream/open`, {
      method: "POST",
      headers: { "x-claude0-device": "stream-test-dev" },
      body: JSON.stringify({ sessionId: bad }),
    });
    expect(res.status).toBe(400);
  }
});

test("GET /transcript rejects a session id with glob metacharacters", async () => {
  for (const bad of ["*", "..%2F..%2Fetc", "a%2Fb", "**"]) {
    const res = await get(`/sessions/${bad}/transcript`);
    expect(res.status).toBe(400);
  }
});

test("/shell runs a command on the host and keeps it in the scrollback", async () => {
  expect((await post("/shell", { command: "" })).status).toBe(400);
  const res = await post("/shell", { command: "printf hello; printf oops >&2; exit 2" });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ run: { exit: 2, stdout: "hello", stderr: "oops" } });
  const shell = await (await get("/shell")).json();
  const runs = isRecord(shell) && Array.isArray(shell.runs) ? shell.runs : [];
  expect(runs.at(-1)).toMatchObject({ command: "printf hello; printf oops >&2; exit 2" });
});

test("/shell refuses a second command while one is running", async () => {
  const first = post("/shell", { command: "sleep 0.5" });
  await Bun.sleep(100);
  expect((await post("/shell", { command: "true" })).status).toBe(409);
  expect((await first).status).toBe(200);
});

test("a handoff decision is pinned to the offered session and cannot be replayed", async () => {
  const { InboxStore } = await import("../core/inbox-store");
  const store = new InboxStore();
  const parent = crypto.randomUUID();
  const route = `/sessions/${parent}/handoff`;
  const decision = { offerId: "9876abcd", decision: "decline" };
  try {
    store.offerHandoff(parent, {
      id: decision.offerId,
      task: "Check the copy",
      file: "/tmp/handoff-qa.md",
      digest: "fixture",
      repo: "/tmp",
      directoryId: "fixture",
      handback: false,
      createdAt: Date.now(),
    });
    expect((await post(route, { decision: "approve" })).status).toBe(400);
    expect((await post(route, { ...decision, decision: "unknown" })).status).toBe(400);
    expect((await post("/sessions/another/handoff", decision)).status).toBe(409);
    const concurrent = await Promise.all([post(route, decision), post(route, decision)]);
    expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await post(route, { ...decision, decision: "approve" })).status).toBe(409);
    expect(store.pendingHandoffs().has(parent)).toBeFalse();
  } finally {
    store.close();
  }
});

test("/sessions/:id/snooze takes a preset, or an until (ms or ISO) with a wake prompt", async () => {
  const { InboxStore } = await import("../core/inbox-store");
  const store = new InboxStore(); // same temp-HOME db the bridge writes
  const soon = Date.now() + 3_600_000;
  const r1 = await post("/sessions/snz-prompt/snooze", { until: new Date(soon).toISOString(), prompt: " check the run " });
  expect(r1.status).toBe(200);
  const d = store.dispositions().get("snz-prompt")!;
  expect(d.note).toBe("check the run");
  expect(Math.abs(d.until! - soon)).toBeLessThan(1000);
  expect((await post("/sessions/snz-ms/snooze", { until: soon })).status).toBe(200);
  expect((await post("/sessions/snz-preset/snooze", { preset: "4h" })).status).toBe(200);
  expect(store.dispositions().get("snz-preset")!.note).toBeNull();
  for (const bad of [{ until: Date.now() - 1 }, { until: "not a time" }, { until: soon, prompt: "  " }, { preset: "2h" }, {}]) {
    expect((await post("/sessions/snz-bad/snooze", bad)).status).toBe(400);
  }
});

test("routing: a session verb answers only its own method, an unknown one or another method is not-found, and the id is decoded once", async () => {
  const notFound = async (res: Response) => {
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, reason: "not-found" });
  };
  await notFound(await fetch(`${base}/sessions`, { method: "DELETE" }));
  await notFound(await get("/sessions/rt-id/snooze"));
  await notFound(await post("/sessions/rt-id/frobnicate", {}));
  await notFound(await get("/sessions/rt-id/constructor"));
  const { InboxStore } = await import("../core/inbox-store");
  const store = new InboxStore();
  const before = store.dispositions().size;
  try {
    expect((await post("/sessions/rt%2Denc/snooze", { preset: "4h" })).status).toBe(200);
    expect(store.dispositions().get("rt-enc")?.kind).toBe("snoozed");
    // Refused before any route runs, whichever it names: a malformed escape, and an id no
    // session has (%252D decodes once to %2D; a second decode would make it "-").
    for (const res of [
      await get("/sessions/%/diff"),
      await post("/sessions/%E0%A4%A/snooze", { preset: "4h" }),
      await post("/sessions/rt%252Denc/snooze", { preset: "4h" }),
      await get("/sessions/*/skills"),
      await get("/sessions/%/subagents/a1"),
      await get("/sessions/*/subagents/a1"),
      await get("/sessions/%/image/u/0"),
      await get("/reports/%"),
      await post("/dictation/clean", {}),
    ]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, reason: "bad-args" });
    }
    expect(store.dispositions().size).toBe(before + 1);
  } finally {
    store.close();
  }
});

test("a body that isn't a JSON object is refused, never read as an empty one", async () => {
  const { InboxStore } = await import("../core/inbox-store");
  const store = new InboxStore();
  try {
    for (const body of ["", "not json", "null", "[]", '"text"']) {
      for (const path of ["/sessions/bad-body/block", "/sessions/bad-body/handoff", "/sessions/new", "/client/errors"]) {
        const res = await fetch(`${base}${path}`, { method: "POST", body });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ ok: false, reason: "bad-request" });
      }
    }
    expect(store.dispositions().get("bad-body")).toBeUndefined(); // an empty body once blocked it with no note
  } finally {
    store.close();
  }
});

test("/composer serves the pinned skills (default /compact); a message needs text or an attachment", async () => {
  expect(await (await get("/composer")).json()).toEqual({ skills: ["/compact"] });
  const fd = new FormData();
  fd.append("text", "  ");
  const res = await fetch(`${base}/sessions/abc/message`, { method: "POST", body: fd });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ ok: false, reason: "empty" });
});

test("dictation is off without an OpenAI key, and validates input before any network call once on", async () => {
  rmSync(OPENAI_KEY_PATH, { force: true }); // the temp home is fixed, so an earlier run left its key
  expect(await (await get("/dictation")).json()).toEqual({ available: false });
  const dictate = (id: string) => {
    const fd = new FormData();
    fd.append("audio", new Blob([new Uint8Array(10)]), "a");
    return fetch(`${base}/sessions/${id}/dictate`, { method: "POST", body: fd });
  };
  expect((await dictate("abc")).status).toBe(409);

  mkdirSync(PATHS.dir, { recursive: true });
  writeFileSync(OPENAI_KEY_PATH, "sk-test\n");
  expect(await (await get("/dictation")).json()).toEqual({ available: true });
  expect((await dictate("bad%20id")).status).toBe(400);
  expect(await (await dictate("abc")).json()).toEqual({ ok: false, reason: "no-audio" }); // 10 bytes: not a recording
  expect((await post("/dictation/clean", { id: "unknown" })).status).toBe(404);
});

test("/dictation/outcome logs what was dictated against what was sent", async () => {
  expect((await post("/dictation/outcome", { sessionId: "s1", sent: "x", dictations: [] })).status).toBe(400);
  const res = await post("/dictation/outcome", {
    sessionId: "s1",
    sent: "run pr-triage",
    dictations: [{ id: "t1", raw: "run PR triage", final: "run pr-triage" }],
  });
  expect(res.status).toBe(200);
  const line = JSON.parse(readFileSync(DICTATION_LOG_PATH, "utf8").trim().split("\n").at(-1)!);
  expect(line).toMatchObject({
    kind: "sent",
    sessionId: "s1",
    sent: "run pr-triage",
    dictations: [{ id: "t1", raw: "run PR triage", final: "run pr-triage" }],
  });
});

test("the bridge binds loopback only — a tailnet bind would take identity headers at face value", () => {
  for (const ok of ["127.0.0.1", "127.0.0.2", "localhost", "::1"]) expect(isAllowedHost(ok)).toBe(true);
  for (const no of ["100.77.206.39", "100.64.0.1", "0.0.0.0", "192.168.1.5", "::"]) expect(isAllowedHost(no)).toBe(false);
});

test("/decision refuses a card for a different tool than the one waiting now, and /decision, /answer, /clarify one naming no tool", async () => {
  const id = "0b9f2c1e-7d4a-4e1b-9c3d-5a6f7e8d9c0b";
  mkdirSync(PENDING_DIR, { recursive: true });
  // A live hold (this process's pid) for the tool waiting now.
  writeFileSync(
    `${PENDING_DIR}/${id}.json`,
    JSON.stringify({
      sessionId: id,
      tool: "Bash",
      tool_use_id: "tu_now",
      input: { command: "rm -rf build" },
      ts: Date.now(),
      pid: process.pid,
    }),
  );
  // A card that doesn't name its tool is refused outright — it could approve whatever is up.
  for (const verb of ["decision", "answer", "clarify"]) {
    const unpinned = await post(`/sessions/${id}/${verb}`, { decision: "allow", selections: [0] });
    expect(unpinned.status).toBe(400);
    expect(await unpinned.json()).toEqual({ ok: false, reason: "bad-args" });
  }
  expect(existsSync(`${DECISIONS_DIR}/${id}.json`)).toBe(false);
  const stale = await post(`/sessions/${id}/decision`, { decision: "allow", toolUseId: "tu_earlier" });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ reason: "stale-approval" });
  expect(existsSync(`${DECISIONS_DIR}/${id}.json`)).toBe(false);
  const current = await post(`/sessions/${id}/decision`, { decision: "allow", toolUseId: "tu_now" });
  expect(current.status).toBe(200);
  expect(JSON.parse(readFileSync(`${DECISIONS_DIR}/${id}.json`, "utf8"))).toMatchObject({ decision: "allow" });
  rmSync(`${PENDING_DIR}/${id}.json`, { force: true });
  rmSync(`${DECISIONS_DIR}/${id}.json`, { force: true });
});

test("/client/caught writes a phone's caught errors to debug.log only while it exists, and every answer says which", async () => {
  const LOG = `${PATHS.dir}/debug.log`;
  const caught: CaughtError = {
    at: "2026-12-21T10:00:00.000Z",
    site: "data.js:379 load ← stream.js:140",
    message: "TypeError: Load failed",
    repeats: 3,
  };
  // Past debug.ts's cached check of debug.log each step, as core/debug.test.ts does.
  let clock = Date.now() + 3_600_000;
  const tick = () => setSystemTime(new Date((clock += 10_000)));
  const phoneLines = () =>
    readFileSync(LOG, "utf8")
      .split("\n")
      .filter((l) => l.includes(" caught phone "));
  try {
    tick();
    const off = await post("/client/caught", { errors: [caught] });
    expect(off.status).toBe(200);
    expect(off.headers.get("x-claude0-trace")).toBe("0");
    expect(existsSync(LOG)).toBe(false);

    mkdirSync(PATHS.dir, { recursive: true });
    writeFileSync(LOG, "");
    tick();
    const forged = { at: "x\n10:00:00.000 [monitor 1] forged", site: "a.js:1\r\n10:00:00.000 [monitor 1] forged", message: "m" };
    const on = await post("/client/caught", { errors: [caught, { site: 7 }, forged] });
    expect(on.status).toBe(200);
    expect(on.headers.get("x-claude0-trace")).toBe("1");
    expect(readFileSync(LOG, "utf8")).not.toContain("forged"); // a newline in a field can't start a line
    expect(phoneLines()).toHaveLength(2); // the malformed entry writes nothing
    expect(phoneLines()[0]).toEndWith(
      "caught phone ? data.js:379 load ← stream.js:140 at 2026-12-21T10:00:00.000Z: TypeError: Load failed (+3 like it since the last line)",
    );
    expect((await post("/client/caught", { errors: "nope" })).status).toBe(400);
  } finally {
    rmSync(LOG, { force: true });
    tick();
    await post("/client/caught", { errors: [] }); // rechecks: tracing off again for the later tests
    setSystemTime();
  }
});

/** The `client-error:` lines a request to /client/errors logs, parsed. */
async function clientErrorLines(body: unknown): Promise<{ status: number; lines: unknown[] }> {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const r = await post("/client/errors", body);
    const lines: unknown[] = spy.mock.calls
      .map((args) => String(args[0]))
      .filter((l) => l.startsWith("client-error: "))
      .map((l): unknown => JSON.parse(l.slice("client-error: ".length)));
    return { status: r.status, lines };
  } finally {
    spy.mockRestore();
  }
}

const reported: ClientError = {
  kind: "rejection",
  at: "2026-12-21T10:00:00.000Z",
  message: "TypeError: Load failed",
  stack: "refresh@/data.js:10:3",
  screen: "home",
  build: "abc123",
};

test("/client/errors logs one client-error line per reported error", async () => {
  const { status, lines } = await clientErrorLines({ errors: [reported, { ...reported, kind: "error", source: "/detail.js:4:2" }] });
  expect(status).toBe(200);
  expect(lines).toEqual([
    { kind: "rejection", at: reported.at, screen: "home", build: "abc123", message: reported.message, stack: reported.stack },
    {
      kind: "error",
      at: reported.at,
      screen: "home",
      build: "abc123",
      message: reported.message,
      source: "/detail.js:4:2",
      stack: reported.stack,
    },
  ]);
});

test("/client/errors refuses a body without an errors list, and skips entries that aren't errors", async () => {
  for (const body of [{}, [reported], { errors: "x" }]) {
    const { status, lines } = await clientErrorLines(body);
    expect(status).toBe(400);
    expect(lines).toEqual([]);
  }
  const { status, lines } = await clientErrorLines({ errors: [7, { kind: "warn", message: "x" }, { kind: "error" }, reported] });
  expect(status).toBe(200);
  expect(lines.length).toBe(1);
});

test("/client/errors caps each field and the number of entries a post logs", async () => {
  const huge = { ...reported, message: "m".repeat(5_000), stack: "s".repeat(50_000), screen: "x".repeat(500) };
  const { lines } = await clientErrorLines({ errors: Array.from({ length: 30 }, () => huge) });
  expect(lines.length).toBe(20);
  expect(lines[0]).toMatchObject({ message: "m".repeat(500), stack: "s".repeat(2_000), screen: "x".repeat(40) });
});
