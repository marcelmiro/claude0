/**
 * Runs sw.js in a fake ServiceWorkerGlobalScope. iOS dispatches `notificationclick` only when the
 * PWA was force-quit, so nothing here covers a warm tap: that one is attributed from the
 * recent-push ledger (core/web-push.ts, shared/tap-target.js).
 */
import { test, expect } from "bun:test";
import { isRecord } from "../../core/parse";

const SW_PATH = `${import.meta.dir}/sw.js`;

const ORIGIN = "https://pk.test";

function makeScope() {
  const listeners = new Map<string, ((ev: unknown) => void)[]>();
  let skips = 0;
  const shown: { title: string; tag: string; data: unknown; close(): void }[] = [];
  const posted: unknown[] = [];
  const opened: string[] = [];

  const cacheStores = new Map<string, Map<string, string>>();
  const cacheFor = (name: string) => {
    let s = cacheStores.get(name);
    if (!s) cacheStores.set(name, (s = new Map<string, string>()));
    return s;
  };
  const caches = {
    async open(name: string) {
      const s = cacheFor(name);
      return {
        async put(k: string, res: Response) {
          s.set(k, await res.text());
        },
        async match(k: string) {
          const v = s.get(k);
          return v === undefined ? undefined : new Response(v);
        },
        async delete(k: string) {
          s.delete(k);
        },
      };
    },
    async keys() {
      return [...cacheStores.keys()];
    },
    async delete(name: string) {
      return cacheStores.delete(name);
    },
  };
  const store = cacheFor("claude0-nav"); // the tap stash

  const scope = {
    addEventListener(t: string, fn: (ev: unknown) => void) {
      listeners.set(t, [...(listeners.get(t) ?? []), fn]);
    },
    skipWaiting() {
      skips++;
    },
    location: { origin: ORIGIN },
    registration: {
      async showNotification(title: string, o: { tag: string; data: unknown }) {
        // As in a browser: one notification per tag, latest wins.
        const i = shown.findIndex((n) => n.tag === o.tag);
        const rec = {
          title,
          tag: o.tag,
          data: o.data,
          close() {
            const idx = shown.indexOf(rec);
            if (idx >= 0) shown.splice(idx, 1);
          },
        };
        if (i >= 0) shown[i] = rec;
        else shown.push(rec);
      },
      async getNotifications() {
        return shown;
      },
    },
    clients: {
      async claim() {},
      async matchAll() {
        return windows;
      },
      async openWindow(url: string) {
        opened.push(url);
      },
    },
    caches,
    navigator: { async setAppBadge() {} },
  };

  let windows: { focus(): Promise<void>; postMessage(m: unknown): void }[] = [];
  const setWindows = (paths: string[]) => {
    windows = paths.map((path) => ({
      url: ORIGIN + path,
      async focus() {},
      postMessage: (m: unknown) => posted.push(m),
    }));
  };

  async function dispatch(type: string, ev: Record<string, unknown>) {
    const waits: Promise<unknown>[] = [];
    ev.waitUntil = (p: Promise<unknown>) => waits.push(p.catch(() => {}));
    for (const fn of listeners.get(type) ?? []) fn(ev);
    await Promise.all(waits);
  }

  // Returns what respondWith settled to; undefined = never intercepted.
  async function dispatchFetch(request: Record<string, unknown>) {
    let responded: Promise<Response> | undefined;
    const ev = {
      request,
      respondWith(p: Promise<Response>) {
        responded = p;
      },
    };
    for (const fn of listeners.get("fetch") ?? []) fn(ev);
    return responded === undefined ? undefined : await responded;
  }

  const fire = (type: string, ev: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };

  return { scope, store, cacheFor, shown, posted, opened, dispatch, dispatchFetch, setWindows, fire, skipped: () => skips };
}

async function loadWorker(opts: { fetch?: (req: unknown) => Promise<Response> } = {}) {
  const h = makeScope();
  // Stamped as the bridge does on every serve (`shellBuild`, server.ts).
  const src = (await Bun.file(SW_PATH).text()).replaceAll("__BUILD__", "b1");
  // An ESM `import` in sw.js is a parse error here as on the device, where it would silently
  // leave the old worker active.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call -- running sw.js's source as the classic worker script it is
  new Function("self", "caches", "navigator", "Response", "fetch", src)(
    h.scope,
    h.scope.caches,
    h.scope.navigator,
    Response,
    opts.fetch ?? (async () => new Response("{}")),
  );
  return h;
}

