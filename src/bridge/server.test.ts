// The `home` helper comes first: it sets a temp HOME before server.ts (through core/config) freezes
// its paths at import.

import "../../test/helpers/home";
import { test, expect, beforeAll, afterAll, spyOn, setSystemTime } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { pruneReports, publishImages, saveReport } from "../core/report-images";
import { PATHS } from "../core/config";
import { DICTATION_LOG_PATH, OPENAI_KEY_PATH } from "../core/dictation";
import { EVENTS_DIR } from "../core/hook-events";
import { CONSUMERS_DIR, fromB64url, saveSubscription } from "../core/web-push";
import { lastDevice, phoneElsewhere } from "../core/last-device";
import { DECISIONS_DIR, PENDING_DIR } from "../core/approval";
import { buildSearch } from "../core/search-rank";
import { startBridge, applyTail, tailAsked, compressJson, historyPayload, isAllowedHost } from "./server";
import { lastPageOpens } from "../core/page-builds";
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

test("History pages through every match, and an id finds any session, one a program started included", async () => {
  const search = buildSearch(
    Array.from({ length: 56 }, (_, i) => ({
      sessionId: `old-${i}`,
      projectPath: "",
      baseRepoPath: "",
      repo: "example",
      branch: "",
      firstPrompt: "tune the xylophone",
      name: "",
      modified: new Date(1000 - i),
      isActive: true,
      automated: i === 55,
    })),
  );
  const page = async (query: string) => {
    const { rows, total, next } = await historyPayload(new URLSearchParams(query), search);
    return { first: rows[0]?.id, rows: rows.length, total, next };
  };
  for (const q of ["", "q=xylophone&"]) {
    expect(await page(q)).toEqual({ first: "old-0", rows: 50, total: 55, next: 50 });
    expect(await page(`${q}offset=50`)).toEqual({ first: "old-50", rows: 5, total: 55, next: null });
  }
  expect((await page("id=old-54")).first).toBe("old-54");
  expect((await page("id=old-55")).first).toBe("old-55");
  expect((await page("id=old-")).rows).toBe(0);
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
  expect(await status("/push/subscribe", { origin: "http://127.0.0.1:8921" }, "POST")).toBe(403);
  // Not `/sessions`: that runs real session discovery (tmux, process scans), which can outlast the
  // test timeout.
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
    // No matching transcript, so only the saved images.
    expect(await (await get(path)).json()).toEqual({ images, origin: base });
    const res = await get(path + "/2");
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private, max-age=7776000, immutable");
    expect((await get(path)).headers.get("cache-control")).toContain("no-store"); // the reply in it can change
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.bytes()).toEqual(original);
    expect((await get(path + "/3")).status).toBe(404);

    // As the thread draws it: no wider than it asks for, and never larger than the original.
    const wide = `${PATHS.dir}/${sid}-wide.png`;
    await Bun.write(wide, await new Bun.Image(original).resize(2800, 1400).png().bytes());
    const drawn = "/reports/" + (await saveReport(sid, base, [wide])).id + "/1";
    const small = await get(drawn + "?small");
    expect(small.headers.get("content-type")).toBe("image/webp");
    const bytes = await small.bytes();
    expect(await new Bun.Image(bytes).metadata()).toMatchObject({ width: 1400, height: 700 });
    expect(bytes.length).toBeLessThan((await (await get(drawn)).bytes()).length);
    rmSync(wide);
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
  await expect(publishImages(["--help"])).rejects.toThrow("Usage");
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

test("a stream names its page's build in the log, which claude0 version reads", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const res = await get("/stream?device=page-open-dev&build=b1&name=iPhone+app");
    await res.body!.cancel();
    const line = log.mock.calls.map(([text]) => String(text)).find((text) => text.includes("page-open-dev"));
    expect(lastPageOpens(`100.5 vm claude0[1]: ${line}`)).toEqual([
      { device: "page-open-dev", build: "b1", name: "iPhone app", at: 100_500 },
    ]);
  } finally {
    log.mockRestore();
  }
});

test("the app shell refuses to be framed — a framed app passes the guard as same-origin", async () => {
  for (const path of ["/", "/app.js"]) {
    const res = await fetch(`${base}${path}`);
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  }
});

test("a device subscribes to pushes with the bridge's key; a bad subscription is refused and not kept", async () => {
  const key = await (await get("/push/vapid-key")).json();
  expect(isRecord(key) && typeof key.key === "string" ? fromB64url(key.key).length : null).toBe(65); // a P-256 point
  const deviceId = "route-test-device";
  const subscribed = async () => (await get(`/push/subscribed?device=${deviceId}`)).json();
  const subscription = { endpoint: "https://web.push.apple.com/route-test", keys: { p256dh: "BPKEY", auth: "AUTH" } };
  for (const bad of [
    { deviceId: "../traversal", subscription },
    { deviceId, subscription: { ...subscription, endpoint: "http://insecure" } },
    { deviceId },
  ])
    expect((await post("/push/subscribe", bad)).status).toBe(400);
  expect(await subscribed()).toMatchObject({ subscribed: false });
  const ok = await post("/push/subscribe", { deviceId, subscription });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true });
  expect(await subscribed()).toMatchObject({ subscribed: true });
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

