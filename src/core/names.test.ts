import "../../test/helpers/home";
import { CONFIG_DIR } from "../../test/helpers/home";
import { test, expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadNameCache,
  parseNameCache,
  normalizeName,
  slugify,
  looksLikeCliError,
  looksLikeRefusal,
  salvageName,
  pruneNameCache,
  needsNaming,
  inNamingCooldown,
  shouldRebaseline,
  getSessionName,
  inheritName,
  nameOrder,
  pickConsensusName,
  buildNamingPrompt,
  saveNames,
  updateNameCache,
  type NameCache,
} from "./names";

const CACHE_FILE = join(CONFIG_DIR, "names.json");

function cache(over: Partial<NameCache> = {}): NameCache {
  return { version: 6, names: {}, sources: {}, ...over };
}

test("normalizeName: separators become spaces, casing and hyphens stay, the cut is at a word boundary", () => {
  for (const [input, want] of [
    ["  Payments   Hotfix ", "Payments Hotfix"],
    ["Fix·Auth⚡+", "Fix Auth"],
    ["Clarification—the first", "Clarification the first"],
    ["Fix/Auth Bug", "Fix Auth Bug"],
    ["Merge_Provider:Sync", "Merge Provider Sync"],
    ["fix-auth", "fix-auth"],
    ["   ", ""],
    ["This doesn't appear to be a source file", "This doesn't appear to be a"],
  ] as const)
    expect(normalizeName(input)).toBe(want);
});

test("slugify: abbreviates words, drops symbols, and keeps a disambiguation suffix through the 24-character cut", () => {
  for (const [name, want] of [
    ["Fix Auth 2", "fix-auth-2"],
    ["Implementation Cleanup", "impl-cleanup"],
    ["Delete Dead Organizations", "delete-dead-org"],
    ["Bridge & Daemon $", "bridge-daemon"],
    ["$$$", ""],
    ["Redis Session Eviction Policy", "redis-session-eviction-p"],
    ["Redis Session Evictions Policy", "redis-session-evictions"],
    ["Redis Session Eviction Policy 2", "redis-session-eviction-2"],
    ["Redis Session Eviction Policy 12", "redis-session-evictio-12"],
  ] as const)
    expect(slugify(name)).toBe(want);
});

test("looksLikeCliError: rejects CLI error text, keeps names that share its words", () => {
  expect(looksLikeCliError('API Error: 529 {"type":"overloaded_error"}')).toBe(true);
  expect(looksLikeCliError("Credit balance is too low")).toBe(true);
  expect(["YC Credits Audit", "Error Boundary", "Balance Sheet Import"].filter(looksLikeCliError)).toEqual([]);
});

test.each([
  ["a refusal", "I can't help with this"],
  ["a self-introduction", "I'm Claude Code, a"],
  ["an opener", "Sure thing"],
  ["a mention of being an AI", "Your AI Assistant"],
  ["a comma", "Fix, then refactor"],
  ["five words", "Update The Index And Types"],
  ["a clipped sentence", "Need PR details to"],
])("looksLikeRefusal: %s is not a name", (_, text) => {
  expect(looksLikeRefusal(text)).toBe(true);
});

test("looksLikeRefusal: keeps real names that share a refusal's words", () => {
  const names = ["Fix Auth", "Surefire Payments", "Heyday Analysis", "Add Direction Column", "Claude Code Health Check", "Chat About This"];
  expect(names.filter(looksLikeRefusal)).toEqual([]);
});

test("salvageName: the name behind an opener, at most 4 words, or nothing when there is none", () => {
  for (const [text, want] of [
    ["Sure — Dark Mode Toggle", "Dark Mode Toggle"],
    ["Here's Provider Sync.", "Provider Sync"],
    ["Fix Auth Token Refresh Logic Everywhere", "Fix Auth Token Refresh"],
    ["Surefire Payments", "Surefire Payments"],
    ["I can't help with this", ""],
    ["Sorry", ""],
    ["Need PR details to", ""],
  ] as const)
    expect(salvageName(text)).toBe(want);
});

test("loadNameCache: any non-v6 cache starts fresh", async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CACHE_FILE, JSON.stringify({ version: 5, names: { s1: "old-name" }, sources: {} }));
  expect(await loadNameCache()).toEqual({ version: 6, names: {}, sources: {} });
  rmSync(CACHE_FILE, { force: true });
});