const push = (sessionId: string, title = "✅ repo · Name", open?: string[], sentAt?: number) => ({
  data: { json: () => ({ title, body: "", sessionId, open, sentAt }) },
});

const hang = () => new Promise<Response>(() => {});
const click = (sessionId: string) => ({
  notification: { data: { sessionId }, tag: sessionId, close() {} },
});

test("a push shows one notification per session, the newest", async () => {
  const h = await loadWorker();
  await h.dispatch("push", push("s2", "another session"));
  await h.dispatch("push", push("s1", "⚡ first"));
  // Two pushes in the same millisecond share a tag, which the fake replaces without running the
  // cleanup.
  await Bun.sleep(2);
  await h.dispatch("push", push("s1", "✅ second"));

  expect(h.shown).toMatchObject([
    { title: "another session", data: { sessionId: "s2" } },
    { title: "✅ second", data: { sessionId: "s1" } },
  ]);
  // Unique, since iOS shows a same-tag replacement silently; prefixed, so the page can
  // attribute taps.
  expect(h.shown[1]!.tag).toMatch(/^s1\|\d+$/);
});

test("a push closes the notifications of sessions already dealt with elsewhere", async () => {
  const h = await loadWorker();
  await h.dispatch("push", push("handled"));
  await h.dispatch("push", push("waiting"));
  await h.dispatch("push", push("new", "✅ new", ["waiting", "new"], 60_000));
  // Sent before that one and handled after it, or right after it: neither knew of its session yet.
  await h.dispatch("push", push("waiting", "✅ late", ["waiting"], 50_000));
  await h.dispatch("push", push("waiting", "✅ next", ["waiting"], 61_000));
  expect(h.shown.map((n) => n.tag.split("|")[0]).sort()).toEqual(["new", "waiting"]);
});

test("cleanup never closes a newer same-session notification", async () => {
  // Two concurrent pushes closing each other's notification would empty the shade, which tap
  // attribution reads as a tap.
  const h = await loadWorker();
  const future = { title: "✅ newer", tag: `s1|${Date.now() + 60_000}`, data: { sessionId: "s1" }, close: () => {} };
  h.shown.push(future);
  await h.dispatch("push", push("s1", "⚡ older"));

  expect(h.shown).toContain(future);
});

test("a push brings its thread along: saved as a page saves one, and handed to a page in memory", async () => {
  const thread = `{"turns":[],"rev":"r1"}`;
  const asked: unknown[] = [];
  const h = await loadWorker({
    fetch: async (req) => {
      asked.push(req);
      return new Response(thread, { headers: { "x-claude0-build": "b7" } });
    },
  });
  h.setWindows(["/"]);
  await h.dispatch("push", push("s1"));
  expect(h.shown).toHaveLength(1);
  expect(asked).toEqual(["/sessions/s1/transcript?preload=1", "/push/shown"]);
  expect(JSON.parse(h.cacheFor("claude0-transcripts").get("/saved-thread/s1")!)).toEqual({ build: "b7", body: { turns: [], rev: "r1" } });
  expect(h.posted).toMatchObject([{ type: "thread", sessionId: "s1", body: thread }]);
});

test("a push shows while its thread still downloads, and with no way to reach the host", async () => {
  for (const fetch of [hang, async () => Promise.reject(new TypeError("offline")), async () => new Response("", { status: 404 })]) {
    const h = await loadWorker({ fetch });
    void h.dispatch("push", push("s1"));
    await Bun.sleep(5);
    expect(h.shown).toHaveLength(1);
    expect(h.cacheFor("claude0-transcripts").size).toBe(0);
  }
});

test("a push about no session downloads nothing", async () => {
  const asked: unknown[] = [];
  const h = await loadWorker({ fetch: async (req) => (asked.push(req), new Response("{}")) });
  await h.dispatch("push", push(""));
  expect({ asked, shown: h.shown.length }).toEqual({ asked: ["/push/shown"], shown: 1 });
});

test("a malformed payload still shows something — iOS drops silent subscriptions", async () => {
  const h = await loadWorker();
  await h.dispatch("push", {
    data: {
      json() {
        throw new Error("not json");
      },
    },
  });

  expect(h.shown).toHaveLength(1);
  expect(h.shown[0]!.title).toBe("portkey");
});