// The worker installs a shell only when every file carries its own build (sw.js install).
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
  const sw = await get("/sw.js");
  expect(sw.headers.get("cache-control")).toBe("no-cache"); // a stale service worker would render old payloads
  expect(sw.headers.get("content-type")).toContain("javascript");
  expect(await sw.text()).toContain(`const BUILD = "${build}";`);
  expect(await (await get("/")).text()).toContain(`<meta name="claude0-build" content="${build}" />`);
});

// WebKit runs a module it still holds in memory after the reload into a new build, unless its address changed.
test("the page asks for every module at an address of its build, and each one is served there", async () => {
  const page = await (await get("/")).text();
  const build = /name="claude0-build" content="(\w+)"/.exec(page)![1]!;
  const map = parseJson(/<script type="importmap">([^]*?)<\/script>/.exec(page)![1]!);
  const imports = isRecord(map) && isRecord(map.imports) ? map.imports : {};
  const preloads = [...page.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]!);
  expect(preloads.length).toBeGreaterThan(50);
  for (const address of [...preloads, ...Object.values(imports).map(String)])
    expect(address).toEndWith(`.${/\.(m?js)/.exec(address)?.[1]}?b=${build}`);
  // One module imports another by its bare path: the map has to know each.
  for (const address of preloads) expect(imports[address.split("?")[0]!]).toBe(address);
  expect(page).toContain(`import("/app.js?b=${build}")`);
  expect((await get(`/app.js?b=${build}`)).status).toBe(200);
});

// A fresh server's first snapshot waits on real discovery over the host's live sessions: 5.5–7s on
// a loaded VM, past bun's 5s default.
const COLD_SESSIONS_MS = 30_000;
test(
  "a device that opens a session and connects gets the sessions and that session's transcript",
  async () => {
    const device = { "x-claude0-device": "stream-test-dev" };
    const sub = await fetch(`${base}/stream/open`, {
      method: "POST",
      headers: device,
      body: JSON.stringify({ sessionId: "no-such-session" }),
    });
    expect(await sub.json()).toEqual({ ok: true });
    // The open's push is composed after it answers, so a stream connected right away gets it.
    const res = await get("/stream?device=stream-test-dev");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = new Map<unknown, Record<string, unknown>>();
    let buf = "";
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) {
      buf += decoder.decode(chunk, { stream: true });
      const frames = buf.split("\n\n");
      buf = frames.pop()!;
      for (const frame of frames) {
        const ev = frame.startsWith("data: ") ? parseJson(frame.slice(6)) : null;
        if (isRecord(ev)) events.set(ev.type, ev);
      }
      if (events.has("sessions") && events.has("transcript")) break;
    }
    const { seq, computedAt, payload } = events.get("sessions")!;
    expect([typeof seq, typeof computedAt]).toEqual(["number", "number"]);
    expect(isRecord(payload) && Array.isArray(payload.sessions)).toBe(true);
    expect(events.get("transcript")).toMatchObject({ sessionId: "no-such-session", kind: "snapshot", payload: { turns: [] } });
  },
  COLD_SESSIONS_MS,
);

test("a device in use takes the alerts and counts as watched, and one left open does neither", async () => {
  for (const id of ["device-mac", "device-iphone"])
    saveSubscription(id, { endpoint: `https://push.example/${id}`, keys: { p256dh: "k", auth: "a" } });
  const use = (device: string, ago: unknown, phone = false) =>
    fetch(`${base}/device/use`, { method: "POST", headers: { "x-claude0-device": device }, body: JSON.stringify({ ago, phone }) });
  const watched = (device: string) => existsSync(`${CONSUMERS_DIR}/${device}`);
  await use("device-mac", 60_000);
  expect([lastDevice(), watched("device-mac")]).toEqual(["device-mac", true]);
  await use("device-iphone", 10 * 60_000); // open, untouched for ten minutes, as its page says on connecting
  expect([lastDevice(), watched("device-iphone")]).toEqual(["device-mac", false]);
  await use("device-iphone", 30_000, true);
  expect(lastDevice()).toBe("device-iphone");
  await use("device-mac", 0);
  expect(phoneElsewhere()?.phone).toBe("device-iphone");
  for (const bad of ["1", -5, null]) expect((await use("device-mac", bad)).status).toBe(400);
});