test("pruneNameCache: drops entries with no live transcript, keeps live ones", () => {
  const c = cache({
    names: { live: "Fix Auth", dead: "Old Thing" },
    sources: { live: "x", dead: "y" },
    sizes: { live: 1, dead: 2 },
  });
  expect(pruneNameCache(c, new Set(["live"]))).toBe(true);
  expect(c).toEqual(cache({ names: { live: "Fix Auth" }, sources: { live: "x" }, sizes: { live: 1 } }));
  expect(pruneNameCache(c, new Set(["live"]))).toBe(false);
});

test("getSessionName: the session's name, or empty until it has one", () => {
  const named = cache({ names: { a: "Fix Auth" } });
  expect(["a", "b"].map((id) => getSessionName(id, named))).toEqual(["Fix Auth", ""]);
});

test("needsNaming: unnamed, drifted, and stable cases", () => {
  const c = cache({ names: { s1: "Fix Auth" }, sources: { s1: "old signal" } });
  expect(needsNaming(c, "s2", "anything")).toBe(true);
  expect(needsNaming(c, "s1", "new signal")).toBe(true);
  expect(needsNaming(c, "s1", "old signal")).toBe(false);
  expect(needsNaming(c, "s1", "")).toBe(false); // no signal, keep the name
});

/** The lines after the instructions. */
const namingContext = (ctx: Parameters<typeof buildNamingPrompt>[0]) =>
  buildNamingPrompt(ctx).split("Reply with ONLY the name, nothing else.\n\n")[1]!.split("\n");

test("buildNamingPrompt: everything known about the session, the branch and its intent first", () => {
  expect(
    namingContext({
      firstPrompt: "/grill-with-docs TF-285",
      branch: "tf-285-client-provisioning-v2",
      lastPrompt: "ok continue",
      firstAssistant: "A".repeat(400),
      lastAssistant: "The wizard provisions through Throxy",
      middlePrompts: ["backfill the residuals", "reclassify calls"],
      compactIntent: "Build Onboard Client v2",
      currentName: "Onboard Client V2",
      siblingNames: ["Onboard Client V2", "", ...Array.from({ length: 12 }, (_, i) => `Name ${i}`)],
    }),
  ).toEqual([
    'Branch: "client-provisioning-v2"',
    'Session intent (from an in-session summary): "Build Onboard Client v2"',
    'First user message: "/grill-with-docs TF-285"',
    `First assistant reply: "${"A".repeat(300)}"`,
    'Mid-session user message: "backfill the residuals"',
    'Mid-session user message: "reclassify calls"',
    'Most recent user message: "ok continue"',
    'Most recent assistant reply: "The wizard provisions through Throxy"',
    'Current name: "Onboard Client V2"',
    `Other sessions in this repo are already named: ${Array.from({ length: 8 }, (_, i) => `"Name ${i}"`).join(", ")}`,
  ]);
});

test("buildNamingPrompt: says nothing about what is unknown, repeated or the default branch", () => {
  for (const branch of ["main", "master"])
    expect(namingContext({ firstPrompt: "x", lastPrompt: "x", firstAssistant: "same", lastAssistant: "same", branch })).toEqual([
      'First user message: "x"',
      'First assistant reply: "same"',
    ]);
});

test("pickConsensusName: returns the draw the others agree with most", () => {
  expect(pickConsensusName(["Contact Self-Heal Flow", "Contact Self-Heal", "SNS Restructure"])).toBe("Contact Self-Heal Flow");
  expect(pickConsensusName(["", "Web Push Notifications", ""])).toBe("Web Push Notifications");
  expect(pickConsensusName(["", "", ""])).toBe("");
  // no overlap at all: first draw, deterministically
  expect(pickConsensusName(["Alpha One", "Beta Two", "Gamma Three"])).toBe("Alpha One");
});

test("shouldRebaseline: drops the anchor only once a session outgrows its name", () => {
  const c = cache({ names: { s1: "Ticket Queue Load" }, sizes: { s1: 1000 } });
  expect(shouldRebaseline(c, "s1", 1500)).toBe(false);
  expect(shouldRebaseline(c, "s1", 2000)).toBe(true);
  expect(shouldRebaseline(c, "s1", 9000)).toBe(true);
  expect(shouldRebaseline(c, "unknown", 9000)).toBe(false); // no baseline recorded
  expect(shouldRebaseline(c, "s1", 0)).toBe(false); // unreadable transcript
});