// On a cold launch matchAll already returns the launching window before its JS boots, so the
// message lands with no listener and only the stash carries the link.
test("a tap stashes its session for the booting page, and reaches an open inbox or opens one", async () => {
  const cases: [name: string, windows: string[], posted: unknown[], opened: string[]][] = [
    ["no window", [], [], ["/?s=s1"]],
    ["the inbox is open", ["/"], [{ type: "open-session", sessionId: "s1" }], []],
    ["only a read-only report is open", ["/?r=abc"], [], ["/?s=s1"]],
  ];
  for (const [name, windows, posted, opened] of cases) {
    const h = await loadWorker();
    h.setWindows(windows);
    await h.dispatch("notificationclick", click("s1"));
    expect({ posted: h.posted, opened: h.opened }, name).toEqual({ posted, opened });
    expect(JSON.parse(h.store.get("pending")!), name).toMatchObject({ sessionId: "s1" });
  }
});

const BUILD = "b1";
const SHELL = `claude0-shell-${BUILD}`;
const get = (path: string, mode = "no-cors") => ({ method: "GET", url: `${ORIGIN}${path}`, mode });
const shellPaths = async () => {
  const [, list] = (await Bun.file(SW_PATH).text()).match(/const SHELL_PATHS = \[([\s\S]*?)\];/)!;
  return [...list!.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]!);
};

const served =
  (build = BUILD, override: Record<string, () => Promise<Response>> = {}) =>
  async (req: unknown) => {
    const url = typeof req === "string" ? req : isRecord(req) ? req.url : undefined;
    if (typeof url !== "string") throw new Error("fetch called without a URL");
    const path = typeof req === "string" ? req : new URL(url).pathname;
    if (override[path]) return override[path]();
    return new Response(`${path} @ ${build}`, { headers: { "x-claude0-build": build } });
  };

async function install(h: Awaited<ReturnType<typeof loadWorker>>) {
  let done: Promise<unknown> = Promise.resolve();
  const ev = { waitUntil: (p: Promise<unknown>) => (done = p) };
  h.fire("install", ev);
  return done.then(
    () => "installed",
    (e: Error) => e.message,
  );
}

test("install downloads the whole shell of its build into its own cache, then takes over", async () => {
  const h = await loadWorker({ fetch: served() });
  expect(await install(h)).toBe("installed");

  const cache = h.cacheFor(SHELL);
  expect([...cache.keys()].toSorted()).toEqual(["/", ...(await shellPaths())].toSorted());
  expect(cache.get("/")).toBe("/ @ b1");
  expect(cache.get("/app.js")).toBe("/app.js @ b1");
  expect(h.skipped()).toBe(1);
});

test("install fails, keeping the old worker, when a file is missing or from another build", async () => {
  const cases: [name: string, file: () => Promise<Response>, why: string][] = [
    // A deploy landing mid-download would leave a cache of two versions.
    ["another build", async () => new Response("new", { headers: { "x-claude0-build": "b2" } }), "incomplete shell download"],
    ["404", async () => new Response("", { status: 404, headers: { "x-claude0-build": BUILD } }), "incomplete shell download"],
    ["no response", async () => Promise.reject(new Error("tunnel dead")), "tunnel dead"],
  ];
  for (const [name, file, why] of cases) {
    const h = await loadWorker({ fetch: served(BUILD, { "/sync.js": file }) });
    expect(await install(h), name).toBe(why);
    expect(h.cacheFor(SHELL).size, name).toBe(0);
    expect(h.skipped(), name).toBe(0);
  }
});

test("a launch is answered from the cache without waiting on the network", async () => {
  const h = await loadWorker({ fetch: hang });
  h.cacheFor(SHELL).set("/", "index b1");
  h.cacheFor(SHELL).set("/app.js", "app js b1");

  expect(await (await h.dispatchFetch(get("/?s=abc", "navigate")))!.text()).toBe("index b1");
  expect(await (await h.dispatchFetch(get("/app.js")))!.text()).toBe("app js b1");
});

test("a file the cache lacks comes from the network and is not cached", async () => {
  const h = await loadWorker({ fetch: async () => new Response("from network") });
  expect(await (await h.dispatchFetch(get("/app.js")))!.text()).toBe("from network");
  await Bun.sleep(1);
  expect(h.cacheFor(SHELL).has("/app.js")).toBe(false);
});

