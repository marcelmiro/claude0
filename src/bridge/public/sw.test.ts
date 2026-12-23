/**
 * The service worker: show the notification, on a COLD launch only stash the tapped session
 * for the booting page, and serve the app shell cache-first from its own build (ADR 38).
 *
 * iOS dispatches `notificationclick` ONLY when the PWA is force-quit, so nothing here runs
 * on a warm tap. That case is attributed server-side instead (see the recent-push ledger in
 * core/web-push.ts + shared/tap-target.js), because a warm-resumed page also reads a stale
 * CacheStorage snapshot and cannot see what the worker wrote. Runs sw.js in a fake
 * ServiceWorkerGlobalScope so the real handler is under test, not a paraphrase of it.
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

  // Named caches with keys()/delete(), matching the real CacheStorage surface —
  // the shell-versioning prune in `activate` is untestable against a single
  // shared store.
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
  const store = cacheFor("claude0-nav"); // the tap-stash cache, used by existing tests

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
        // Real tag semantics: one notification per tag, latest wins; close() removes
        // from the shade (without it the worker's cleanup loop throws and is never
        // actually under test).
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
  const setWindows = (n: number, path = "/") => {
    windows = Array.from({ length: n }, () => ({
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

  // Fetch-event dispatch: returns what respondWith settled to (undefined when the
  // handler fell through — the "never intercepted" assertion). waitUntil promises
  // are NOT awaited here: the background cache update outlives the response on the
  // timeout path, and awaiting it would deadlock a deliberately-hung network.
  async function dispatchFetch(request: Record<string, unknown>, ids: { clientId?: string; resultingClientId?: string } = {}) {
    let responded: Promise<Response> | undefined;
    const ev = {
      request,
      ...ids,
      respondWith(p: Promise<Response>) {
        responded = p;
      },
      waitUntil(p: Promise<unknown>) {
        p.catch(() => {});
      },
    };
    for (const fn of listeners.get("fetch") ?? []) fn(ev);
    return responded === undefined ? undefined : await responded;
  }

  // Run every listener for `type` with a hand-built event (install's rejection, message ports).
  const fire = (type: string, ev: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };

  return { scope, store, cacheFor, shown, posted, opened, dispatch, dispatchFetch, setWindows, fire, skipped: () => skips };
}

async function loadWorker(opts: { fetch?: (req: unknown) => Promise<Response> } = {}) {
  const h = makeScope();
  // Stamped as the bridge does on every serve (`shellBuild`, server.ts).
  const src = (await Bun.file(SW_PATH).text()).replaceAll("__BUILD__", "b1");
  // sw.js is a classic worker — no imports — so evaluating it with `self` bound is faithful.
  // An ESM `import` here would be a parse error on device and silently leave the OLD worker
  // active, so this doubles as a guard against that regression.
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

const push = (sessionId: string, title = "✅ repo · Name") => ({
  data: { json: () => ({ title, body: "", sessionId }) },
});

const click = (sessionId: string) => ({
  notification: { data: { sessionId }, tag: sessionId, close() {} },
});

test("a push shows a notification tagged with its session", async () => {
  const h = await loadWorker();
  await h.dispatch("push", push("s1"));

  expect(h.shown).toHaveLength(1);
  // Session id prefix + "|ts" uniquifier: unique so iOS always presents (same-tag
  // replacement is silent), prefixed so the page can attribute taps.
  expect(h.shown[0]!.tag).toMatch(/^s1\|\d+$/);
  expect(h.shown[0]!.data).toEqual({ sessionId: "s1" });
});

test("re-push for the same session replaces, never stacks", async () => {
  const h = await loadWorker();
  await h.dispatch("push", push("s1", "⚡ first"));
  // Force distinct tag timestamps — same-millisecond pushes produce identical tags,
  // which the fake replaces by tag and the cleanup path never runs.
  await Bun.sleep(2);
  await h.dispatch("push", push("s1", "✅ second"));

  expect(h.shown).toHaveLength(1);
  expect(h.shown[0]!.title).toBe("✅ second");
});

test("cleanup never closes a newer same-session notification", async () => {
  // Two concurrent pushes for one session: the slower cleanup must not close the
  // newer notification (mutual close would empty the shade, which tap attribution
  // reads as a tap). Pre-seed a notification whose tag timestamp is in the future
  // relative to the incoming push.
  const h = await loadWorker();
  const future = { title: "✅ newer", tag: `s1|${Date.now() + 60_000}`, data: { sessionId: "s1" }, close: () => {} };
  h.shown.push(future);
  await h.dispatch("push", push("s1", "⚡ older"));

  expect(h.shown).toContain(future);
});

test("pre-deploy bare-session tags are left alone by prefix cleanup", async () => {
  // The old worker tagged notifications with the bare session id; those never match
  // the "id|" prefix and are only cleared by the page's dismiss-on-focus backstop.
  const h = await loadWorker();
  const legacy = { title: "⚡ legacy", tag: "s1", data: { sessionId: "s1" }, close: () => {} };
  h.shown.push(legacy);
  await h.dispatch("push", push("s1", "✅ fresh"));

  expect(h.shown).toContain(legacy);
  expect(h.shown).toHaveLength(2);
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

test("cold launch stashes the tapped session for the booting page", async () => {
  const h = await loadWorker();
  h.setWindows(0);
  await h.dispatch("notificationclick", click("s1"));

  expect(JSON.parse(h.store.get("pending")!)).toMatchObject({ sessionId: "s1" });
  expect(h.opened).toEqual(["/?s=s1"]);
});

// The launching window shows up in matchAll ~800ms before its JS boots, so the worker takes
// this branch on a cold launch too and the postMessage lands in a page with no listener.
// The stash must still happen or the deep link is lost entirely.
test("stashes even when a window already exists and the message may be dropped", async () => {
  const h = await loadWorker();
  h.setWindows(1);
  await h.dispatch("notificationclick", click("s2"));

  expect(JSON.parse(h.store.get("pending")!)).toMatchObject({ sessionId: "s2" });
  expect(h.posted).toEqual([{ type: "open-session", sessionId: "s2" }]);
  expect(h.opened).toEqual([]);
});

test("a read-only report cannot consume a notification tap", async () => {
  const h = await loadWorker();
  h.setWindows(1, "/?r=abc");
  await h.dispatch("notificationclick", click("s3"));
  expect(h.opened).toEqual(["/?s=s3"]);
  expect(h.posted).toEqual([]);
});

// --- app shell: cache-first from the worker's own build (ADR 38) ---

const BUILD = "b1";
const SHELL = `claude0-shell-${BUILD}`;
const get = (path: string, mode = "no-cors") => ({ method: "GET", url: `${ORIGIN}${path}`, mode });
const hang = () => new Promise<Response>(() => {});
const SHELL_COUNT = async () =>
  1 + [...(await Bun.file(SW_PATH).text()).match(/const SHELL_PATHS = \[([\s\S]*?)\];/)![1]!.matchAll(/"\//g)].length;

// What the bridge serves at install time: every path, tagged with the build it belongs to.
const served =
  (build = BUILD, override: Record<string, () => Promise<Response>> = {}) =>
  async (req: unknown) => {
    const url = typeof req === "string" ? req : isRecord(req) ? req.url : undefined;
    if (typeof url !== "string") throw new Error("fetch called without a URL");
    const path = typeof req === "string" ? req : new URL(url).pathname;
    if (override[path]) return override[path]();
    return new Response(`${path} @ ${build}`, { headers: { "x-claude0-build": build } });
  };

// Install outcome: resolved, or the rejection the browser would see (the worker stays old).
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
  expect(cache.size).toBe(await SHELL_COUNT());
  expect(cache.get("/")).toBe("/ @ b1");
  expect(cache.get("/app.js")).toBe("/app.js @ b1");
  expect(h.skipped()).toBe(1);
});

test("install fails, keeping the old worker, when a file is from another build", async () => {
  // A deploy landing mid-download: mixing it in would leave a cache of two versions.
  const h = await loadWorker({
    fetch: served(BUILD, { "/app.js": async () => new Response("new", { headers: { "x-claude0-build": "b2" } }) }),
  });
  expect(await install(h)).toBe("incomplete shell download");
  expect(h.cacheFor(SHELL).size).toBe(0);
  expect(h.skipped()).toBe(0);
});

test("install fails when any file fails to download", async () => {
  const notFound = await loadWorker({ fetch: served(BUILD, { "/sync.js": async () => new Response("", { status: 404 }) }) });
  expect(await install(notFound)).toBe("incomplete shell download");
  const dead = await loadWorker({ fetch: served(BUILD, { "/sync.js": async () => Promise.reject(new Error("tunnel dead")) }) });
  expect(await install(dead)).toBe("tunnel dead");
  expect(dead.cacheFor(SHELL).size).toBe(0);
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
  expect(await h.dispatchFetch({ method: "POST", url: `${ORIGIN}/shell`, mode: "cors" })).toBeUndefined();
  // Cross-origin shell-shaped path: still not ours.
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

// The sw.js allowlist can't share a constant with the server's STATIC map (classic
// import-free worker), so this test IS the sync mechanism: a path added to STATIC
// but not to SHELL_PATHS would silently defeat the offline shell for that file.
test("SHELL_PATHS mirrors the server's STATIC allow-map, both ways", async () => {
  const server = await Bun.file(`${import.meta.dir}/../server.ts`).text();
  const sw = await Bun.file(SW_PATH).text();
  const staticBlock = server.match(/const STATIC[^=]*= \{([\s\S]*?)\n\};/)![1]!;
  const staticPaths = [...staticBlock.matchAll(/"(\/[^"]*)":/g)].map((m) => m[1]!);
  const shellPaths = [...sw.match(/const SHELL_PATHS = \[([\s\S]*?)\];/)![1]!.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]!);

  expect(staticPaths.length).toBeGreaterThan(10); // regex actually found the map
  for (const p of staticPaths) {
    // "/" is covered by navigation mode; the worker script itself is fetched by
    // the SW machinery and never passes through its own fetch handler.
    if (p === "/" || p === "/sw.js") continue;
    expect(shellPaths).toContain(p);
  }
  // And back: a path the bridge no longer serves 404s the install's shell download, which
  // throws ("incomplete shell download") and leaves every phone on its old build.
  for (const p of shellPaths) expect(staticPaths).toContain(p);
});

// Every path the page's modules import, as the browser requests it: public/ and shared/ are
// both served at the root, so "./x.js" in either is "/x.js".
async function importedPaths(): Promise<{ local: Set<string>; all: Set<string> }> {
  const local = new Set<string>();
  const all = new Set<string>();
  for (const dir of [import.meta.dir, `${import.meta.dir}/../../shared`]) {
    for (const file of new Bun.Glob("*.js").scanSync(dir)) {
      if (file === "sw.js") continue;
      const src = await Bun.file(`${dir}/${file}`).text();
      for (const m of src.matchAll(/^(?:import|export) [^;]* from "(\.?\/[^"]+)";|^import "(\.?\/[^"]+)";/gm)) {
        const spec = (m[1] ?? m[2])!;
        const path = spec.replace(/^\.\//, "/");
        all.add(path);
        if (dir === import.meta.dir && spec.startsWith("./")) local.add(path);
      }
    }
  }
  return { local, all };
}

// The server 404s any path missing from STATIC, so a new module the page imports but the
// map lacks would break the app on load.
test("every module the page imports is in the server's STATIC allow-map", async () => {
  const server = await Bun.file(`${import.meta.dir}/../server.ts`).text();
  const staticPaths = [...server.match(/const STATIC[^=]*= \{([\s\S]*?)\n\};/)![1]!.matchAll(/"(\/[^"]*)":/g)].map((m) => m[1]!);
  const { all } = await importedPaths();

  expect(all.size).toBeGreaterThan(20); // regex actually found the imports
  for (const p of all) expect(staticPaths).toContain(p);
});

// Without a preload, the browser finds each module only after parsing its importer: one
// serial round-trip per import depth on a cold open.
test("every portkey module has a modulepreload link", async () => {
  const page = await Bun.file(`${import.meta.dir}/index.html`).text();
  const preloads = [...page.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]!);
  const { local } = await importedPaths();

  expect(local.size).toBeGreaterThan(20);
  for (const p of local) expect(preloads).toContain(p);
});