test("a name cache that can't be read is left alone, never replaced by one holding only the new name", async () => {
  updateNameCache((c) => !!(c.names["old"] = "Old Name"));
  chmodSync(CACHE_FILE, 0o000);
  const saved = await saveNames([{ sessionId: "new", name: "New Name", source: "p", bytes: 1 }], CONFIG_DIR);
  chmodSync(CACHE_FILE, 0o600);
  expect(saved).toBeNull();
  expect((await loadNameCache()).names["old"]).toBe("Old Name");
});

test("saveNames: adds to the names on disk, not to a copy loaded earlier", async () => {
  const stale = await loadNameCache();
  updateNameCache((c) => !!(c.names["bridge"] = "Named Meanwhile"));
  expect(stale.names["bridge"]).toBeUndefined();
  const saved = await saveNames([{ sessionId: "mine", name: "Mine", source: "p", bytes: 9 }], CONFIG_DIR);
  expect(saved?.names["bridge"]).toBe("Named Meanwhile");
  expect([saved?.names["mine"], saved?.sources["mine"], saved?.sizes?.["mine"]]).toEqual(["Mine", "p", 9]);
});

test("inNamingCooldown: unnamed sessions retry early, named ones hold the full TTL", () => {
  const named = cache({ names: { s1: "Fix Auth" } });
  const skips = new Map([
    ["s1", 90_000],
    ["s2", 90_000],
    ["s3", 30_000],
  ]);
  expect(inNamingCooldown(skips, "s1", named)).toBe(true); // named: 90s < 5min
  expect(inNamingCooldown(skips, "s2", named)).toBe(false); // unnamed: 90s > 60s retry
  expect(inNamingCooldown(skips, "s3", named)).toBe(true); // unnamed: 30s < 60s
  expect(inNamingCooldown(skips, "s4", named)).toBe(false); // no cooldown at all
});

test("generateAIName: one usable draw is enough when the others fail", async () => {
  const bin = mkdtempSync(join(tmpdir(), "c0-claude-"));
  // Each draw takes the next answer: mkdir succeeds for one of them only.
  const script = `mkdir ${bin}/1 2>/dev/null && exit 1
mkdir ${bin}/2 2>/dev/null && echo "API Error: 529" && exit
echo "Sure — Login/Page Fix"`;
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  // In its own process, because claude-print resolves claude's path at import.
  const code = `const { generateAIName } = await import(${JSON.stringify(join(import.meta.dir, "names.ts"))});
    console.log(await generateAIName({ firstPrompt: "fix the login page" })); process.exit(0);`;
  const run = Bun.spawn(["bun", "-e", code], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe" });
  expect((await new Response(run.stdout).text()).trim()).toBe("Login Page Fix");
  rmSync(bin, { recursive: true, force: true });
});

test("nameOrder: ranks sessions by when they were first named; a rename keeps the rank", () => {
  const cache: NameCache = { version: 6, names: {}, sources: {} };
  cache.names["b-older"] = "One";
  cache.names["a-newer"] = "Two";
  cache.names["b-older"] = "Renamed";
  const round = parseNameCache(JSON.stringify(cache)); // every surface reads it from disk
  expect([...nameOrder(round!)]).toEqual([
    ["b-older", 0],
    ["a-newer", 1],
  ]);
});

test("inheritName: a fork takes its parent's name, ranks after it, and is renamed from scratch at its own first prompt", () => {
  const c = cache({ names: { parent: "Fix Auth" }, sources: { parent: "old prompt" }, sizes: { parent: 5000 } });
  expect(inheritName(c, "parent", "fork", "latest prompt")).toBe(true);
  expect(c.names).toEqual({ parent: "Fix Auth", fork: "Fix Auth" });
  expect([...nameOrder(c).keys()]).toEqual(["parent", "fork"]);
  expect(needsNaming(c, "fork", "latest prompt")).toBe(false);
  expect(needsNaming(c, "fork", "the fork's own prompt")).toBe(true);
  expect(shouldRebaseline(c, "fork", 2_000_000)).toBe(true); // shown the parent's name, the namer would keep it
});

test("inheritName: no-op for an unnamed parent or an already-named fork", () => {
  const c = cache({ names: { parent: "Fix Auth", fork: "Own Name" } });
  expect(inheritName(c, "unnamed", "x", "p")).toBe(false);
  expect(inheritName(c, "parent", "fork", "p")).toBe(false);
  expect(c.names).toEqual({ parent: "Fix Auth", fork: "Own Name" });
});