test("API paths are never intercepted", async () => {
  const h = await loadWorker({ fetch: hang });
  expect(await h.dispatchFetch(get("/sessions"))).toBeUndefined();
  expect(await h.dispatchFetch(get("/stream?device=d1"))).toBeUndefined();
  expect(await h.dispatchFetch({ method: "POST", url: `${ORIGIN}/push/subscribe`, mode: "cors" })).toBeUndefined();
  // Another origin's path of the same name.
  expect(await h.dispatchFetch({ method: "GET", url: "https://other.test/app.js", mode: "no-cors" })).toBeUndefined();
});

test("activate prunes other builds' shells but keeps the tap-stash", async () => {
  const h = await loadWorker();
  h.cacheFor("claude0-shell-b0").set("/app.js", "older build");
  h.cacheFor("claude0-shell-v2").set("/app.js", "network-first era");
  h.cacheFor(SHELL).set("/app.js", "current");
  h.store.set("pending", "{}");
  await h.dispatch("activate", {});

  const names = await h.scope.caches.keys();
  expect(names).not.toContain("claude0-shell-b0");
  expect(names).not.toContain("claude0-shell-v2");
  expect(names).toContain(SHELL);
  expect(names).toContain("claude0-nav");
});

test("the worker tells the page its build", async () => {
  const h = await loadWorker();
  const replies: unknown[] = [];
  h.fire("message", { data: { type: "claude0-build" }, ports: [{ postMessage: (m: unknown) => replies.push(m) }] });
  expect(replies).toEqual([{ build: BUILD }]);
});

async function staticPaths(): Promise<string[]> {
  const server = await Bun.file(`${import.meta.dir}/../server.ts`).text();
  return [...server.match(/const STATIC[^=]*= \{([\s\S]*?)\n\};/)![1]!.matchAll(/"(\/[^"]*)":/g)].map((m) => m[1]!);
}

// An alert the device still shows must stay on record, or a tap on it can't find its session.
test("the worker keeps an alert as long as the record of what was sent does", async () => {
  const lag = async (file: string) => (await Bun.file(`${import.meta.dir}/${file}`).text()).match(/const OPEN_LAG_MS = ([\d_]+);/)?.[1];
  expect(await lag("sw.js")).toBe((await lag("../../core/web-push.ts")) ?? "missing");
});

// A classic worker can't import the server's STATIC map, so this test keeps the two in sync: a
// path missing from SHELL_PATHS silently has no offline shell, and one the bridge no longer serves
// fails the install's shell download, which leaves every device on its old build.
test("SHELL_PATHS mirrors the server's STATIC allow-map, both ways", async () => {
  // "/" is covered by navigations, and the worker's own script never passes its fetch handler.
  const paths = (await staticPaths()).filter((p) => p !== "/" && p !== "/sw.js");
  expect(paths.length).toBeGreaterThan(10); // regex actually found the map
  expect((await shellPaths()).toSorted()).toEqual(paths.toSorted());
});

// The server 404s a path missing from STATIC, which breaks the page that imports it. Without a
// preload, the browser finds each module only after parsing its importer: one round trip per import
// depth on a cold open.
test("every module a page imports is served and has a modulepreload link", async () => {
  // public/ and shared/ are both served at the root, so "./x.js" in either is "/x.js".
  const imported = new Set<string>();
  for (const dir of [import.meta.dir, `${import.meta.dir}/../../shared`]) {
    for (const file of new Bun.Glob("*.js").scanSync(dir)) {
      if (file === "sw.js") continue;
      const src = await Bun.file(`${dir}/${file}`).text();
      for (const m of src.matchAll(/^(?:import|export) [^;]* from "(\.?\/[^"]+)";|^import "(\.?\/[^"]+)";/gm))
        imported.add((m[1] ?? m[2])!.replace(/^\.\//, "/"));
    }
  }
  const page = await Bun.file(`${import.meta.dir}/index.html`).text();
  const preloads = [...page.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]!);
  const served = await staticPaths();

  expect(imported.size).toBeGreaterThan(20); // regex actually found the imports
  expect([...imported].filter((p) => !served.includes(p))).toEqual([]);
  expect([...imported].filter((p) => !preloads.includes(p))).toEqual([]);
});