test("a session id that could glob or climb out of the projects dir is refused, and so is a stream without a device", async () => {
  const open = (sessionId: unknown, headers: Record<string, string> = { "x-claude0-device": "stream-test-dev" }) =>
    fetch(`${base}/stream/open`, { method: "POST", headers, body: JSON.stringify({ sessionId }) });
  for (const bad of ["*", "../../etc/passwd", "a/b", "a?b", "a[b]", "x".repeat(101), 42]) expect((await open(bad)).status).toBe(400);
  for (const bad of ["*", "..%2F..%2Fetc", "a%2Fb"]) expect((await get(`/sessions/${bad}/transcript`)).status).toBe(400);
  expect((await open("x", {})).status).toBe(400);
});

const jsonRes = (data: unknown) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const encodingReq = (encoding?: string) => new Request("http://x/", encoding ? { headers: { "accept-encoding": encoding } } : {});

test("compressed JSON keeps its status, headers and exact bytes: Brotli when large, gzip when not", async () => {
  for (const [encoding, size, decode] of [
    ["br", 180_000, brotliDecompressSync],
    ["gzip", 1_400, gunzipSync],
  ] as const) {
    const body = JSON.stringify({ text: "⚡".repeat(size) });
    const res = new Response(body, { status: 201, headers: { "content-type": "application/json", vary: "origin" } });
    const out = await compressJson(encodingReq("gzip, deflate, br"), res);
    expect(out.status).toBe(201);
    expect(out.headers.get("content-encoding")).toBe(encoding);
    expect(out.headers.get("vary")).toBe("origin, accept-encoding");
    expect(decode(await out.bytes()).toString()).toBe(body);
  }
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

test("compressJson passes through small bodies, non-JSON, and clients without a supported encoding", async () => {
  const small = await compressJson(encodingReq("gzip"), jsonRes({ ok: true }));
  expect(small.headers.get("content-encoding")).toBeNull();
  expect(await small.json()).toEqual({ ok: true });

  const required = await compressJson(encodingReq("br, identity;q=0"), jsonRes({ ok: true }));
  expect(required.headers.get("content-encoding")).toBe("br");

  const sse = new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } });
  expect(await compressJson(encodingReq("gzip, br"), sse)).toBe(sse);

  const noGzip = jsonRes({ blob: "x".repeat(4096) });
  expect(await compressJson(encodingReq(), noGzip)).toBe(noGzip);
});

// Each turn's `at` is its index, so a slice shows which end it kept.
const tailPayload = (count: number): TranscriptPayload => ({
  turns: Array.from({ length: count }, (_, i) => ({ role: "user", content: [], at: String(i) })),
  rev: "rev-abc",
  usage: { tokens: 1 },
  approval: null,
  dialog: null,
});

test("applyTail keeps the last n turns, marked partial and without a rev; a short thread or a bad n passes whole", () => {
  const out = applyTail(tailPayload(100), 40);
  expect(out.turns.map((t) => t.at)).toEqual(Array.from({ length: 40 }, (_, i) => String(60 + i)));
  expect(out.partial).toBe(true);
  expect("rev" in out).toBe(false);
  expect(out.usage).toEqual({ tokens: 1 });
  const short = tailPayload(40);
  expect(applyTail(short, 40)).toBe(short);
  const long = tailPayload(600);
  expect(applyTail(long, null)).toBe(long);
  const asked = (query: string) => tailAsked(new URL(`http://h/transcript${query}`));
  expect(asked("?tail=40")).toBe(40);
  for (const bad of ["", "?tail=0", "?tail=-5", "?tail=501", "?tail=abc", "?tail=4.5", "?tail="]) expect(asked(bad)).toBeNull();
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
    // A malformed escape, or an id no session has: %252D decodes once to %2D, and a second decode
    // would make it "-".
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
    expect(store.dispositions().get("bad-body")).toBeUndefined(); // an empty body must not block it with no note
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
  rmSync(OPENAI_KEY_PATH, { force: true });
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
  // This process's pid makes the hold a live one.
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
  // Naming no tool, it could approve whatever is up.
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
  // Each tick outlasts debug.ts's cached check of debug.log.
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

test("/client/errors logs one line per reported error, skips entries that aren't, and refuses a body without a list", async () => {
  const thrown: ClientError = { ...reported, kind: "error", source: "/detail.js:4:2" };
  expect(
    await clientErrorLines({
      errors: [reported, 7, { kind: "warn", message: "x" }, { kind: "error" }, thrown],
    }),
  ).toEqual({
    status: 200,
    lines: [reported, thrown],
  });
  for (const body of [{}, [reported], { errors: "x" }]) expect(await clientErrorLines(body)).toEqual({ status: 400, lines: [] });
});

test("/client/errors caps each field and the number of entries a post logs", async () => {
  const huge = { ...reported, message: "m".repeat(5_000), stack: "s".repeat(50_000), screen: "x".repeat(500) };
  const { lines } = await clientErrorLines({ errors: Array.from({ length: 30 }, () => huge) });
  expect(lines.length).toBe(20);
  expect(lines[0]).toMatchObject({ message: "m".repeat(500), stack: "s".repeat(2_000), screen: "x".repeat(40) });
});
