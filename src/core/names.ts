import { homedir } from "os";
import { TICKET_ID_SOURCE } from "./git";
import { isRecord, parseJson, recordOf } from "./parse";
import { traceCatch } from "./debug";
import { PATHS } from "./config";
import { takeLock, updateFile } from "./shared-file";

/** Resolve the full path to `claude` CLI, searching common install locations beyond PATH. */
export function resolveClaudePath(): string {
  const found = Bun.which("claude");
  if (found) return found;
  // tmux #() inherits a limited PATH — check common install locations
  const home = homedir();
  const candidates = [`${home}/.local/bin`, `${home}/.claude/bin`, "/usr/local/bin"];
  for (const dir of candidates) {
    const path = Bun.which("claude", { PATH: dir });
    if (path) return path;
  }
  return "claude"; // fallback — will fail at spawn
}

const CLAUDE_PATH = resolveClaudePath();

/** Per-draw budget for the bridge's naming loop, which nothing awaits. */
export const BACKGROUND_NAMING_TIMEOUT_MS = 60_000;

/** One process names at a time, so the monitor and the bridge don't both pay for the same session. Null: another is naming. */
export const takeNamingLock = (): (() => void) | null => takeLock("naming");

// ---------------------------------------------------------------------------
// Naming skip/cooldown — shared by the monitor and the bridge so a failed or
// fresh generation backs off across processes. One marker file per sessionId
// (mtime = when the cooldown started), per the concurrent-writers convention —
// a shared JSON map would let one process's stale copy clobber the other's
// just-set cooldown and defeat the drift-thrash guard.
// ---------------------------------------------------------------------------

const NAMING_SKIP_DIR = `${PATHS.dir}/naming-skip`;
const NAMING_SKIP_TTL = 5 * 60_000; // renames: the drift-thrash guard
// A failed attempt on a NEVER-named session is usually "transcript not ready yet"
// (fresh /compact or /clear) — there's no name to churn, so back off briefly
// instead of leaving the session unnamed for the full rename cooldown.
const NAMING_RETRY_UNNAMED = 60_000;

/** Cooldown start age (ms) per sessionId; expired marker files are unlinked as seen. */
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

/** True while a session's cooldown blocks another attempt: named sessions back off
 *  the full rename TTL; never-named ones retry after NAMING_RETRY_UNNAMED. */
export function inNamingCooldown(skips: Map<string, number>, sessionId: string, cache: NameCache): boolean {
  const elapsed = skips.get(sessionId);
  if (elapsed === undefined) return false;
  return elapsed < (cache.names[sessionId] ? NAMING_SKIP_TTL : NAMING_RETRY_UNNAMED);
}

