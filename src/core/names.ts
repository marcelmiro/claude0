import { TICKET_ID_SOURCE } from "./git";
import { isRecord, parseJson, recordOf } from "./parse";
import { traceCatch } from "./debug";
import { claudePrint } from "./claude-print";
import { PATHS } from "./config";
import { takeLock, updateFile } from "./shared-file";

/** Per-draw budget for the bridge's naming loop, which nothing awaits. */
export const BACKGROUND_NAMING_TIMEOUT_MS = 60_000;

/** One process names at a time, so the monitor and the bridge don't both pay for a session. Null: another is naming. */
export const takeNamingLock = (): (() => void) | null => takeLock("naming");

// One marker file per sessionId, its mtime the start of the cooldown. In a shared JSON map, one
// process's stale copy would clobber a cooldown the other just set.
const NAMING_SKIP_DIR = `${PATHS.dir}/naming-skip`;
const NAMING_SKIP_TTL = 5 * 60_000; // renames: the drift-thrash guard
// A failure on a never-named session is usually "transcript not ready yet" (a fresh /clear), and there is no name to churn.
const NAMING_RETRY_UNNAMED = 60_000;

/** Milliseconds since each session's cooldown started, by sessionId. */
export async function loadNamingSkips(): Promise<Map<string, number>> {
  const live = new Map<string, number>();
  try {
    const { readdir, stat, unlink } = await import("fs/promises");
    const now = Date.now();
    for (const id of await readdir(NAMING_SKIP_DIR)) {
      try {
        const elapsed = now - (await stat(`${NAMING_SKIP_DIR}/${id}`)).mtimeMs;
        if (elapsed > NAMING_SKIP_TTL) {
          await unlink(`${NAMING_SKIP_DIR}/${id}`);
        } else {
          live.set(id, elapsed);
        }
      } catch (err) {
        traceCatch(err);
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return live;
}

export function inNamingCooldown(skips: Map<string, number>, sessionId: string, cache: NameCache): boolean {
  const elapsed = skips.get(sessionId);
  if (elapsed === undefined) return false;
  return elapsed < (cache.names[sessionId] ? NAMING_SKIP_TTL : NAMING_RETRY_UNNAMED);
}

export async function setNamingSkip(sessionId: string): Promise<void> {
  try {
    await Bun.write(`${NAMING_SKIP_DIR}/${sessionId}`, ""); // creates the dir
  } catch (err) {
    traceCatch(err);
  }
}

export function needsNaming(cache: NameCache, sessionId: string, currentSignal: string): boolean {
  if (!cache.names[sessionId]) return true;
  return !!currentSignal && currentSignal !== (cache.sources[sessionId] || "");
}

/** The prompt a name is recorded as made from, which `needsNaming` compares the newest one to. */
export function namingSource({ firstPrompt, lastPrompt }: { firstPrompt: string; lastPrompt: string }): string {
  return lastPrompt || firstPrompt;
}

export interface NameCache {
  version: 6;
  names: Record<string, string>; // sessionId → name in title form ("Fix Auth")
  sources: Record<string, string>; // sessionId → the prompt it was named from
  /** sessionId → transcript bytes when the name was written (`shouldRebaseline`). */
  sizes?: Record<string, number>;
}

/** Past this growth a session has usually outgrown its name. Renames show the namer the current
 *  name (the anchor), which is strong enough that a stale one never corrects itself. */
const REBASELINE_GROWTH = 2;

/** True when the anchor should be withheld, so the name is derived from scratch. */
export function shouldRebaseline(cache: NameCache, sessionId: string, transcriptBytes: number): boolean {
  const prior = cache.sizes?.[sessionId];
  if (!prior || transcriptBytes <= 0) return false; // unknown baseline — keep the anchor
  return transcriptBytes >= prior * REBASELINE_GROWTH;
}

/** Applied only by `slugify`, for tmux width: stored names are never abbreviated. */
const ABBREV: Record<string, string> = {
  implement: "impl",
  implementation: "impl",
  configuration: "cfg",
  config: "cfg",
  authentication: "auth",
  performance: "perf",
  refactoring: "refactor",
  database: "db",
  // Words that recur in real session names and fill the tab.
  organization: "org",
  organizations: "org",
  integration: "integ",
  integrations: "integ",
  visibility: "vis",
  notification: "notif",
  notifications: "notif",
  dashboard: "dash",
  migration: "migr",
  migrations: "migr",
  optimization: "opt",
  optimize: "opt",
  component: "cmp",
  components: "cmp",
  validation: "val",
  validate: "val",
  provider: "prov",
  providers: "prov",
  pipeline: "pipe",
  pipelines: "pipe",
  enrichment: "enrich",
  repository: "repo",
  repositories: "repo",
  permission: "perm",
  permissions: "perm",
  disposition: "disp",
  dispositions: "disp",
  verification: "verif",
  classification: "classif",
  classify: "classif",
  deployment: "deploy",
  development: "dev",
  environment: "env",
  infrastructure: "infra",
  documentation: "docs",
  generation: "gen",
};

/** Prefixes of raw model output that would read as broken UI if used as a name; the window stays unnamed instead. */
const HARD_REFUSAL_PREFIXES = [
  "i can't",
  "i cannot",
  "i can not",
  "i'm sorry",
  "i am sorry",
  "sorry",
  "i need permission",
  "i don't",
  "i do not",
  "i'm unable",
  "i am unable",
  "unable to",
  "this doesn't appear",
  "this does not appear",
  "i'd be happy",
  "i would be happy",
  "i need clarification",
  "i need more",
  "i'll need",
  "i cannot help",
  // A real name is a noun or verb phrase, never a first-person sentence.
  "i'm",
  "i am",
  "i'll",
  "i'd",
  "i've",
  "as an",
  "as a",
  "let me",
  "hello",
  "hey",
];

// These often come before a real name ("Sure — Dark Mode"), so `salvageName` strips them and keeps the rest.
const OPENER_PREFIXES = ["here's", "here is", "sure", "certainly", "of course", "well,", "actually"];

// "claude code" is not here: sessions about Claude Code are rightly named after it ("Claude Code Health Check").
const NOT_A_NAME_SUBSTRINGS = ["as an ai", "language model", "ai assistant", "i'm claude", "i am claude"];

// A name ending in one of these is a clipped sentence ("Need PR details to"). "this" and "that" are not
// here: they more often end real names ("Chat About This").
const DANGLING_LAST_WORDS = new Set(["to", "an", "a", "the", "of", "for", "with", "and", "or", "on", "in", "by", "from", "is", "are"]);

/** On a word boundary: "sure thing" matches "sure", "Surefire" doesn't. */
function matchesPrefix(lower: string, p: string): boolean {
  if (!lower.startsWith(p)) return false;
  const next = lower[p.length];
  return next === undefined || /[\s,.:;!?'—–-]/.test(next);
}

export function looksLikeRefusal(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (HARD_REFUSAL_PREFIXES.some((p) => matchesPrefix(lower, p))) return true;
  if (OPENER_PREFIXES.some((p) => matchesPrefix(lower, p))) return true;
  if (NOT_A_NAME_SUBSTRINGS.some((s) => lower.includes(s))) return true;
  // A comma or more than 4 words is a sentence, not a name.
  if (lower.includes(",") || lower.split(/\s+/).filter(Boolean).length > 4) return true;
  const words = lower
    .replace(/[.,;:!?]+$/, "")
    .split(/\s+/)
    .filter(Boolean);
  if (DANGLING_LAST_WORDS.has(words[words.length - 1] ?? "")) return true;
  return false;
}

/** The name inside refusal-shaped output ("Sure — Dark Mode Toggle" → "Dark Mode Toggle"), or "" when
 *  there is none. Worth trying: a rejected name leaves the session unnamed until its next attempt. */
export function salvageName(text: string): string {
  let t = text.trim();
  const lower = t.toLowerCase();
  if (HARD_REFUSAL_PREFIXES.some((p) => matchesPrefix(lower, p))) return "";
  const opener = OPENER_PREFIXES.find((p) => matchesPrefix(lower, p));
  if (opener) t = t.slice(opener.length).replace(/^[\s,.:;!—–-]+/, "");
  t = t
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .join(" ")
    .replace(/[.,;:!?]+$/, "");
  return t && !looksLikeRefusal(t) ? t : "";
}

/** The title form, stored in the cache and shown as is on the phone and the sidebar. At most 30 characters. */
export function normalizeName(input: string): string {
  const cleaned = input
    // `/⚡🔄+` would corrupt window names, and `·` parts the repo from the name in a macOS banner. The
    // rest become spaces so `slugify` splits there instead of gluing words. A hyphen is kept on purpose.
    .replace(/[\x00-\x1f·⚡🔄+/\\:_—–]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= 30) return cleaned;
  const cut = cleaned.slice(0, 30);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace >= 15 ? cut.slice(0, lastSpace) : cut).trim();
}

/** The slug form shown on tmux windows. Every window-name write must use it: `reverseNameMap` keys on it. */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .split(/\s+/)
    .map((w) => ABBREV[w] ?? w)
    .join("-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  // Keep a trailing number (the " 2" that tells two sessions apart) through the cut, or two long names
  // get the same slug.
  const num = slug.length > 24 ? slug.match(/-(\d+)$/)?.[1] : undefined;
  if (num) return `${slug.slice(0, 23 - num.length).replace(/-+$/, "")}-${num}`;
  return slug.slice(0, 24).replace(/-+$/, "");
}

const CACHE_PATH = `${PATHS.dir}/names.json`;

/** "Implement the following plan: # Plan: Claude0 UI Improvements ## Context..." → "Claude0 UI Improvements" */
function extractPlanTitle(prompt: string): string {
  if (!prompt) return "";

  const match = prompt.match(/(?:^|\n)# +(.+)/);
  if (!match) return "";

  let title = match[1]!.trim();

  const metaHeadings = ["phase executor prompt", "implementation plan generator"];
  if (metaHeadings.some((m) => title.toLowerCase().includes(m))) return "";

  title = title.replace(/^(?:Plan|Fix|Feature|Refactor):\s*/i, "");

  // "(4 Changes)"
  title = title.replace(/\s*\(\d+\s+\w+\)\s*$/, "");
  title = title.replace(/\s+Plan\s*$/i, "");

  return title.trim();
}

/** The assistant replies matter: for a meta prompt ("grill me on this plan") they alone name the subject. */
interface NamingContext {
  firstPrompt: string;
  branch?: string;
  lastPrompt?: string;
  firstAssistant?: string;
  lastAssistant?: string;
  /** From the middle of the transcript: often the only place the subject appears when the first and
   *  last prompts are meta ("begin the task"). */
  middlePrompts?: string[];
  /** "Primary Request and Intent" from the latest compaction summary: the best statement of the subject
   *  when the first prompt is a bare ticket ID or a slash command. */
  compactIntent?: string;
  /** Passed on drift renames, so a name that still fits is kept instead of derived again from the latest messages. */
  currentName?: string;
  /** Names of other sessions in the repo. Without them, sessions that each cover one PR of a long
   *  migration all get the migration's name. */
  siblingNames?: string[];
  /** Only labels the failure log line. */
  sessionId?: string;
  /** Per draw. 15s by default, because the monitor exits 20s after it starts. */
  timeoutMs?: number;
}

export function buildNamingPrompt(ctx: NamingContext): string {
  const { firstPrompt, branch, lastPrompt, firstAssistant, lastAssistant, compactIntent, currentName } = ctx;
  const contextParts: string[] = [];
  // Always include firstPrompt: from a vague follow-up alone ("IDK, go check that") the model invents a name.
  const planTitle = extractPlanTitle(firstPrompt || "");
  if (planTitle) contextParts.push(`Plan title: "${planTitle}"`);
  if (branch) {
    // Listed early: a ticket branch's slug is the most reliable statement of the subject.
    const branchContext = branch.replace(new RegExp(`^${TICKET_ID_SOURCE}-?`, "i"), "");
    if (branchContext && branchContext !== "main" && branchContext !== "master") {
      contextParts.push(`Branch: "${branchContext}"`);
    }
  }
  if (compactIntent) contextParts.push(`Session intent (from an in-session summary): "${compactIntent}"`);
  if (firstPrompt) contextParts.push(`First user message: "${firstPrompt.slice(0, 300)}"`);
  if (firstAssistant) contextParts.push(`First assistant reply: "${firstAssistant.slice(0, 300)}"`);
  for (const m of ctx.middlePrompts ?? []) {
    contextParts.push(`Mid-session user message: "${m}"`);
  }
  if (lastPrompt && lastPrompt !== firstPrompt) {
    contextParts.push(`Most recent user message: "${lastPrompt.slice(0, 300)}"`);
  }
  if (lastAssistant && lastAssistant !== firstAssistant) {
    contextParts.push(`Most recent assistant reply: "${lastAssistant.slice(0, 300)}"`);
  }
  if (currentName) contextParts.push(`Current name: "${currentName}"`);
  const siblings = (ctx.siblingNames ?? []).filter((n) => n && n !== currentName).slice(0, 8);
  if (siblings.length > 0) {
    contextParts.push(`Other sessions in this repo are already named: ${siblings.map((n) => `"${n}"`).join(", ")}`);
  }

  return `Name this session in Title Case, plain English words. It may be any kind of task (coding or not) — always produce a name from the content; never introduce yourself or explain. Prefer 2-3 words; up to 4 when the subject needs them (it labels a narrow tmux tab). Drop filler words (the, a, for, with, to).

Name the session's OVERALL subject — the specific feature, system, or deliverable being worked on. When the conversation spans several topics or phases, name the umbrella goal that explains most of it — never a single sub-fix, side thread, or detour, however recent or vivid, and never the first small question if the session outgrew it. The session intent and branch name, when present, usually state the deliverable — trust them over recent messages; if they disagree with each other, prefer the session intent (a worktree branch can be left over from different work). The most recent messages show the current step; use them to identify the subject, never as the name itself. Delivery-phase activity (PR review, triage, merging, closing tickets, cleanup) is never the subject — name the thing being delivered. Name the whole change, not one of its properties or one step inside it, and keep the word that makes the work distinctive rather than the repo's general subject ("Web Push", not "Notifications"). Only if that name would be a bare label for a long-running project that many other sessions share, add one word for the part this session covered. When the session covers several unrelated topics, name the one that takes up most of it. Never name the interaction style alone: for "review/plan/grill/debug X", name X. Never use a ticket ID (TF-123, ENG-45) as the name — name what the ticket is about. Avoid words generic enough to fit any session (Analytics, Cleanup, Config, Optimization, Task) unless paired with the specific subject. Ignore meta text about continuing or compacting a previous conversation. Focus on the GOAL, not file paths or locations. Do NOT use kebab-case, do NOT abbreviate.

If a current name is given and it still matches the overall subject, reply with it UNCHANGED — rename only when the session's subject itself has changed.

If other sessions in the repo are listed, your name must not be confusable with them: when the name you would give fits one of those sessions equally well, name instead the specific part this session worked on.

Good: Fix Auth, Dark Mode Toggle, Provider Sync, iCloud Photos, Employment Verification
Bad: fix-auth, TF-245 Cleanup, Analytics, Grill Plan, Plan Review, "I'm Claude Code..."

Reply with ONLY the name, nothing else.

${contextParts.join("\n")}`;
}

/** The same context gives different names on long multi-topic sessions, so a single draw is a coin
 *  flip. Draws run at once, so the wait stays that of one call. */
const NAME_SAMPLES = 3;

function nameWords(name: string): Set<string> {
  return new Set(name.toLowerCase().split(/\s+/).filter(Boolean));
}

/** The candidate whose words overlap most with the others (summed Jaccard): the shared subject
 *  survives, one draw's odd word doesn't. Ties go to the earlier draw. */
export function pickConsensusName(candidates: string[]): string {
  const names = candidates.filter(Boolean);
  if (names.length <= 1) return names[0] ?? "";
  const sets = names.map(nameWords);
  let bestIdx = 0;
  let bestScore = -1;
  for (const [i, a] of sets.entries()) {
    let score = 0;
    for (const [j, b] of sets.entries()) {
      if (i === j) continue;
      let shared = 0;
      for (const w of a) if (b.has(w)) shared++;
      const union = a.size + b.size - shared;
      score += union > 0 ? shared / union : 0;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return names[bestIdx]!;
}

/** "" on failure or refusal. */
export async function generateAIName(ctx: NamingContext): Promise<string> {
  if (!ctx.firstPrompt && !ctx.lastPrompt) return "";
  const draws = await Promise.all(Array.from({ length: NAME_SAMPLES }, () => generateOneName(ctx)));
  const name = pickConsensusName(draws.map((d) => d.name));
  if (!name) await logNamingFailure(`${ctx.sessionId ?? "?"} ${draws.map((d) => `[${d.failure}]`).join(" ")}`);
  return name;
}

const NAMING_LOG = `${PATHS.dir}/naming.log`;
const NAMING_LOG_MAX = 256 * 1024;

/** A file, not stderr: tmux discards the stderr of the monitor's `#()` job. */
async function logNamingFailure(line: string): Promise<void> {
  try {
    const { appendFile, rename, stat } = await import("fs/promises");
    const size = await stat(NAMING_LOG).then(
      (s) => s.size,
      (err: unknown) => {
        traceCatch(err);
        return 0;
      },
    );
    if (size > NAMING_LOG_MAX) await rename(NAMING_LOG, `${NAMING_LOG}.1`);
    await appendFile(NAMING_LOG, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
  } catch (err) {
    traceCatch(err);
  }
}

/** The Claude CLI prints some errors to stdout with exit 0. Phrases, never single words: "credit" is also a
 *  real session subject ("YC Credits Audit"). */
export function looksLikeCliError(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return lower.startsWith("api error") || lower.includes("credit balance");
}

const clip = (s: string) => JSON.stringify(s.trim().replace(/\s+/g, " ").slice(0, 200));

async function generateOneName(ctx: NamingContext): Promise<{ name: string; failure?: string }> {
  const run = await claudePrint({ input: buildNamingPrompt(ctx), timeoutMs: ctx.timeoutMs ?? 15_000 });
  if ("error" in run) return { name: "", failure: run.error };
  if (looksLikeCliError(run.text)) return { name: "", failure: `error output ${clip(run.text)}` };
  const usable = looksLikeRefusal(run.text) ? salvageName(run.text) : run.text;
  if (!usable) return { name: "", failure: `refusal ${clip(run.text)}` };
  const name = normalizeName(usable);
  return name ? { name } : { name: "", failure: `empty after normalize ${clip(run.text)}` };
}

/** Null for any other version: the cache starts fresh and names are generated again. */
export function parseNameCache(text: string): NameCache | null {
  const parsed = parseJson(text);
  const names = isRecord(parsed) && parsed.version === 6 ? recordOf(parsed.names, "string") : undefined;
  return isRecord(parsed) && names
    ? { version: 6, names, sources: recordOf(parsed.sources, "string") ?? {}, sizes: recordOf(parsed.sizes, "number") }
    : null;
}

const emptyNameCache = (): NameCache => ({ version: 6, names: {}, sources: {} });

/** A copy to read. A change goes through `updateNameCache`, never back from this copy. */
export async function loadNameCache(): Promise<NameCache> {
  try {
    const cache = parseNameCache(await Bun.file(CACHE_PATH).text());
    if (cache) return cache;
  } catch (err) {
    traceCatch(err);
  }
  return emptyNameCache();
}

/**
 * The only way to write `names.json`. `change` edits the cache as it is on disk now and returns
 * whether to save it. Null when the update failed: a file that couldn't be read is left alone,
 * never replaced by an empty one.
 */
export function updateNameCache(change: (cache: NameCache) => boolean): NameCache | null {
  try {
    return updateFile(CACHE_PATH, (text) => {
      const cache = (text === null ? null : parseNameCache(text)) ?? emptyNameCache();
      return { save: change(cache) ? JSON.stringify(cache, null, 2) : null, result: cache };
    });
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

export interface NewName {
  sessionId: string;
  name: string;
  /** The prompt it was generated from: the drift check's baseline. */
  source: string;
  /** Transcript size at naming time (`shouldRebaseline`). */
  bytes: number;
}

/** Returns the saved cache, null when it couldn't be saved. */
export async function saveNames(named: NewName[], projectsDir: string): Promise<NameCache | null> {
  const large = Object.keys((await loadNameCache()).names).length > PRUNE_ABOVE;
  const live = large ? await transcriptIds(projectsDir) : null;
  return updateNameCache((cache) => {
    const sizes = (cache.sizes ??= {});
    for (const { sessionId, name, source, bytes } of named) {
      cache.names[sessionId] = name;
      cache.sources[sessionId] = source;
      sizes[sessionId] = bytes;
    }
    if (live) pruneNameCache(cache, live);
    return true;
  });
}

/** Drops sessions whose transcript Claude's retention has deleted. True when anything was removed. */
export function pruneNameCache(cache: NameCache, liveSessionIds: Set<string>): boolean {
  let pruned = false;
  for (const id of Object.keys(cache.names)) {
    if (liveSessionIds.has(id)) continue;
    delete cache.names[id];
    delete cache.sources[id];
    if (cache.sizes) delete cache.sizes[id];
    pruned = true;
  }
  return pruned;
}

/** For fewer names, scanning every project dir isn't worth it. */
const PRUNE_ABOVE = 500;

/** Null when the scan fails, so a partial list never prunes. */
async function transcriptIds(projectsDir: string): Promise<Set<string> | null> {
  try {
    const ids = new Set<string>();
    for await (const p of new Bun.Glob("*/*.jsonl").scan({ cwd: projectsDir })) {
      ids.add(p.slice(p.lastIndexOf("/") + 1, -".jsonl".length));
    }
    return ids;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** Each session's position in the order sessions were first named: JSON keeps insertion order, and a rename assigns in place. */
export function nameOrder(cache: NameCache): Map<string, number> {
  return new Map(Object.keys(cache.names).map((id, i) => [id, i]));
}

/**
 * Give a fork its parent's name, so it reads as "<name> 2" from its first tick. `signal` is the
 * fork's latest prompt now, copied from the parent, so its first own prompt triggers a rename.
 * The size of 1 withholds the anchor from that rename: shown the parent's name, which still fits,
 * the namer would keep it.
 */
export function inheritName(cache: NameCache, parentId: string, forkId: string, signal: string): boolean {
  const name = cache.names[parentId];
  if (!name || cache.names[forkId]) return false;
  cache.names[forkId] = name;
  cache.sources[forkId] = signal || cache.sources[parentId] || "";
  (cache.sizes ??= {})[forkId] = 1;
  return true;
}

/** "" until the session is named. */
export function getSessionName(sessionId: string, cache: NameCache): string {
  return cache.names[sessionId] || "";
}