/** Start (or restart) a session's naming cooldown. */
export async function setNamingSkip(sessionId: string): Promise<void> {
  try {
    await Bun.write(`${NAMING_SKIP_DIR}/${sessionId}`, ""); // creates the dir
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * True when a session needs a fresh AI name: unnamed, or the freshest convo
 * signal (lastPrompt > summary) diverges from the source the current name was
 * generated off of. lastPrompt matters because Claude doesn't always update
 * its summary after /rewind or topic shifts.
 */
export function needsNaming(cache: NameCache, sessionId: string, currentSignal: string): boolean {
  if (!cache.names[sessionId]) return true;
  return !!currentSignal && currentSignal !== (cache.sources[sessionId] || "");
}

export interface NameCache {
  version: 6;
  names: Record<string, string>; // sessionId → AI-generated name (human-readable, e.g. "Fix Auth")
  sources: Record<string, string>; // sessionId → summary/prompt used for naming
  /** sessionId → transcript bytes when the name was written. Drives the
   *  re-baseline rule (see `shouldRebaseline`); absent for pre-existing entries,
   *  which simply keep their anchor until their next rename records a size. */
  sizes?: Record<string, number>;
}

/** A session that has more than doubled since it was named has usually outgrown
 *  that name — an opening bug question that became a page redesign. Renames pass
 *  the current name as a stability anchor, and the anchor is strong enough that a
 *  stale name never self-corrects; past this growth factor we drop it and let the
 *  namer re-derive the subject from scratch. */
const REBASELINE_GROWTH = 2;

/** True when the anchor should be withheld so the name is re-derived from scratch. */
export function shouldRebaseline(cache: NameCache, sessionId: string, transcriptBytes: number): boolean {
  const prior = cache.sizes?.[sessionId];
  if (!prior || transcriptBytes <= 0) return false; // unknown baseline — keep the anchor
  return transcriptBytes >= prior * REBASELINE_GROWTH;
}

/**
 * Deterministic abbreviation map applied ONLY by `slugify` (tmux width). Keys are
 * lowercase whole words; both long and short forms map to the compact form so an AI
 * name and a hand-typed one collapse the same way. Best-effort — words outside the
 * map pass through full, and `slugify`'s 24-char cap is the hard width backstop.
 */
export const ABBREV: Record<string, string> = {
  implement: "impl",
  implementation: "impl",
  impl: "impl",
  configuration: "cfg",
  config: "cfg",
  cfg: "cfg",
  authentication: "auth",
  auth: "auth",
  performance: "perf",
  perf: "perf",
  refactoring: "refactor",
  refactor: "refactor",
  database: "db",
  db: "db",
  // Domain nouns that actually recur in real session names and dominate tab width.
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
  deploy: "deploy",
  development: "dev",
  dev: "dev",
  environment: "env",
  env: "env",
  infrastructure: "infra",
  infra: "infra",
  documentation: "docs",
  docs: "docs",
  generation: "gen",
  gen: "gen",
};

/**
 * Conversational refusals/meta-replies the namer echoes when the source prompt is a
 * refusal or a vague follow-up ("I can't help…", "This doesn't appear…"). As a name
 * they read as broken UI, so we reject them and leave the window unnamed until a real
 * signal lands. Matched as case-insensitive prefixes of the raw model output.
 */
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
  // First-person openers — a real name is a terse noun/verb phrase ("Fix Auth"),
  // never a sentence. Catches self-introductions the namer emits when the source is
  // a non-coding task ("I'm Claude Code, designed for…").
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

// Conversational openers that often PRECEDE a real name ("Sure — Dark Mode") —
// refusal-shaped, but worth stripping and salvaging what follows.
const OPENER_PREFIXES = ["here's", "here is", "sure", "certainly", "of course", "well,", "actually"];

// Substrings that only appear when the model answered conversationally, not as a name.
// "claude code" is NOT here: claude0 manages Claude Code, so sessions about it are
// legitimately named after it ("Claude Code Health Check"). Self-introductions are
// caught by the "i'm claude" entry and the first-person prefixes above.
const NOT_A_NAME_SUBSTRINGS = ["as an ai", "language model", "ai assistant", "i'm claude", "i am claude"];

// A name ending in one of these is a clipped sentence ("Need PR details to").
// "this"/"that" are deliberately absent — they end real names ("Chat About This")
// far more often than they signal a clipped sentence.
const DANGLING_LAST_WORDS = new Set(["to", "an", "a", "the", "of", "for", "with", "and", "or", "on", "in", "by", "from", "is", "are"]);

/** Prefix match on a word boundary: "sure thing" matches "sure", "Surefire" doesn't. */
function matchesPrefix(lower: string, p: string): boolean {
  if (!lower.startsWith(p)) return false;
  const next = lower[p.length];
  return next === undefined || /[\s,.:;!?'—–-]/.test(next);
}

/** True if the model output reads as a refusal/meta-reply rather than a session name. */
export function looksLikeRefusal(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (HARD_REFUSAL_PREFIXES.some((p) => matchesPrefix(lower, p))) return true;
  if (OPENER_PREFIXES.some((p) => matchesPrefix(lower, p))) return true;
  if (NOT_A_NAME_SUBSTRINGS.some((s) => lower.includes(s))) return true;
  // A name is 1-4 words with no sentence punctuation; a comma or >4 words is a ramble.
  if (lower.includes(",") || lower.split(/\s+/).filter(Boolean).length > 4) return true;
  // A trailing filler word means a truncated sentence, not a name ("Need PR
  // details to", "I don't see an") — real names never end mid-phrase.
  const words = lower
    .replace(/[.,;:!?]+$/, "")
    .split(/\s+/)
    .filter(Boolean);
  if (DANGLING_LAST_WORDS.has(words[words.length - 1] ?? "")) return true;
  return false;
}

/**
 * Try to recover a usable name from refusal-shaped output instead of discarding it
 * ("Sure — Dark Mode Toggle" → "Dark Mode Toggle"): strip one conversational OPENER
 * (never a hard refusal — those contain no name), clamp to the first 4 words, drop
 * trailing sentence punctuation. Returns "" when the remainder still reads as a
 * refusal — a rejected name costs "unnamed for 5 minutes", so salvage tries first.
 */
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

/**
 * Normalize a name to the human-readable shape stored in the cache and shown on the
 * phone/TUI verbatim: trim, collapse internal whitespace to single spaces, strip
 * control chars and the window separators (`/`/`⚡`/`🔄`/`+`) that would corrupt the
 * tmux format even after slugify, but KEEP spaces and casing. Capped at 30 chars.
 */
export function normalizeName(input: string): string {
  const cleaned = input
    // Control chars, window separators (`/·⚡🔄+` — `·` is the retired separator,
    // still stripped), and word-joining punctuation (`\ : _ — –`) → space, so
    // slugify splits on them instead of gluing words
    // ("clarification—the" → "clarification the", not "clarificationthe"). Hyphen
    // is intentionally kept (kebab-friendly).
    .replace(/[\x00-\x1f·⚡🔄+/\\:_—–]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= 30) return cleaned;
  // Trim at a word boundary so the stored name never ends mid-word ("…to be a so").
  const cut = cleaned.slice(0, 30);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace >= 15 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Slugify a human-readable name to the kebab slug shown on tmux windows: lowercase,
 * abbreviate each word via `ABBREV`, join with `-`, strip remaining non-`[a-z0-9-]`,
 * collapse/trim dashes, and truncate to 24 chars (no trailing dash). Applied at every
 * window-name write; `reverseNameMap` keys on this so the round-trip resolves.
 */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .split(/\s+/)
    .map((w) => ABBREV[w] ?? w)
    .join("-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  // A trailing number (the " 2" disambiguation suffix) must survive the width cut, or
  // two colliding long names land on identical window slugs.
  const num = slug.length > 24 ? slug.match(/-(\d+)$/)?.[1] : undefined;
  if (num) return `${slug.slice(0, 23 - num.length).replace(/-+$/, "")}-${num}`;
  return slug.slice(0, 24).replace(/-+$/, "");
}

const CACHE_PATH = `${PATHS.dir}/names.json`;

/**
 * Extract a meaningful title from structured prompts like:
 * "Implement the following plan: # Plan: Claude0 UI Improvements ## Context..."
 * → "Claude0 UI Improvements"
 */
function extractPlanTitle(prompt: string): string {
  if (!prompt) return "";

  // Find first # heading (not ## or deeper)
  const match = prompt.match(/(?:^|\n)# +(.+)/);
  if (!match) return "";

  let title = match[1]!.trim();

  // Skip meta headings
  const metaHeadings = ["phase executor prompt", "implementation plan generator"];
  if (metaHeadings.some((m) => title.toLowerCase().includes(m))) return "";

  // Strip category prefixes: "Plan: Title" → "Title"
  title = title.replace(/^(?:Plan|Fix|Feature|Refactor):\s*/i, "");

  // Strip trailing noise: "(4 Changes)", trailing "Plan"
  title = title.replace(/\s*\(\d+\s+\w+\)\s*$/, "");
  title = title.replace(/\s+Plan\s*$/i, "");

  return title.trim();
}

/** Conversation signals fed to the namer. Assistant replies are optional but matter:
 *  for meta-prompts ("grill me on this plan") the assistant's reply is the only place
 *  the actual subject of the work appears. */
export interface NamingContext {
  firstPrompt: string;
  summary?: string;
  branch?: string;
  lastPrompt?: string;
  firstAssistant?: string;
  lastAssistant?: string;
  /** User messages sampled from the middle of the transcript — often the only
   *  place the actual subject appears when first/last are meta ("begin the task"). */
  middlePrompts?: string[];
  /** "Primary Request and Intent" from the latest compaction summary — the best
   *  global-subject statement for long sessions whose first prompt is a bare
   *  ticket ID or slash-command boilerplate. */
  compactIntent?: string;
  /** Existing cached name, passed on drift renames so a still-accurate name is
   *  kept instead of being re-derived from (and biased toward) the current tail. */
  currentName?: string;
  /** Names already given to other sessions in the same repo. A name is a list
   *  label, so it only works if it is distinguishable from its neighbours — without
   *  these, sessions covering one PR of a long migration all land on the migration's
   *  own name and become indistinguishable in the list. */
  siblingNames?: string[];
  /** Only labels the failure log line. */
  sessionId?: string;
  /** Bounds the subprocess — keep it low (15s default) for the background monitor so a
   *  hung `claude -p` can't stall its poll loop; the interactive TUI rename passes a
   *  longer budget so a cold haiku start resolves in one attempt. */
  timeoutMs?: number;
}

/** Assemble the `claude -p` naming prompt from the conversation signals. */
export function buildNamingPrompt(ctx: NamingContext): string {
  const { firstPrompt, summary, branch, lastPrompt, firstAssistant, lastAssistant, compactIntent, currentName } = ctx;
  const contextParts: string[] = [];
  // Always anchor on firstPrompt — it's the most reliable signal of intent.
  // Dropping it when summary/lastPrompt exist caused hallucinated names from
  // vague follow-ups like "IDK, go check that".
  const planTitle = extractPlanTitle(firstPrompt || "");
  if (planTitle) contextParts.push(`Plan title: "${planTitle}"`);
  if (branch) {
    // Strip ticket prefix (e.g. "ENG-2687-") for naming context. Listed early:
    // ticket-branch slugs state the deliverable verbatim and are the single most
    // reliable subject carrier in real transcripts.
    const branchContext = branch.replace(new RegExp(`^${TICKET_ID_SOURCE}-?`, "i"), "");
    if (branchContext && branchContext !== "main" && branchContext !== "master") {
      contextParts.push(`Branch: "${branchContext}"`);
    }
  }
  if (compactIntent) contextParts.push(`Session intent (from an in-session summary): "${compactIntent}"`);
  if (firstPrompt) contextParts.push(`First user message: "${firstPrompt.slice(0, 300)}"`);
  if (firstAssistant) contextParts.push(`First assistant reply: "${firstAssistant.slice(0, 300)}"`);
  const usefulSummary = summary && summary !== firstPrompt ? summary : "";
  if (usefulSummary) contextParts.push(`Summary: "${usefulSummary}"`);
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

/**
 * How many candidates to draw per naming. The same context re-run gives materially
 * different names on long multi-topic sessions ("Contact Self-Heal Flow" vs "SNS
 * Restructure" vs a refusal), so one draw is a coin flip on exactly the sessions
 * that are hardest to name. Draws run concurrently — wall time stays one call.
 */
const NAME_SAMPLES = 3;

/** Word set of a name, for candidate agreement scoring. */
function nameWords(name: string): Set<string> {
  return new Set(name.toLowerCase().split(/\s+/).filter(Boolean));
}

/**
 * Pick the candidate the others most agree with (highest summed Jaccard overlap):
 * the shared subject survives across draws while each draw's idiosyncratic word
 * does not, so the medoid is the consensus name. Ties go to the earlier draw.
 */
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

/**
 * AI-powered name generation using `claude -p`. Returns a normalized Title-Case name
 * or empty string on failure/refusal. Draws `NAME_SAMPLES` candidates and returns the
 * one the others agree with most.
 */
export async function generateAIName(ctx: NamingContext): Promise<string> {
  const { firstPrompt, summary, lastPrompt } = ctx;
  if (!firstPrompt && !summary && !lastPrompt) return "";
  const draws = await Promise.all(Array.from({ length: NAME_SAMPLES }, () => generateOneName(ctx)));
  const name = pickConsensusName(draws.map((d) => d.name));
  if (!name) await logNamingFailure(`${ctx.sessionId ?? "?"} ${draws.map((d) => `[${d.failure}]`).join(" ")}`);
  return name;
}

const NAMING_LOG = `${PATHS.dir}/naming.log`;
const NAMING_LOG_MAX = 256 * 1024;

/** A file, not stderr: the monitor's tmux `#()` stderr is discarded. Rotates to `.1`
 *  past NAMING_LOG_MAX. */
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

/** Claude CLI error text printed to stdout with exit 0. Phrases, never single words —
 *  "credit" or "error" alone is also a real session subject ("YC Credits Audit"). */
export function looksLikeCliError(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return lower.startsWith("api error") || lower.includes("credit balance");
}

const clip = (s: string) => JSON.stringify(s.trim().replace(/\s+/g, " ").slice(0, 200));

/** One `claude -p` draw: a name, or why there isn't one. */
async function generateOneName(ctx: NamingContext): Promise<{ name: string; failure?: string }> {
  const { timeoutMs = 15_000 } = ctx;
  try {
    const namePrompt = buildNamingPrompt(ctx);
    // No tools, MCP servers or skills: given tools, haiku tried to read files the prompt
    // mentioned ("I need permission to read the handoff file…") instead of naming.
    const proc = Bun.spawn(
      [CLAUDE_PATH, "-p", "--model", "haiku", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--disable-slash-commands"],
      {
        stdin: new Response(namePrompt),
        stdout: "pipe",
        stderr: "pipe",
        // Neutral cwd: `claude -p` loads workspace context from its working directory,
        // and inheriting the caller's cwd biased names toward the CALLER'S repo — four
        // unrelated sessions once named after the directory the generator ran from.
        cwd: homedir(),
        // CLAUDECODE=1 ensures cc_entrypoint=cli billing (Max subscription).
        env: { ...process.env, TMUX: "", TMUX_PANE: "", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" },
      },
    );
    // The kill alone doesn't bound this: a child of `claude -p` can outlive it with the pipes
    // open, and the caller holds the naming lock, so a draw that never returned would end naming.
    let killTimer: Timer | undefined;
    const timeout = new Promise<null>((resolve) => {
      killTimer = setTimeout(() => {
        proc.kill();
        resolve(null);
      }, timeoutMs);
    });
    const done = await Promise.race([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
      timeout,
    ]);
    clearTimeout(killTimer);
    if (!done) return { name: "", failure: `timeout ${timeoutMs}ms` };
    const [result, stderr] = done;
    if (proc.exitCode !== 0) return { name: "", failure: `exit ${proc.exitCode} ${clip(stderr || result)}` };
    if (looksLikeCliError(result)) return { name: "", failure: `error output ${clip(result)}` };
    // Refusal-shaped output: try to salvage a name from it before giving up —
    // rejection leaves the session unnamed for the whole skip cooldown.
    const usable = looksLikeRefusal(result) ? salvageName(result) : result.trim();
    if (!usable) return { name: "", failure: `refusal ${clip(result)}` };
    const name = normalizeName(usable);
    return name ? { name } : { name: "", failure: `empty after normalize ${clip(result)}` };
  } catch (e) {
    traceCatch(e);
    return { name: "", failure: `spawn ${clip(String(e))}` };
  }
}

/** `names.json`; null for any other version, which starts fresh (names regenerate on the next monitor/bridge cycle). */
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
    // No cache or malformed
  }
  return emptyNameCache();
}

/**
 * Change `names.json`: the only way to write it. `change` edits the cache as it is on disk now
 * and returns whether to save it. Returns that cache, or null when the update failed: a file
 * that couldn't be read is left alone, never replaced by an empty one.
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

/** A generated name, with what later ticks compare against to decide on a rename. */
export interface NewName {
  sessionId: string;
  name: string;
  /** The prompt or summary it was generated from: the drift check's baseline. */
  source: string;
  /** Transcript size at naming time (`shouldRebaseline`). */
  bytes: number;
}

/** Save freshly generated names, pruning a large cache of sessions whose transcripts are gone. Returns the saved cache, null when it couldn't be saved. */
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

/**
 * Drop cache entries whose session no longer exists on disk (transcripts age out on
 * Claude's retention). Returns true when anything was removed.
 */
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

/** Prune past this many names: the scan of every project dir isn't worth it for fewer. */
const PRUNE_ABOVE = 500;

/** Every session id with a transcript on disk; null when the scan fails, so a partial list never prunes. */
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

/**
 * Naming order: each session's position in `cache.names`, which is the order sessions
 * were first named — JSON keeps string-key insertion order, and renames assign in place.
 * Feeds `disambiguateNames` so the earliest-named of a colliding group keeps the base name.
 */
export function nameOrder(cache: NameCache): Map<string, number> {
  return new Map(Object.keys(cache.names).map((id, i) => [id, i]));
}

/**
 * Give a fork its parent's name, so it collides and reads as "<name> 2" from its first
 * tick instead of sitting unnamed. `signal` is the fork's current naming signal (its
 * copied transcript's last prompt), so drift renames it on its first prompt of its own.
 * The size baseline of 1 forces `shouldRebaseline` on that rename: the inherited name
 * must not be passed as the stability anchor, or the namer — told to keep a current name
 * that still fits, which a fork's shared subject does — would keep the parent's name.
 * No-op (false) when the parent is unnamed or the fork already has a name.
 */
export function inheritName(cache: NameCache, parentId: string, forkId: string, signal: string): boolean {
  const name = cache.names[parentId];
  if (!name || cache.names[forkId]) return false;
  cache.names[forkId] = name;
  cache.sources[forkId] = signal || cache.sources[parentId] || "";
  (cache.sizes ??= {})[forkId] = 1;
  return true;
}

/**
 * Get the AI-generated session name from the cache.
 * Returns empty string if unset (window stays "{repo}" until naming completes).
 */
export function getSessionName(sessionId: string, cache: NameCache): string {
  return cache.names[sessionId] || "";
}
