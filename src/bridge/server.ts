/**
 * Claude0 Bridge — a thin HTTP/SSE transport over the headless `core/` API
 * so an iPhone (over Tailscale) can see sessions, read transcripts, approve tools,
 * answer questions, and send messages. Adds NO Claude-wrapping logic: every route
 * delegates to an existing `core/` function. Headless like `monitor.ts` — imports
 * `core/*` only.
 *
 * Security posture: bind fail-closed (loopback / tailnet only), and no token —
 * `request-guard.ts` admits the bind address and the node owner's tailnet identity,
 * same-origin only (ADR 33). `/decision`, `/message`, `/answer`, `/config`, `/dialog`,
 * `/shell` are remote-code-execution by design (`/config` is allowlist-clamped).
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  rmSync,
  openSync,
  closeSync,
  unlinkSync,
  mkdirSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { relative, resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { discoverSessions, readNamingExtras } from "../core/sessions";
import {
  getTranscript,
  getSubagentTranscript,
  listSubagents,
  pendingToolFields,
  transcriptRevAt,
  sendMessage,
  userEnqueueAfter,
  rememberQueuedSend,
  transcriptMark,
  answerSessionQuestion,
  clarifySessionQuestion,
  createSession,
  restoreState,
  restoreSession,
  forkSession,
  rewindSession,
  archiveSession,
  interruptSession,
  clearPaneInput,
  resolveSessionPane,
  readPaneStatusline,
  contextWindow,
  decideSessionApproval,
  setSessionModelEffort,
  liveDialog,
  promptIsFor,
  answerDialog,
  isModelArg,
  isEffortArg,
  pendingScriptsFor,
  macDraft,
  type SendResult,
} from "../core/session-api";
import { nativeStatus, parkedJobSessions } from "../core/session-state";
import { pendingScriptsAt, backgroundLead, screenTotal, withScreenTotals } from "../core/background-tasks";
import { isValidSessionId, resolveTranscriptPath, resolveTranscriptPaths } from "../core/last-turn";
import { readTranscriptImage } from "../core/transcript-image";
import { autoCompactWindow } from "../core/auto-compact";
import { homedir } from "os";
import { discoverRepos, getBaseRepoPath, shortHead } from "../core/git";
import { recentRepos } from "../core/recent-repos";
import { listSlashCommands } from "../core/skills";
import {
  buildContext,
  cleanDictation,
  forgetCorrections,
  keepDictationAudio,
  learnFromOutcome,
  logDictationOutcome,
  logDictationTake,
  openaiKey,
  readLearned,
  rememberDictation,
  takeDictation,
  transcribe,
  type DictationContext,
} from "../core/dictation";
import { readPersonalVocab, refreshVocabIfStale } from "../core/dictation-vocab";
import { repoRootForSession, safeRepoPath, fileDiff, rangeDiff, branchChanges } from "../core/repo-files";
import { scanSessionPrs, sessionPullRequests, type PrLookups, type PrScan } from "../core/session-prs";
import { branchPullRequest, pullRequestInRepo, repoSlug } from "../core/pull-request";
import { recoverWorktreeTranscript } from "../core/recover";
import { DEFAULT_CONFIG, loadConfig, PATHS } from "../core/config";
import { saveUploadedBytes, saveUploadedFile } from "../core/uploads";
import { pruneReports, readReport, reportImage } from "../core/report-images";
import { exchanges } from "./public/exchanges.js";
import { reportReply } from "./public/report-parts.js";
import { CAUGHT_BATCH_CAP, CAUGHT_FIELD_CAPS, CLIENT_ERROR_FIELD_CAPS, CLIENT_ERROR_QUEUE_CAP } from "./public/client-errors.js";
import { firstLine, repeatsNote } from "../shared/error-text.js";
import { NET_TRACE_CAP } from "../shared/net-trace.js";
import { isPromptTurn, withFileRefs } from "../shared/message-text.js";
import { listPendingApprovals, loggedToolInput, snoozeSelfRequest } from "../core/approval";
import { handOverSource, markPortkeySource } from "../core/input-source";
import { CONSUMERS_DIR, isValidDeviceId, getVapidPublicKey, saveSubscription, getSubscription, takeRecentPushes } from "../core/web-push";
import { watchEvents } from "../core/watch";
import { EVENTS_DIR, compactionInFlight, pendingToolCall } from "../core/hook-events";
import { capturePane, listPanes } from "../core/tmux";
import { isPermissionPrompt, sessionActivityAt, type SessionStatus } from "../core/status";
import {
  loadNameCache,
  nameOrder,
  saveNameCache,
  generateAIName,
  getSessionName,
  acquireNamingLock,
  BACKGROUND_NAMING_TIMEOUT_MS,
  releaseNamingLock,
  loadNamingSkips,
  setNamingSkip,
  inNamingCooldown,
  needsNaming,
  pruneNameCacheIfLarge,
  shouldRebaseline,
  type NameCache,
} from "../core/names";
import { buildSessionLabel, disambiguateByRepo, snippet } from "../core/session-label";
import { loadState, saveState } from "../core/state";
import { InboxStore } from "../core/inbox-store";
import { decideHandoff, pendingHandoff } from "../core/handoff";
import { composeSessions, sessionGroups, isWakePreset, presetWakeAt, type InboxSession } from "../core/inbox-model";
import { orderInboxRows, type DiscoverySeen } from "./inbox-payload";
import { withDeadline } from "../core/deadline";
import { isRecord } from "../core/parse";
import * as stream from "./stream";
import { loadAllSessions, filterAndRankEntries, addContentSnippets, type SearchEntry } from "../core/search";
import { fixtureData, fixtureSessions, fixtureTranscript } from "./fixtures";
import { runShell, SHELL_HISTORY } from "../core/shell-run";
import { probe } from "../core/doctor";
import { bindHostHeader, guardRequest, parseTailscaleStatus, tailnetIdentity, type GuardVerdict } from "./request-guard";
import type {
  ActionReply,
  AnswerRefusalCode,
  ApprovalCard,
  BackgroundLead,
  BackgroundTask,
  ComposerConfig,
  DictationAvailability,
  DictationCleanup,
  DictationOutcome,
  DictateRefusal,
  DictateResponse,
  DictatedText,
  DictationForgetRequest,
  DictationOutcomeRequest,
  GuardRefusal,
  HistoryPayload,
  HistoryRow,
  NewSessionRequest,
  PendingApproval,
  PullRequestInfo,
  PushRecent,
  PushSubscribeRequest,
  PushSubscribed,
  PushVapidKey,
  Refusal,
  RouteRefusalCode,
  RepoEntry,
  ReportImages,
  ReportResponse,
  RestoreState,
  Session,
  SessionPrs,
  SessionRow,
  SessionsPayload,
  ShellRefusal,
  ShellRequest,
  ShellRun,
  ShellRunReply,
  ShellScrollback,
  SlashCommand,
  SessionVerbBodies,
  StreamOpenRequest,
  StreamPing,
  TranscriptPayload,
  TranscriptUnchanged,
  Untrusted,
  ClientError,
  CaughtError,
  CaughtErrorRequest,
  ClientErrorRequest,
} from "../types";
import { debugEnabled, debugLog, traceCatch } from "../core/debug";

const PUBLIC_DIR = `${import.meta.dir}/public`;

// Demo/test mode: serve canned data (fixtures.ts) instead of querying core/, so the UI
// renders deterministically with no live sessions. Auth + static serving stay real.
const FIXTURES = !!process.env.CLAUDE0_BRIDGE_FIXTURES;
const DEV = !!process.env.CLAUDE0_DEV;
// A sandbox dev bridge runs with HOME in a throwaway directory (src/dev/sandbox.ts).
const SANDBOX = DEV && !!process.env.CLAUDE0_SANDBOX;
// Only the installed bridge pushes, names sessions and runs maintenance.
const PRIMARY = !FIXTURES && !DEV;
// The bridges whose claude0 state is their own: they write markers and panes/ and own an
// inbox. A live dev bridge shares the installed bridge's state, so it only reads it.
const OWNS_HOME = !FIXTURES && (!DEV || SANDBOX);
// Every bridge discovery goes through here, so a live dev bridge's discovery never writes panes/.
const discover = (opts: Omit<NonNullable<Parameters<typeof discoverSessions>[0]>, "persistPanes"> = {}) =>
  discoverSessions({ ...opts, persistPanes: OWNS_HOME });

// Explicit allow-map: request path → file under public/. Never join a raw
// url.pathname onto PUBLIC_DIR (path traversal). Unlisted paths → 404.
const STATIC: Record<string, string> = {
  "/": "index.html",
  "/app.js": "app.js",
  // The modules app.js imports (docs/portkey.md § Modules).
  "/markup.js": "markup.js",
  "/table-layout.js": "table-layout.js",
  "/charts.js": "charts.js",
  "/state.js": "state.js",
  "/bridge-json.js": "bridge-json.js",
  "/repos.js": "repos.js",
  "/transcript.js": "transcript.js",
  "/net.js": "net.js",
  "/crash.js": "crash.js",
  "/client-errors.js": "client-errors.js",
  "/trace.js": "trace.js",
  "/feedback.js": "feedback.js",
  "/session-format.js": "session-format.js",
  "/data.js": "data.js",
  "/push.js": "push.js",
  "/update.js": "update.js",
  "/stream.js": "stream.js",
  "/actions.js": "actions.js",
  "/clipboard.js": "clipboard.js",
  "/press.js": "press.js",
  "/images.js": "images.js",
  "/swipe-back.js": "swipe-back.js",
  "/turn.js": "turn.js",
  "/exchanges.js": "exchanges.js",
  "/report.js": "report.js",
  "/report-parts.js": "report-parts.js",
  "/report-document.js": "report-document.js",
  "/lightbox.js": "lightbox.js",
  "/reading-position.js": "reading-position.js",
  "/search-jump.js": "search-jump.js",
  "/failed-sends.js": "failed-sends.js",
  "/waiting.js": "waiting.js",
  "/cards.js": "cards.js",
  "/dictation.js": "dictation.js",
  "/composer.js": "composer.js",
  "/files.js": "files.js",
  "/sheets.js": "sheets.js",
  "/agents.js": "agents.js",
  "/shell.js": "shell.js",
  "/history.js": "history.js",
  "/new-session.js": "new-session.js",
  "/list.js": "list.js",
  "/detail.js": "detail.js",
  "/sw.js": "sw.js",
  // Shared with the TUI (core/status.ts imports the same file) — served unbuilt.
  "/time-ago.js": "../../shared/time-ago.js",
  // Unified-patch parser, shared with its test suite — served unbuilt.
  "/diff-lines.js": "../../shared/diff-lines.js",
  // Notification-tap attribution, shared with its test suite — served unbuilt.
  "/tap-target.js": "../../shared/tap-target.js",
  // Wake countdown, shared with the sidebar (sidebar/ansi.ts) — served unbuilt.
  "/wake-format.js": "../../shared/wake-format.js",
  // Absolute wake moment (snooze toast), shared with the sidebar — served unbuilt.
  "/wake-abs.js": "../../shared/wake-abs.js",
  // Stream-event apply logic (versioned state push), shared with its test suite.
  "/sync.js": "../../shared/sync.js",
  // Tunnel-wake recovery decisions (burst retry + fetch timeouts), shared with
  // its test suite — served unbuilt.
  "/reconnect.js": "../../shared/reconnect.js",
  // Network failure trace entries, shared with its test suite — served unbuilt.
  "/net-trace.js": "../../shared/net-trace.js",
  // What the screen says while it waits on the network, shared with its test suite — served unbuilt.
  "/wait-state.js": "../../shared/wait-state.js",
  // Attachment refs + skill insertion: built by the bridge, read back by the phone — served unbuilt.
  "/message-text.js": "../../shared/message-text.js",
  // Errors as log text and their call site, shared with the host's traceCatch — served unbuilt.
  "/error-text.js": "../../shared/error-text.js",
  "/manifest.json": "manifest.json",
  "/icon-512.png": "icon-512.png",
  "/apple-touch-icon.png": "apple-touch-icon.png",
  "/vendor/preact.mjs": "vendor/preact.mjs",
  "/vendor/hooks.mjs": "vendor/hooks.mjs",
  "/vendor/signals-core.mjs": "vendor/signals-core.mjs",
  "/vendor/signals.mjs": "vendor/signals.mjs",
  "/vendor/htm.mjs": "vendor/htm.mjs",
  "/vendor/marked.mjs": "vendor/marked.mjs",
};

// ---------------------------------------------------------------------------
// Access control — request-guard.ts decides; this keeps its context current
// ---------------------------------------------------------------------------

let bindHost = "";
const tailnet: { name: string | null; owner: string | null } = { name: null, owner: null };
let tailnetReadAt = 0;
let tailnetTriedAt = 0;
let tailnetRead: Promise<void> | null = null;
let tailnetProblem = "";
const TAILSCALE = Bun.which("tailscale") ?? "tailscale";

/** The session's terms, skills, recent prose and the personal vocabulary, for one dictation. */
async function dictationContextFor(sessionId: string): Promise<DictationContext> {
  const [skills, tx] = await Promise.all([
    sessionSkills(sessionId).catch((err: unknown) => {
      traceCatch(err);
      return [];
    }),
    getTranscript(sessionId).catch((err: unknown) => {
      traceCatch(err);
      return null;
    }),
  ]);
  // The last discovery, not sessionsPayload(): a cache over 10s old makes that wait on a
  // full recompute, in front of the transcription the user is waiting for.
  const row = (lastDiscovered ?? []).find((s) => s.id === sessionId);
  const skillNames = (Array.isArray(skills) ? skills : []).filter((k) => k.source !== "builtin").map((k) => k.name);
  return buildContext({
    repo: row?.repo,
    branch: row?.branch,
    skills: skillNames,
    turns: tx?.turns ?? [],
    personal: readPersonalVocab()?.terms ?? [],
    learned: readLearned(),
  });
}

/**
 * Re-read the node's MagicDNS name and owner login. Bounded by probe's deadline, and
 * never more than one in flight. A good read is trusted for 30s (a rename needs a
 * re-read); a failed one — tailscale not up yet at boot — may retry after 2s.
 */
function refreshTailnet(): Promise<void> {
  if (tailnetRead) return tailnetRead;
  const now = Date.now();
  if (now - tailnetTriedAt < 2_000 || now - tailnetReadAt < 30_000) return Promise.resolve();
  tailnetTriedAt = now;
  tailnetRead = (async () => {
    try {
      const status = parseTailscaleStatus((await probe([TAILSCALE, "status", "--json"], 3_000)).out);
      if (!status) throw new Error("not JSON");
      const read = tailnetIdentity(status, process.env.CLAUDE0_BRIDGE_OWNER);
      if (read.problem) noteTailnetProblem(read.problem);
      else {
        tailnet.name = read.name;
        tailnet.owner = read.owner;
        tailnetReadAt = Date.now();
        tailnetProblem = "";
      }
    } catch (e) {
      traceCatch(e);
      noteTailnetProblem(`tailscale status --json failed: ${String(e)}`); // down, missing, or not JSON
    } finally {
      tailnetRead = null;
    }
  })();
  return tailnetRead;
}

/** Logged once per distinct problem — the 2s retry would otherwise flood the journal. */
function noteTailnetProblem(problem: string): void {
  if (problem === tailnetProblem) return;
  tailnetProblem = problem;
  console.error(`tailnet identity not read (${tailnet.owner ? `keeping ${tailnet.owner}` : "tailnet requests refused"}): ${problem}`);
}

async function guard(req: Request): Promise<GuardVerdict> {
  const input = {
    host: req.headers.get("host"),
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    login: req.headers.get("tailscale-user-login"),
    proxied: req.headers.has("x-forwarded-host") || req.headers.has("x-forwarded-for"),
  };
  const check = () => guardRequest(input, { bindHost, tailnetName: tailnet.name, owner: tailnet.owner });
  const verdict = check();
  if (verdict !== "bad-host" && verdict !== "not-owner") return verdict;
  await refreshTailnet(); // the name/owner may not be read yet (boot) or may have changed
  return check();
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

// `x-claude0-trace`: whether debug.log exists, so portkey sends its caught errors (docs/portkey.md § Caught errors).
function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "x-claude0-trace": debugEnabled() ? "1" : "0", ...extra },
  });
}

/**
 * A route's JSON body (docs/portkey.md § Typed bridge requests): `T`'s keys, every value
 * unchecked until the route narrows it. A body that isn't JSON, or is an array or a
 * primitive (no field to read), reads as `{}`. A JSON `null` throws (the unhandled-error
 * 500), as a field read on it always did: `/block` would otherwise block with an empty note.
 */
function jsonBody<T>(req: Request): Promise<Untrusted<T>> {
  return req.json().then(
    (v: unknown) => {
      if (v === null) throw new TypeError("request body is JSON null");
      return isRecord(v) ? v : {};
    },
    (err: unknown) => {
      traceCatch(err);
      return {};
    },
  );
}

// Large full transcripts justify Brotli's extra CPU on a mobile link. Run it
// off the event loop so status updates can pass a multi-MB download. SSE must
// stream unbuffered and the service worker already caches the static shell.
// Constraint (BREACH): no JSON body may ever echo attacker-influenced input next to
// a secret — compressed length would then leak the secret to a tailnet observer.
const GZIP_MIN_BYTES = 1024;
const BROTLI_MIN_BYTES = 512 * 1024;
const brotli = promisify(brotliCompress);

export async function compressJson(req: Request, res: Response): Promise<Response> {
  if (!res.headers.get("content-type")?.startsWith("application/json") || res.headers.has("content-encoding")) return res;
  res.headers.append("vary", "accept-encoding");
  const weights = new Map<string, number>();
  for (const token of (req.headers.get("accept-encoding") ?? "").toLowerCase().split(",")) {
    const [name, weight = "1"] = token.trim().split(/\s*;\s*q\s*=\s*/);
    const q = Number(weight);
    weights.set(name!, q > 0 && q <= 1 ? q : 0);
  }
  const wildcard = weights.get("*");
  const gzip = weights.get("gzip") ?? wildcard ?? 0;
  const br = weights.get("br") ?? wildcard ?? 0;
  if (!gzip && !br) return res;
  const required = (weights.get("identity") ?? wildcard) === 0;
  const body = await res.bytes();
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  if (br >= gzip && (body.byteLength >= BROTLI_MIN_BYTES || (required && !gzip))) {
    try {
      const encoded = await brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
      headers.set("content-encoding", "br");
      return new Response(encoded, { status: res.status, headers });
    } catch (error) {
      traceCatch(error);
      console.error("Brotli compression failed", error);
    }
  }
  if (gzip && (body.byteLength >= GZIP_MIN_BYTES || required)) {
    headers.set("content-encoding", "gzip");
    return new Response(Bun.gzipSync(body), { status: res.status, headers });
  }
  return new Response(body, { status: res.status, headers });
}

// The shell's build id (ADR 38): a hash of every shell file. public/ is served from disk
// with no bridge restart, so it is re-derived when any file's mtime or size changes,
// checked at most once a second. sw.js is outside the hash — it carries the id instead.
const SHELL_FILES = [...new Set(Object.values(STATIC))].filter((rel) => rel !== "sw.js");
let buildMemo = { key: "", id: "", checkedAt: 0 };
function shellBuild(): string {
  const now = Date.now();
  if (buildMemo.id && now - buildMemo.checkedAt < 1000) return buildMemo.id;
  try {
    const key = SHELL_FILES.map((rel) => {
      const st = statSync(`${PUBLIC_DIR}/${rel}`);
      return `${st.mtimeMs}:${st.size}`;
    }).join(",");
    if (key !== buildMemo.key) {
      const hash = new Bun.CryptoHasher("sha256");
      for (const rel of SHELL_FILES) hash.update(rel).update(readFileSync(`${PUBLIC_DIR}/${rel}`));
      buildMemo = { key, id: hash.digest("hex").slice(0, 16), checkedAt: now };
    } else buildMemo.checkedAt = now;
  } catch (err) {
    traceCatch(err);
    /* a shell file vanished mid-edit: keep the last id; its own request 404s */
  }
  return buildMemo.id;
}

async function staticResponse(rel: string): Promise<Response> {
  const type = rel.endsWith(".html")
    ? "text/html;charset=utf-8"
    : rel.endsWith(".mjs") || rel.endsWith(".js")
      ? "text/javascript;charset=utf-8"
      : rel.endsWith(".json")
        ? "application/manifest+json;charset=utf-8"
        : rel.endsWith(".png")
          ? "image/png"
          : "application/octet-stream";
  // Vendored libs are immutable; the app's own HTML/JS changes as we iterate, so
  // forbid stale caching of it (mobile Safari otherwise serves an old bundle).
  const cache = rel.startsWith("vendor/") ? "public, max-age=86400" : "no-cache";
  // No framing: a framed app's own fetches are same-origin and Serve attaches the owner's
  // identity, so request-guard can't tell a page on another site steering it (ADR 33).
  // The worker installs a shell only when every file carries its own build (sw.js install).
  const build = shellBuild();
  const file = Bun.file(`${PUBLIC_DIR}/${rel}`);
  const body = rel === "index.html" || rel === "sw.js" ? (await file.text()).replaceAll("__BUILD__", build) : file;
  return new Response(body, {
    headers: {
      "content-type": type,
      "cache-control": cache,
      "x-claude0-build": build,
      "content-security-policy": "frame-ancestors 'none'",
      "x-frame-options": "DENY",
    },
  });
}

function sendResult(r: SendResult): Response {
  // How often a Mac draft or stash still blocks the phone, and how often a send leaves it in the box.
  if (r.reason === "stash-occupied" || r.reason === "draft-present" || r.reason === "stash-cut-failed" || r.restashFailed) {
    console.log(`mac-draft: ${r.restashFailed ? "restash-failed" : `refused ${r.reason}`}`);
  }
  return json(r, r.ok ? 200 : 409);
}

// Session id → its /message send still typing into the pane. The phone fires Stop without
// waiting for its send to return, and an Escape landing mid-typing splits the message.
const typing = new Map<string, Promise<unknown>>();

/** Send `text`; when Claude was busy, also answer whether it queued the message (an enqueue
 *  past the pre-send mark, `userEnqueueAfter`) and remember its text for a text-less enqueue
 *  (`rememberQueuedSend`). Image sends pass null and skip it: the phone hands back only text sends on Stop. */
async function sendTracked(id: string, send: () => Promise<SendResult>, text: string | null): Promise<SendResult> {
  // Registered before the status read, so a Stop arriving at once still waits for the typing.
  const typed = (async () => {
    const from = Date.now();
    const mark = text !== null && (await nativeStatus(id)) === "running" ? await transcriptMark(id) : null;
    return { r: await send(), mark, from };
  })();
  typing.set(id, typed);
  const { r, mark, from } = await typed.finally(() => typing.get(id) === typed && typing.delete(id));
  if (!r.ok || !mark) return r;
  const queued = await userEnqueueAfter(mark, 600);
  if (queued && text !== null) rememberQueuedSend(mark.path, from, Date.now(), text);
  return { ...r, queued };
}

// ---------------------------------------------------------------------------
// Image uploads — written to PATHS.uploads, then pasted into the pane by sendMessage.
// ---------------------------------------------------------------------------

const UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Persist uploaded image files; returns absolute paths, or a `bad-image` error. */
async function saveUploadedImages(files: File[]): Promise<{ paths: string[] } | { error: "bad-image" }> {
  const paths: string[] = [];
  for (const f of files) {
    const dest = await saveUploadedBytes(await f.arrayBuffer(), f.type);
    if (!dest) return { error: "bad-image" };
    paths.push(dest);
  }
  return { paths };
}

/** Best-effort prune of upload files older than 24h (the bytes live in the JSONL after submit). */
function pruneOldUploads(): void {
  try {
    const now = Date.now();
    for (const name of readdirSync(PATHS.uploads)) {
      const p = `${PATHS.uploads}/${name}`;
      try {
        // recursive: a non-image attachment lives in its own <uuid>/ dir
        if (now - statSync(p).mtimeMs > UPLOAD_MAX_AGE_MS) rmSync(p, { force: true, recursive: true });
      } catch (err) {
        traceCatch(err);
        // file vanished mid-scan — ignore
      }
    }
  } catch (err) {
    traceCatch(err);
    // uploads dir not created yet — nothing to prune
  }
}

// ---------------------------------------------------------------------------
// /sessions — projection (drop the large lastCapture blob), served
// stale-while-revalidate (see sessionsPayload) so a request never blocks on the
// ps/tmux/git discovery sweep and SSE reconnect storms can't fan out into
// concurrent subprocess swarms.
// ---------------------------------------------------------------------------

/**
 * Primary display label: AI name / ticket / branch (via buildSessionLabel), but
 * when that degrades to a bare branch — i.e. the session has no name yet — prefer
 * a first-prompt/summary snippet as the temporary title: what the user asked for
 * identifies the session better than any branch name.
 */
function sessionLabel(s: Session): string {
  const base = buildSessionLabel(s);
  if (base === s.branch) {
    const snip = snippet(s.firstPrompt) || snippet(s.summary);
    if (snip) return snip;
  }
  return base;
}

function projectSession(
  s: Session,
  pending: ReturnType<typeof pendingToolCall>,
  approvalIds: Set<string>,
  dialogIds: Set<string>,
  unread: boolean,
  held: boolean,
  restorable?: RestoreState,
  pendingScriptCount?: number,
  background?: BackgroundLead,
): SessionRow {
  // Pending = blocked-on-USER, sourced from the hook log (not status): discovery can
  // mislabel a live blocked session as `archived`, but it must stay reachable from the
  // phone. ONLY a real question or a real awaiting-decision approval counts — an
  // in-flight auto-approved tool is NOT pending (that was the false bash-approval bug).
  const pendingKind =
    pending?.name === "AskUserQuestion" && pending.question
      ? "question"
      : approvalIds.has(s.id)
        ? "approval"
        : dialogIds.has(s.id)
          ? "dialog"
          : null;
  return {
    id: s.id,
    repo: s.repo,
    branch: s.branch,
    status: s.status,
    name: s.name,
    label: sessionLabel(s),
    pending: pendingKind,
    // Unread = the monitor's ⚡ (needsAttention from state.json): a turn that completed
    // or a block that you haven't seen on Mac OR phone yet. Drives the glow + header.
    unread,
    // A turn end whose ⚡ the monitor holds while the session waits on its own script
    // (core/turn-hold.ts): reading the session on the phone drops it, like unread.
    held: held ? true : undefined,
    messageCount: s.messageCount,
    summary: s.summary,
    statusSource: s.statusSource,
    modified: s.modified.toISOString(),
    // The age the phone renders: last conversational turn, falling back to the mtime in
    // `modified` when the transcript holds no timestamped turn.
    lastTurn: sessionActivityAt(s).toISOString(),
    // The tmux pane this session lives on (active sessions only). The phone uses it to
    // auto-follow /clear and /compact: both mint a NEW id on the SAME pane, so when the
    // open session goes archived and a live session now holds its pane, that's the successor.
    paneId: s.tmuxPane?.paneId,
    // Present only for archived sessions: whether/where the phone can resume it
    // ("yes" | "relocated" | "no") — drives the restore bar's button and label.
    restorable,
    // ≥1 background script still awaited (live sessions only) — the list's ⏳ badge, so
    // a `ready` session mid-wait doesn't read as done from the list.
    pendingScripts: pendingScriptCount || undefined,
    // The task the row's sub-line names: a workflow's progress, a wait's or a service's label.
    background: background || undefined,
  };
}

/** PaneIds the monitor flags as needing attention (state.json ⚡), and those holding a turn-end alert. */
async function attentionPanes(): Promise<{ unread: Set<string>; held: Set<string> }> {
  const state = await loadState();
  const unread = new Set<string>();
  const held = new Set<string>();
  for (const [paneId, st] of Object.entries(state.sessions)) {
    if (st.needsAttention) unread.add(paneId);
    if (st.held) held.add(paneId);
  }
  return { unread, held };
}

/**
 * Clear a session's unread flag (read-on-open from the phone) by writing
 * needsAttention:false for its live pane into the shared state.json, and drop its held
 * turn-end alert: the turn has been read, so its release must not push. The monitor
 * re-reads disk each cycle and preserves prior flags, so this stays cleared until the
 * next real transition — clearing the ⚡ on the Mac window name too. Surgical: flips one
 * pane's flag, never rewrites the attention set (safe from a background process).
 */
async function markSessionRead(sessionId: string): Promise<void> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return;
  const state = await loadState();
  const entry = state.sessions[paneId];
  if (!entry?.needsAttention && !entry?.held) return;
  entry.needsAttention = false;
  delete entry.attentionType;
  delete entry.held;
  state.lastUpdatedBy = "bridge";
  state.lastUpdatedAt = Date.now();
  await saveState(state);
  kickSessionsPush(sessionId);
}

// Repos available for a new session: active-session repos (worktrees deduped to base)
// plus the configured repository roots, exactly as the TUI wizard sources them. Sources the
// session set from the discovery snapshot computeSessionsPayload already produced
// (repo membership changes on human timescales — no need for a dedicated sweep), and
// falls back to a real discovery only before the first projection exists.
// Base rows you've worked in lately carry `recent` (0 = most used) — the picker's Recent
// section, ranked from transcript activity (`recentRepos`).
async function reposPayload(): Promise<RepoEntry[]> {
  const cfg = await loadConfig();
  const sessions = lastDiscovered ?? (await discover()).sessions;
  const sessionRepos = sessions.filter((s) => s.repoPath).map((s) => ({ name: s.repo, path: s.repoPath }));
  const repos = await discoverRepos(sessionRepos, cfg.repositories.roots);
  const recent = await recentRepos(repos.filter((r) => !r.isWorktree).map((r) => r.path));
  return repos.map((r): RepoEntry => {
    const rank = r.isWorktree ? -1 : recent.indexOf(r.path);
    return {
      name: r.name,
      path: r.path,
      branch: r.currentBranch,
      isWorktree: !!r.isWorktree,
      recent: rank === -1 ? undefined : rank,
      head: r.head ? r.head : undefined,
      committedAt: r.committedAt ? r.committedAt : undefined,
    };
  });
}

let sessionsCache: { ts: number; value: SessionsPayload } | null = null;
// Stable age anchor for sessions whose transcript holds no timestamped turn yet
// (lastTurnAt absent): first time this bridge saw the id. A fresh `now` per
// recompute would make the payload differ every pass and self-sustain the
// change-broadcast → refetch cycle (see DiscoverySeen.since). Pruned to the
// tracked set each pass, so it can't grow unbounded.
const firstSeenAt = new Map<string, number>();
// The full session set from the last completed discovery — reused by /repos so opening
// the wizard doesn't re-run the ps/tmux/git sweep the projection just paid for.
let lastDiscovered: Session[] | null = null;

// ---------------------------------------------------------------------------
// Inbox (ADR 0013) — the store is the section brain; the bridge only joins.
// ---------------------------------------------------------------------------

// Lazy singleton: the daemon writes the snapshot; the bridge is a WAL reader
// (plus verb writer). A failed open (unwritable dir, corrupt db) degrades to
// "no inbox" — the payload then carries only untagged rows, flagged stale.
let inboxStore: InboxStore | null = null;
function getInboxStore(): InboxStore | null {
  if (!inboxStore) {
    try {
      inboxStore = new InboxStore(undefined, { existingOnly: !OWNS_HOME });
    } catch (err) {
      traceCatch(err);
      return null;
    }
  }
  return inboxStore;
}

// Only a failure before the first side effect can promise a retry won't repeat the action.
function inboxUnavailable(): Response {
  return json({ ok: false, reason: "no-store", applied: false } satisfies ActionReply, 500);
}

/**
 * A verb (snooze/block/archive) on a session the daemon has never snapshotted —
 * born since its last 3s tick, or the daemon down since before the session
 * existed — writes a fact composeSessions can't surface: the overlay only lands
 * on snapshot rows, so the session would vanish from the inbox and the fact
 * would sit stranded. Seed a minimal snapshot row from the bridge's own
 * discovery; the daemon's preserve rule then carries it like any parked/done
 * row. Best-effort — with no discovery row to describe the session, the verb
 * still applies and the id degrades to History-only, as before.
 */
function seedInboxRow(store: InboxStore, id: string, now: number): void {
  try {
    const s = (lastDiscovered ?? []).find((x) => x.id === id);
    if (!s) return;
    const row: InboxSession = {
      id,
      repo: s.repo,
      name: s.name,
      reason: "turn-done",
      since: s.lastTurnAt?.getTime() ?? now,
      repoPath: s.repoPath,
      branch: s.branch,
    };
    store.seedSnapshotRow(id, JSON.stringify(row));
  } catch (err) {
    traceCatch(err);
    // seed is visibility-only; the verb's own write already succeeded
  }
}

/**
 * Minimal projected row for a store-known session outside discovery's window
 * (pane-less parked, or done approaching the 24h edge): enough for the row +
 * thread-open + restore bar. Everything richer needs a live discovery hit.
 * Typed against SessionRow, like projectSession, so the two can't diverge.
 */
async function projectSnapshotOnly(s: InboxSession, since: number): Promise<SessionRow> {
  const at = new Date(since).toISOString();
  return {
    id: s.id,
    repo: s.repo,
    branch: s.branch ?? "",
    status: "archived",
    name: s.name,
    label: s.name || s.branch || s.id.slice(0, 8),
    pending: null,
    unread: false,
    messageCount: 0,
    summary: "",
    statusSource: "inbox-snapshot",
    modified: at,
    lastTurn: at,
    restorable: await restoreState(s.id, s.repoPath ?? "", ""),
  };
}

// The wizard is the only consumer and a repo appearing/disappearing is a human-timescale
// event; 15s keeps a reopened wizard instant while an expired hit revalidates behind it.
const REPOS_TTL = 15_000;
const cachedRepos = swrCache(REPOS_TTL, () => reposPayload());

/**
 * Generic stale-while-revalidate cell (the /changes, /pr and /repos caches): a fresh
 * hit serves the value; an EXPIRED hit serves the stale value immediately and kicks one
 * deduplicated background recompute (a failed recompute keeps the stale value); only a
 * cold miss (nothing cached for the key) blocks the request, deduped across concurrent
 * callers. The phone therefore never waits on git/gh past a key's very first request —
 * except for an expired value `servable` rejects, which blocks like a cold miss.
 */
function swrCache<V>(ttl: number, compute: (key: string) => Promise<V>, servable = (_: V) => true): (key: string) => Promise<V> {
  const cache = new Map<string, { ts: number; value: V }>();
  const inflight = new Map<string, Promise<V>>();
  const start = (key: string): Promise<V> => {
    let p = inflight.get(key);
    if (!p) {
      p = compute(key)
        .then((value) => {
          cache.set(key, { ts: Date.now(), value });
          return value;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  };
  return async (key: string): Promise<V> => {
    const hit = cache.get(key);
    if (!hit) return start(key); // cold miss — block, deduped
    if (Date.now() - hit.ts >= ttl) {
      if (!servable(hit.value)) return start(key);
      start(key).catch((err: unknown) => {
        traceCatch(err);
      }); // expired — revalidate behind the response
    }
    return hit.value;
  };
}

// The changed-files card and the full list are separate components rendering the same URL,
// and the list is an overlay — opening it doesn't unmount the card, so every transcript
// revision ran the whole git sweep twice. 1s freshness, matching /sessions: short enough
// that opening the list still reflects an out-of-band edit (you editing on the Mac, a
// formatter running), long enough to collapse the duplicate. `/diff` shares it to resolve
// renames (a slightly stale `orig` self-corrects on the next fetch).
const CHANGES_TTL = 1000;
const cachedBranchChanges = swrCache(CHANGES_TTL, (sessionId) => branchChanges(sessionId));

// GitHub is the slow part (one `gh` call per PR, over the network) and a PR's state changes on
// human timescales, so each lookup is reused for a minute, stale-while-revalidate. The set itself
// is rebuilt from the transcript on every request: a PR the session just opened is a cold miss,
// looked up then, so it shows at once. The branch lookup is per session, as each session's whole
// answer was before: one opened just after its checkout switched branches looks the new one up.
const PR_TTL = 60_000;
// A lookup whose subprocess exit is lost (core/deadline.ts) would sit in its cache in flight
// forever; rejecting clears it, so the next request retries.
const gh = <T>(lookup: Promise<T>) => withDeadline(lookup, 20_000, "PR lookup");
const prByNumber = swrCache(PR_TTL, (key) => {
  const i = key.lastIndexOf("#");
  return gh(pullRequestInRepo(key.slice(0, i), Number(key.slice(i + 1))));
});
// A stale "no PR" is never served: opening one is the change it would hide, and a PR the
// transcript scan can't see (`gh pr create | tail -1` keeps only gh's trailing hint) would
// stay missing from the PR card until the session next writes.
const prByBranch = swrCache(
  PR_TTL,
  (key) => gh(branchPullRequest(key.slice(key.indexOf("\0") + 1))),
  (v) => v.state !== "no-pr" && v.state !== "local-only",
);
const prSlug = swrCache(PR_TTL, (dir) => gh(repoSlug(dir)));
// Caught here, after the cache, so a timed-out lookup is retried next request, not cached; like
// the uncached lookups' own failures, it reads as unknown: a line may be missing, never wrong.
const unknownPr = (): PullRequestInfo => ({ state: "none", unknown: true });
const prLookups = (sessionId: string): PrLookups => ({
  byBranch: (dir) =>
    prByBranch(`${sessionId}\0${dir}`).catch((err: unknown) => {
      traceCatch(err);
      return unknownPr();
    }),
  byNumber: (slug, n) =>
    prByNumber(`${slug}#${n}`).catch((err: unknown) => {
      traceCatch(err);
      return unknownPr();
    }),
  slugOf: (dir) =>
    prSlug(dir).catch((err: unknown) => {
      traceCatch(err);
      return "";
    }),
});
// The transcript scan is incremental and pins worktree PRs, so it lives across requests. One
// compute runs per session and at most one waits: a request joins the waiting one, which starts
// after it arrived, so it still scans past the newest PR — never one already running.
const prScans = new Map<string, PrScan>();
const prRunning = new Map<string, Promise<unknown>>();
const prWaiting = new Map<string, Promise<SessionPrs>>();
function sessionPrs(sessionId: string): Promise<SessionPrs> {
  const waiting = prWaiting.get(sessionId);
  if (waiting) return waiting;
  const start = () => {
    prWaiting.delete(sessionId);
    const compute = async () => {
      const [root, scan] = await Promise.all([repoRootForSession(sessionId), scanSessionPrs(sessionId, prScans.get(sessionId))]);
      if (scan) prScans.set(sessionId, scan);
      return sessionPullRequests(scan, root, prLookups(sessionId));
    };
    // A lost subprocess exit (core/deadline.ts) must not wedge this session's queue.
    const run = withDeadline(compute(), 30_000, "session PRs");
    prRunning.set(sessionId, run);
    return run;
  };
  const next = (prRunning.get(sessionId) ?? Promise.resolve()).then(start, (err: unknown) => {
    traceCatch(err); // the earlier run's own awaiter gets its rejection; this one only queues behind it
    return start();
  });
  prWaiting.set(sessionId, next);
  return next;
}

// GET /sessions/:id/skills — slash-commands scoped to the session's repo. Cached per
// resolved repo dir (30s TTL); the "" key holds the builtin+user fallback used when a
// session's pane/repo can't be resolved (archived / no live pane).
const skillsCache = new Map<string, { list: SlashCommand[]; ts: number }>();

async function sessionSkills(sessionId: string): Promise<SlashCommand[]> {
  let repoDir = "";
  try {
    const paneId = await resolveSessionPane(sessionId);
    if (paneId) {
      const pane = (await listPanes()).find((p) => p.paneId === paneId);
      if (pane?.currentPath) repoDir = await getBaseRepoPath(pane.currentPath);
    }
  } catch (err) {
    traceCatch(err);
  }
  const hit = skillsCache.get(repoDir);
  if (hit && Date.now() - hit.ts < 30_000) return hit.list;
  const list = await listSlashCommands(repoDir || undefined);
  skillsCache.set(repoDir, { list, ts: Date.now() });
  return list;
}

/**
 * Serve /sessions stale-while-revalidate with BOUNDED staleness: a projection younger
 * than SESSIONS_FRESH_MS serves as-is; older kicks one deduped background recompute and
 * serves the stale copy — but only up to SESSIONS_MAX_STALE_MS. Past that (the phone
 * returning from a long background, where the "fresher data exists" broadcast may have
 * been missed on a dead socket), the request WAITS for the recompute: a resume must
 * paint the current world, not however-old the last connected moment was. Nothing
 * cached at all (first request / explicit `sessionsCache = null` invalidation) also
 * waits. A changed recompute pushes the fresh payload to every stream client
 * (`stream.pushSessions`), so live clients converge without a refetch.
 */
const SESSIONS_FRESH_MS = 1000;
const SESSIONS_MAX_STALE_MS = 10_000;
let sessionsRefreshing: Promise<SessionsPayload> | null = null;

/** One deduped recompute; rejections propagate to awaiting callers (never resolves null). */
function startSessionsRefresh(): Promise<SessionsPayload> {
  if (!sessionsRefreshing) {
    // Watchdog: every request funnels into this one promise, so if the compute never
    // settles (a subprocess await lost by the runtime — see core/deadline.ts) it must
    // reject rather than pin the bridge forever. The finally then clears the slot, so
    // the next request starts a fresh compute instead of joining a dead one.
    sessionsRefreshing = withDeadline(computeSessionsPayload(), 30_000, "sessions compute")
      .then((value) => {
        // Push unconditionally — pushSessions dedupes against the last pushed JSON,
        // so an unchanged recompute stays quiet on the wire.
        stream.pushSessions(value, sessionsCache?.ts ?? Date.now());
        return value;
      })
      .finally(() => {
        sessionsRefreshing = null;
      });
  }
  return sessionsRefreshing;
}

async function sessionsPayload(): Promise<SessionsPayload> {
  if (!sessionsCache) return startSessionsRefresh();
  const age = Date.now() - sessionsCache.ts;
  if (age >= SESSIONS_MAX_STALE_MS) return startSessionsRefresh();
  if (age >= SESSIONS_FRESH_MS)
    startSessionsRefresh().catch((err: unknown) => {
      traceCatch(err);
    }); // revalidate behind the response
  return sessionsCache.value;
}

// --- History: the windowless archive (browse + search) ------------------------
// Backed by the global-search engine the sidebar's search also uses (core/search.ts): every transcript Claude
// still retains, no 24h window. Browse (empty q) pages by recency via a `before`
// timestamp cursor; a query returns one relevance-ranked page (rank order isn't
// chronological, so no cursor). Entries are cached briefly — the scan reads the tail of
// every transcript and a debounced search keystroke shouldn't re-pay it; archive/restore
// bust the cache so a just-archived session appears at once. Conversation matches come
// from the search index (ADR 36); their snippets are fetched for the returned page only.
const HISTORY_PAGE = 50;
const HISTORY_TTL_MS = 15_000;
let historyCache: { ts: number; entries: SearchEntry[] } | null = null;

/**
 * A session's repo and base-repo paths: discovery's row, else (older than discovery's 24h
 * archived sweep) its History row from the same engine that listed it; null when neither has it.
 */
async function sessionPaths(id: string, s: Session | undefined): Promise<{ repoPath: string; basePath: string } | null> {
  if (s) return { repoPath: s.repoPath, basePath: s.baseRepoPath };
  const entry = (await historyEntries()).find((e) => e.sessionId === id);
  return entry ? { repoPath: entry.projectPath, basePath: entry.baseRepoPath } : null;
}

async function historyEntries(): Promise<SearchEntry[]> {
  if (historyCache && Date.now() - historyCache.ts < HISTORY_TTL_MS) return historyCache.entries;
  const nameCache = await loadNameCache();
  // isActive should mean "has a live pane to switch to" — discovery's archived entries
  // carry ids too and must not count.
  const live = (lastDiscovered ?? []).filter((s) => s.tmuxPane);
  const entries = await loadAllSessions(nameCache, live);
  historyCache = { ts: Date.now(), entries };
  return entries;
}

export async function historyPayload(params: URLSearchParams, entries: SearchEntry[]): Promise<HistoryPayload> {
  const id = params.get("id");
  const q = (params.get("q") || "").trim();
  const repo = (params.get("repo") || "").trim();
  const before = Number(params.get("before") || NaN);
  // Ranking writes match fields on cached entries. No await between ranking and
  // copying those fields into the response, or another search can replace them.
  const home = homedir();
  const roots = (await loadConfig()).repositories.roots.map((p) => p.replace(/^~/, home).replace(/\/+$/, ""));

  // Rank/filter before the repo facet is applied, so the chips row can show which
  // repos the current query still matches (and their counts).
  const matched = q ? filterAndRankEntries(entries, q, Number.MAX_SAFE_INTEGER) : entries;
  const repoCounts = new Map<string, number>();
  for (const e of matched) repoCounts.set(e.repo, (repoCounts.get(e.repo) ?? 0) + 1);

  // Chips are for YOUR repos: base repo a direct child of a configured repository root,
  // a root that is itself a repo (e.g. `~/.dotfiles`), or $HOME itself (where general
  // sessions live). Months of history accumulate
  // temp/scratch clones Claude spawned — those get no chip (their rows still list
  // under "all" and in search).
  const primary = new Set<string>();
  for (const e of matched) {
    const base = (e.baseRepoPath || "").replace(/\/+$/, "");
    if (base === home || roots.some((r) => base === r || (base.startsWith(`${r}/`) && !base.slice(r.length + 1).includes("/")))) {
      primary.add(e.repo);
    }
  }

  let rows = repo ? matched.filter((e) => e.repo === repo) : matched;
  if (id) rows = rows.filter((e) => e.sessionId === id);
  if (!q && Number.isFinite(before)) rows = rows.filter((e) => e.modified.getTime() < before);
  rows = rows.slice(0, HISTORY_PAGE);
  if (q) addContentSnippets(rows);

  const payload: HistoryRow[] = await Promise.all(
    rows.map(async (e): Promise<HistoryRow> => ({
      id: e.sessionId,
      repo: e.repo,
      branch: e.branch,
      name: e.name,
      summary: e.summary,
      firstPrompt: e.firstPrompt,
      lastAssistant: e.lastAssistant,
      modified: e.modified.toISOString(),
      isActive: e.isActive,
      // Plain keys, not conditional spreads: a spread skips the excess-property check. JSON drops the undefineds.
      matchField: e.matchField && q ? e.matchField : undefined,
      matchSnippet: e.matchSnippet && q ? e.matchSnippet : undefined,
      // Disk checks for the returned page only; live rows just open their session.
      restorable: e.isActive ? undefined : await restoreState(e.sessionId, e.projectPath, e.baseRepoPath),
    })),
  );

  return {
    rows: payload,
    // Cursor only while browsing, and only when the page filled (more may exist).
    before: !q && rows.length === HISTORY_PAGE ? rows[rows.length - 1]!.modified.getTime() : null,
    repos: [...repoCounts.entries()]
      .filter(([r]) => primary.has(r))
      .map(([r, count]): HistoryPayload["repos"][number] => ({ repo: r, count })),
  };
}

async function computeSessionsPayload(): Promise<SessionsPayload> {
  const now = Date.now();
  const nameCache = await loadNameCache();
  const { sessions } = await discover({ nameMap: nameCache.names, archivedTtlMs: 15_000 });
  lastDiscovered = sessions; // snapshot for /repos (see reposPayload)
  const approvalIds = new Set(listPendingApprovals().map((a) => a.sessionId));
  const { unread, held } = await attentionPanes();
  const tracked = sessions.filter((s) => s.id); // untracked panes (no id) are unaddressable
  // Parent sessionId → live parked-job sessionId, used twice below: a parked job's hook
  // state (pending tool/question) and its scripts are both recorded under the JOB's id
  // while the phone lists the parent.
  const parkedJobs = await parkedJobSessions();
  // One event-log read per session per build: the waiting-session check below and
  // projectSession both need the pending tool call.
  const pendingById = new Map(
    tracked.map((s): [string, ReturnType<typeof pendingToolCall>] => {
      const job = parkedJobs.get(s.id);
      return [s.id, pendingToolCall(s.id) ?? (job ? pendingToolCall(job) : null)];
    }),
  );
  // Attached sessions never get a pending-file (the PreToolUse hook exits neutral so the
  // instant desk prompt shows) — so a phone-approvable permission prompt must be sourced
  // from the live pane. For each WAITING session with no file-pending and no open question,
  // flag it with the same predicates the conversation's cards use (resolveApproval /
  // resolveDialog), so the row's badge never promises a card that doesn't render.
  // Captures are independent per pane — run them concurrently.
  const dialogIds = new Set<string>();
  await Promise.all(
    tracked.map(async (s) => {
      if (s.status !== "waiting" || approvalIds.has(s.id) || !s.tmuxPane) return;
      const pt = pendingById.get(s.id) ?? null;
      if (pt?.name === "AskUserQuestion" && pt.question) return;
      const capture = await capturePane(s.tmuxPane.paneId);
      if (isAttachedApproval(pt, capture)) approvalIds.add(s.id);
      else if (resolveDialog(await nativeStatus(s.id), null, pt, capture)) dialogIds.add(s.id);
    }),
  );
  // Apply the cached AI name, mirroring the TUI/tmux.
  for (const s of tracked) s.name = getSessionName(s.id, nameCache) || s.name;
  // Disambiguate same-repo name collisions with a " 2"/" 3" suffix, matching the TUI/tmux.
  const dnMap = disambiguateByRepo(
    tracked.map((s) => ({ id: s.id, name: s.name, repo: s.repo })),
    nameOrder(nameCache),
  );
  // Apply the suffixed name onto the projection so the phone's name-first row title
  // (listTitle = s.name || s.label) shows ` 2`/` 3`, matching the TUI/tmux.
  for (const s of tracked) s.name = dnMap.get(s.id) ?? s.name;
  // Restore state for archived sessions only (disk checks) — computed in an async pass
  // before the sync `.map()`, mirroring the approvalIds loop above.
  const restorableMap = new Map<string, RestoreState>();
  await Promise.all(
    tracked
      .filter((s) => s.status === "archived")
      .map(async (s) => {
        restorableMap.set(s.id, await restoreState(s.id, s.repoPath, s.baseRepoPath));
      }),
  );
  // Pending-script counts for sessions with a live Claude process only: without one the
  // task runner is gone, no notification can ever arrive, and a stale "pending" would
  // badge a dead session forever. Cached by (size, mtime) in pendingScriptsAt, so an
  // unchanged transcript costs one stat here.
  // A parked job's scripts run in the session's pane but are recorded in the JOB's
  // transcript, so both are counted against the session the phone lists.
  const scriptCounts = new Map<string, number>();
  const leads = new Map<string, BackgroundLead>();
  await Promise.all(
    tracked
      .filter((s) => s.status === "running" || s.status === "ready" || s.status === "waiting")
      .map(async (s) => {
        const ids = [s.id, parkedJobs.get(s.id)].filter((id): id is string => !!id);
        const paths = (await Promise.all(ids.map((id) => resolveTranscriptPath(id)))).filter((p): p is string => !!p);
        const tasks = (await Promise.all(paths.map(pendingScriptsAt))).flat();
        // Running agents from their own files, the sheet's source: an agent resumed with
        // SendMessage has no Agent launch in the parent transcript to count.
        const agents: BackgroundTask[] = (await Promise.all(ids.map(async (id) => listSubagents(await resolveTranscriptPaths(id)))))
          .flat()
          .filter((a) => a.status === "running")
          .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))
          .map((a) => ({ toolUseId: a.agentId, kind: "agent", label: a.description || a.agentType, status: "pending" }));
        if (tasks.length > 0) scriptCounts.set(s.id, tasks.length);
        const lead = await backgroundLead([...tasks, ...agents]);
        // The workflow's total, read off the pane capture status detection already took.
        if (lead?.kind === "workflow" && lead.progress && s.lastCapture) {
          const total = screenTotal(s.lastCapture, lead.label, lead.progress.done);
          if (total !== undefined) lead.progress = { ...lead.progress, total };
        }
        if (lead) leads.set(s.id, lead);
      }),
  );
  const value = tracked.map((s) =>
    projectSession(
      s,
      pendingById.get(s.id) ?? null,
      approvalIds,
      dialogIds,
      !!(s.tmuxPane && unread.has(s.tmuxPane.paneId)),
      !!(s.tmuxPane && held.has(s.tmuxPane.paneId)),
      restorableMap.get(s.id),
      scriptCounts.get(s.id),
      leads.get(s.id),
    ),
  );
  // Inbox (ADR 0013): the store decides every row's section (composeSessions →
  // orderInboxRows); the bridge contributes only row detail, joined by id. Inbox rows
  // come first in section order and carry `inbox` meta; rows without a store row (idle
  // panes, 24h-window archived) follow untagged — they never render in the home list,
  // but still back the client's by-id lookups (open session, attention queue).
  let rows: SessionRow[] = value;
  let inboxStale = true;
  const store = getInboxStore();
  if (store) {
    try {
      const composed = composeSessions(store);
      const snapAt = store.loadSnapshot().map((r) => r.updatedAt);
      inboxStale = snapAt.length === 0 || Math.max(...snapAt) < now - 10_000;
      const trackedIds = new Set(tracked.map((s) => s.id));
      for (const id of firstSeenAt.keys()) if (!trackedIds.has(id)) firstSeenAt.delete(id);
      const firstSeen = (id: string): number => {
        const v = firstSeenAt.get(id);
        if (v !== undefined) return v;
        firstSeenAt.set(id, now);
        return now;
      };
      // a pane-less session the store archived is done (its pane was closed, or `e`):
      // a question left open in its hook log must not pull it back into Needs You
      const archivedIds = store.archivedAt();
      const discovery = new Map<string, DiscoverySeen>(
        tracked.map((s) => {
          const pt = pendingById.get(s.id);
          return [
            s.id,
            {
              status: s.status,
              live: !!s.tmuxPane,
              needsYou:
                !(!s.tmuxPane && archivedIds.has(s.id)) &&
                (!!(s.tmuxPane && unread.has(s.tmuxPane.paneId)) ||
                  approvalIds.has(s.id) ||
                  dialogIds.has(s.id) ||
                  (pt?.name === "AskUserQuestion" && !!pt.question)),
              since: s.lastTurnAt?.getTime() ?? firstSeen(s.id),
            },
          ];
        }),
      );
      const projected = new Map(value.map((r) => [r.id, r]));
      const groups = sessionGroups(store.links(), [...value, ...composed]);
      const handoffs = store.pendingHandoffs();
      const ordered: SessionRow[] = [];
      const seen = new Set<string>();
      for (const row of orderInboxRows(composed, discovery, now)) {
        seen.add(row.id);
        row.meta.group = groups.get(row.id);
        row.meta.handoff = pendingHandoff(handoffs.get(row.id));
        const detail = projected.get(row.id) ?? (row.snapshot ? await projectSnapshotOnly(row.snapshot, row.meta.since) : null);
        if (detail) ordered.push({ ...detail, inbox: row.meta });
      }
      for (const r of value) if (!seen.has(r.id)) ordered.push(r);
      rows = ordered;
    } catch (err) {
      traceCatch(err);
      // store unreadable this pass — serve the untagged discovery rows, flagged stale
    }
  }
  const payload = { sessions: rows, inboxStale };
  sessionsCache = { ts: now, value: payload };
  if (PRIMARY) maybeGenerateNames(tracked, nameCache); // fire-and-forget; refreshes via SSE
  return payload;
}

// --- Background AI naming -------------------------------------------------
// Generate tmux-style names for unnamed AND drifted sessions, reusing the monitor's
// generateAIName + the shared name cache and skip file. Drift refresh matters here:
// the monitor only ticks while a tmux client is attached, so on a phone-only day the
// bridge is the sole naming authority. Lock-coordinated so the bridge and monitor
// never double-name; every attempt (success or failure) starts a cooldown — long
// for renames (drift-thrash guard), short for still-unnamed sessions.

let namingActive = false;
const NAMING_BATCH = 3; // keep concurrent `claude -p` low so cold starts don't starve past the timeout
const PROJECTS_DIR = `${homedir()}/.claude/projects`;

function maybeGenerateNames(sessions: Session[], cache: NameCache): void {
  if (namingActive) return;
  namingActive = true;
  let locked = false;
  void (async () => {
    try {
      const skips = await loadNamingSkips();
      const todo = sessions
        .filter(
          (s) =>
            s.id &&
            !inNamingCooldown(skips, s.id, cache) &&
            (s.firstPrompt || s.summary || s.lastPrompt) &&
            needsNaming(cache, s.id, s.lastPrompt || s.summary || ""),
        )
        .slice(0, NAMING_BATCH);
      if (todo.length === 0) return;
      locked = await acquireNamingLock();
      if (!locked) return; // monitor is naming — skip this cycle
      const named: Array<[id: string, name: string, source: string, bytes: number]> = [];
      await Promise.all(
        todo.map(async (s) => {
          const { transcriptBytes, ...extras } = await readNamingExtras(s.repoPath, s.id);
          const name = await generateAIName({
            sessionId: s.id,
            firstPrompt: s.firstPrompt,
            summary: s.summary,
            lastPrompt: s.lastPrompt,
            ...extras,
            // Transcript branch over live HEAD (see the monitor's note).
            branch: extras.dominantBranch || s.branch,
            siblingNames: sessions
              .filter((o) => o.id !== s.id && o.repoPath === s.repoPath)
              .map((o) => cache.names[o.id] ?? "")
              .filter(Boolean),
            // Withheld once the session has outgrown its name, so a stale one can
            // self-correct instead of anchoring forever (see `shouldRebaseline`).
            currentName: shouldRebaseline(cache, s.id, transcriptBytes) ? undefined : cache.names[s.id],
            // Nothing awaits this loop, so it can outwait haiku's latency spikes
            // (draws measured 5–35s) that killed every draw at the 15s default.
            timeoutMs: BACKGROUND_NAMING_TIMEOUT_MS,
          });
          // Cooldown on success too — the post-rename guard against drift-thrash.
          await setNamingSkip(s.id);
          if (name) named.push([s.id, name, s.lastPrompt || s.summary || s.firstPrompt, transcriptBytes]);
        }),
      );
      if (named.length > 0) {
        // Reload under the lock so we merge onto any names the monitor wrote meanwhile.
        const fresh = await loadNameCache();
        fresh.sizes ??= {};
        for (const [id, name, source, bytes] of named) {
          fresh.names[id] = name;
          // Written so the monitor's drift check agrees on what this name was
          // based on — without it, the monitor re-names every bridge-named session.
          fresh.sources[id] = source;
          fresh.sizes[id] = bytes;
        }
        await pruneNameCacheIfLarge(fresh, PROJECTS_DIR);
        await saveNameCache(fresh);
        kickSessionsPush(); // re-project + push with the new names
      }
    } catch (err) {
      traceCatch(err);
      // naming is best-effort — never let it crash the server
    } finally {
      if (locked) await releaseNamingLock();
      namingActive = false;
    }
  })();
}

// ---------------------------------------------------------------------------
// SSE — versioned state push (src/bridge/stream.ts owns the registry/protocol).
// Connect delivers a `sessions` snapshot (+ the device's subscribed transcript),
// so a foregrounding phone paints correct state in one round-trip. Heartbeat
// every 15s (iOS drops idle background sockets ~30s).
// ---------------------------------------------------------------------------

// Liveness marker for the focus-aware question-intercept hook: its mtime is the only
// on-disk signal that a phone is actually connected (the `clients` set is in-memory).
// The hook holds an AskUserQuestion for 600s ONLY when this marker is fresh (≤40s old),
// so nobody's-phone-connected never causes a 600s stall. Never crash the bridge.
const BRIDGE_CONSUMER = `${PATHS.dir}/bridge-consumer`;
// A live dev bridge is not the phone: it never writes these markers.
function touchMarker(path: string): void {
  if (!OWNS_HOME) return;
  try {
    closeSync(openSync(path, "w")); // create/truncate → bumps mtime to now
  } catch (err) {
    traceCatch(err);
    /* marker is best-effort */
  }
}
function clearMarker(path: string): void {
  if (!OWNS_HOME) return;
  try {
    unlinkSync(path);
  } catch (err) {
    traceCatch(err);
    /* already gone */
  }
}

// Per-device liveness markers (consumers/<deviceId>) — the push-suppression signal.
// Additive to the aggregate BRIDGE_CONSUMER above, which both PreToolUse holds
// (approval and question) read and which must keep its exact semantics.
function touchDeviceConsumer(deviceId: string): void {
  if (!OWNS_HOME) return;
  try {
    mkdirSync(CONSUMERS_DIR, { recursive: true });
  } catch (err) {
    traceCatch(err);
    /* marker is best-effort */
  }
  touchMarker(`${CONSUMERS_DIR}/${deviceId}`);
}
function clearDeviceConsumer(deviceId: string): void {
  clearMarker(`${CONSUMERS_DIR}/${deviceId}`);
}

/** One `client-error:` journal line for a reported error, or null for an entry that isn't one. */
function clientErrorLine(e: unknown, device: string | undefined): string | null {
  if (!isRecord(e)) return null;
  const entry: Untrusted<ClientError> = e;
  if ((entry.kind !== "error" && entry.kind !== "rejection") || typeof entry.message !== "string") return null;
  const capped = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
  const C = CLIENT_ERROR_FIELD_CAPS;
  const fields = {
    device,
    kind: entry.kind,
    at: capped(entry.at, C.at),
    screen: capped(entry.screen, C.screen),
    build: capped(entry.build, C.build),
    message: capped(entry.message, C.message),
    source: capped(entry.source, C.source),
    stack: capped(entry.stack, C.stack),
  } satisfies Record<keyof ClientError | "device", unknown>; // a new ClientError field fails here until it's logged
  return `client-error: ${JSON.stringify(fields)}`;
}

/** One debug.log line for a phone's caught error, or null for an entry that isn't one. */
function caughtErrorLine(e: unknown, device: string): string | null {
  if (!isRecord(e)) return null;
  const entry: Untrusted<CaughtError> = e;
  if (typeof entry.site !== "string" || typeof entry.message !== "string") return null;
  const C = CAUGHT_FIELD_CAPS;
  const oneLine = (v: string, max: number) => firstLine(v.slice(0, max));
  const repeats = typeof entry.repeats === "number" ? repeatsNote(Math.floor(entry.repeats)) : "";
  const at = typeof entry.at === "string" ? ` at ${oneLine(entry.at, C.at)}` : "";
  return `caught phone ${device} ${oneLine(entry.site, C.site)}${at}: ${oneLine(entry.message, C.message)}${repeats}`;
}

/** The validated device identity a portkey client sends on every request. */
function deviceOf(req: Request): string | undefined {
  const d = req.headers.get("x-claude0-device");
  return isValidDeviceId(d) ? d : undefined;
}

/**
 * Invalidate the /sessions projection and kick one recompute; the recompute
 * pushes the fresh payload to every stream client when it differs from the last
 * pushed one (dedupe lives in stream.pushSessions). This replaces the old
 * `session-changed` doorbell: the push carries the data, so clients apply
 * instead of refetching. A sessionId additionally schedules a transcript push
 * for that session's subscribers.
 */
const IDLE_RECOMPUTE_MS = 15_000;
let idleRecompute: ReturnType<typeof setTimeout> | null = null;

function kickSessionsPush(sessionId?: string): void {
  // Fixtures mode: the canned payload IS the state — never let a real recompute
  // (whose discovery output would differ) get pushed over it.
  if (FIXTURES) {
    if (sessionId) scheduleTranscriptPush(sessionId);
    return;
  }
  // No stream client: hook events fire on every tool call in every session (~40 full
  // recomputes/min measured), and nobody receives the push. Recompute at most every
  // IDLE_RECOMPUTE_MS so naming (ADR 28) and the cached payload still move; a phone
  // connecting gets that cached copy at once and a fresh recompute behind it.
  if (stream.clientCount() === 0) {
    if (!PRIMARY) {
      sessionsCache = null;
      return;
    }
    idleRecompute ??= setTimeout(() => {
      idleRecompute = null;
      void startSessionsRefresh().catch((err: unknown) => {
        traceCatch(err);
      });
    }, IDLE_RECOMPUTE_MS);
    if (sessionId) scheduleTranscriptPush(sessionId);
    return;
  }
  sessionsCache = null;
  if (sessionsRefreshing) {
    // A compute is mid-flight and won't see this change (turn-end bursts: the Stop
    // event lands while the last PostToolUse's compute runs) — run one more after
    // it. Concurrent chains dedupe: the first re-kick claims the slot, the rest join.
    void sessionsRefreshing
      .catch((err: unknown) => {
        traceCatch(err);
      })
      .then(
        () =>
          void startSessionsRefresh().catch((err: unknown) => {
            traceCatch(err);
          }),
      );
  } else {
    void startSessionsRefresh().catch((err: unknown) => {
      traceCatch(err);
    });
  }
  if (sessionId) scheduleTranscriptPush(sessionId);
}

// Per-session transcript pushes: hook events (already debounced 150ms upstream, in
// watchEvents) and the per-subscription JSONL watcher (100ms, about Claude's gap between
// a burst's records) both funnel here; one compose serves every subscribed device with
// its own delta. Earliest deadline wins: a later event never postpones a pending push,
// so no push waits longer than its own delay, however busy the session's writes are.
const txPushTimers = new Map<string, { due: number; timer: ReturnType<typeof setTimeout> }>();
function scheduleTranscriptPush(sessionId: string, delayMs = 0): void {
  if (!stream.hasSubscribers(sessionId)) return;
  const due = Date.now() + delayMs;
  const pending = txPushTimers.get(sessionId);
  if (pending && pending.due <= due) return;
  if (pending) clearTimeout(pending.timer);
  const timer = setTimeout(() => {
    txPushTimers.delete(sessionId);
    void pushTranscriptNow(sessionId);
  }, delayMs);
  txPushTimers.set(sessionId, { due, timer });
}

// One compose in flight per session: a compose of a long transcript (~150–250ms on a
// 60MB JSONL) outlasts the push delays, and two overlapping ones could finish out of
// order and push an older thread over a newer one. A push asked for mid-compose runs
// once, after it. Value = whether a re-run was asked for.
const txComposing = new Map<string, boolean>();
const PUSH_TRACE_BYTES = 200_000;
async function pushTranscriptNow(sessionId: string): Promise<void> {
  if (!stream.hasSubscribers(sessionId)) return;
  if (txComposing.has(sessionId)) {
    txComposing.set(sessionId, true);
    return;
  }
  txComposing.set(sessionId, false);
  try {
    const payload = FIXTURES ? fixtureTranscript(sessionId) : await composeTranscriptPayload(sessionId);
    if (payload) {
      const turns = Array.isArray(payload.turns) ? payload.turns.length : 0;
      for (const f of stream.pushTranscript(sessionId, payload)) {
        // A big frame on the never-compressed stream — sizes and counts only, never content.
        if (f.bytes >= PUSH_TRACE_BYTES) console.error(`push-trace: ${JSON.stringify({ ...f, turns })}`);
      }
    }
  } catch (err) {
    traceCatch(err);
    // compose failed this pass — the next change (or the client's fallback GET) covers it
  } finally {
    const again = txComposing.get(sessionId);
    txComposing.delete(sessionId);
    if (again) void pushTranscriptNow(sessionId);
  }
}

// One JSONL watcher per subscribed device: the transcript grows mid-turn with no
// hook event (streamed assistant text, queue consumption), and this is what makes
// those pushes live. Watches the PARENT dir filtered to the file's basename —
// fs.watch on the file itself breaks on atomic rename-replace, and the file may
// not exist yet at all (a fork before its first turn).
const subWatchers = new Map<string, FSWatcher>();
// Per-device call generation: an older watchSubscription call whose async path
// resolution finishes AFTER a newer call must never install its watcher — a
// subscription-equality check alone can't tell A→B→A apart from plain A.
const subWatcherGen = new Map<string, number>();
async function watchSubscription(deviceId: string, sessionId: string | null): Promise<void> {
  const gen = (subWatcherGen.get(deviceId) ?? 0) + 1;
  subWatcherGen.set(deviceId, gen);
  const old = subWatchers.get(deviceId);
  if (old) {
    subWatchers.delete(deviceId);
    try {
      old.close();
    } catch (err) {
      traceCatch(err);
    }
  }
  if (!sessionId || FIXTURES) return;
  try {
    const txId = (await parkedJobSessions()).get(sessionId) ?? sessionId;
    const path = await resolveTranscriptPath(txId);
    if (!path) return; // no file yet — hook-event pushes still cover it
    const cut = path.lastIndexOf("/");
    const dir = path.slice(0, cut);
    const base = path.slice(cut + 1);
    const w = watch(dir, (_event, filename) => {
      if (filename === base) scheduleTranscriptPush(sessionId, 100);
    });
    // A newer call superseded this one while the path resolved — never leak a watcher.
    if (subWatcherGen.get(deviceId) === gen) subWatchers.set(deviceId, w);
    else w.close();
  } catch (err) {
    traceCatch(err);
    // watcher is an enhancement — hook events + safety polls still drive pushes
  }
}

/**
 * After an interrupt, wait for Claude's native status to leave "running" (busy→idle
 * ~1.5s later) and push so clients see the now-"ready" status. `nativeStatus`
 * has a ~1s cache TTL, so ~500ms polling is the practical resolution floor; ~3.5s of
 * budget covers the flip. Always pushes on exit (even at timeout) so a missed
 * native write doesn't strand the client on the stale "running". Fire-and-forget.
 */
function reconcileAfterInterrupt(id: string): void {
  void (async () => {
    try {
      for (let i = 0; i < 7; i++) {
        await Bun.sleep(500);
        const status = await nativeStatus(id);
        if (status && status !== "running") break;
      }
    } catch (err) {
      traceCatch(err);
    }
    kickSessionsPush(id);
  })();
}

function streamResponse(deviceId?: string): Response {
  let self: ReadableStreamDefaultController;
  const body = new ReadableStream({
    start(controller) {
      self = controller;
      stream.addClient(controller, deviceId);
      touchMarker(BRIDGE_CONSUMER); // a phone is now connected — mark it fresh
      if (deviceId) touchDeviceConsumer(deviceId); // this device is watching live
      controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      // Snapshot-on-connect, to THIS controller only: the current sessions payload
      // (plus a fresh recompute behind it). No transcript here — the client re-declares
      // its subscription on every open, carrying the rev it holds, and that request
      // decides between a snapshot and a zero-turn append.
      const cached = FIXTURES ? fixtureSessions() : sessionsCache?.value;
      const cachedAt = sessionsCache?.ts ?? Date.now();
      if (cached) stream.pushSessions(cached, cachedAt, controller);
      // An old snapshot keeps this client's pill on "syncing" until a fresher computedAt
      // reaches it, and the broadcast below dedupes an unchanged recompute away — so
      // send the recompute to this client directly.
      const oldSnapshot = !!cached && Date.now() - cachedAt >= SESSIONS_MAX_STALE_MS;
      if (!FIXTURES)
        void startSessionsRefresh()
          .then((value) => {
            if (oldSnapshot) stream.pushSessions(value, sessionsCache?.ts ?? Date.now(), controller);
          })
          .catch((err: unknown) => {
            traceCatch(err);
          });
    },
    cancel() {
      if (stream.removeClient(self) === 0) clearMarker(BRIDGE_CONSUMER); // last phone gone — go stale now
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

// ---------------------------------------------------------------------------
// Transcript composition — shared by the GET route and the stream pusher, so
// both surfaces always agree on the payload shape.
// ---------------------------------------------------------------------------

// Real awaiting-decision approval (blocking hook), NOT the in-flight pendingTool —
// so Allow/Deny only appears when a decision is genuinely required. Detached sessions
// surface it via the pending-file; an ATTACHED session has no file, so confirm a
// permission prompt is live on the pane and synthesize the same card shape from the
// pending tool call (identical Allow/Deny UI; /decision drives the keys instead).
function resolveApproval(
  txId: string,
  id: string,
  pt: ReturnType<typeof pendingToolCall>,
  pane: string | null,
  capture: string,
): ApprovalCard | null {
  let approval: PendingApproval | null = listPendingApprovals().find((a) => a.sessionId === txId) ?? null;
  if (!approval && pane && pt && isAttachedApproval(pt, capture)) {
    approval = {
      sessionId: id,
      ts: 0,
      tool: pt.name,
      tool_use_id: pt.toolUseId,
      input: loggedToolInput(txId, pt.toolUseId),
    };
  }
  if (!approval) return null;
  const input = approval.input;
  const command = input && typeof input === "object" && "command" in input ? input.command : undefined;
  const snooze = approval.tool === "Bash" && typeof command === "string" ? snoozeSelfRequest(command, Date.now()) : null;
  return snooze ? { ...approval, snooze } : approval;
}

/**
 * An attached tool approval: a permission prompt on the pane asking about the pending tool
 * call. Any other prompt (a subagent's) goes to the dialog card, read off the pane.
 */
function isAttachedApproval(pt: ReturnType<typeof pendingToolCall>, capture: string): boolean {
  return !!pt && !(pt.name === "AskUserQuestion" && pt.question) && isPermissionPrompt(capture) && promptIsFor(capture, pt);
}

// A Claude Code dialog covering the input box (model-switch confirm, a /model picker left
// open, a permission prompt with no pending tool behind it or raised by a subagent), when `liveDialog` accepts it
// for Claude's native status and neither a question nor an approval explains it — those
// have their own cards.
function resolveDialog(status: SessionStatus | null, approval: unknown, pt: ReturnType<typeof pendingToolCall>, capture: string) {
  if (approval || (pt?.name === "AskUserQuestion" && pt.question)) return null;
  return liveDialog(status, capture);
}

/**
 * The full transcript payload for a session — the whole active branch
 * (reconstructed leaf→root; a rewind can shrink the conversation) plus the
 * volatile pane/hook state (approval, statusline, permission mode). While a live
 * parked job (kind:"bg") owns this session's pane, the conversation on screen
 * belongs to the JOB session — answer with its transcript + hook state.
 * Pane-scoped fields (capture, statusline) stay on the listed id, whose pane it is.
 */
// `compacting: true` while a compaction runs — the transcript shows nothing of it until it
// ends — plus `compactingSince` (ISO), when its PreCompact was logged, for the elapsed.
// Shipped only while true: an omitted volatile field means cleared.
async function compactingField(txId: string): Promise<Pick<TranscriptPayload, "compacting" | "compactingSince">> {
  const inFlight = compactionInFlight(txId);
  if (!inFlight || (await nativeStatus(txId)) !== "running") return {};
  return { compacting: true, compactingSince: inFlight.since ? new Date(inFlight.since).toISOString() : undefined };
}

async function composeTranscriptPayload(id: string): Promise<TranscriptPayload> {
  const txId = (await parkedJobSessions()).get(id) ?? id;
  // Transcript read and pane resolution share no state — overlap them.
  const [tx, pane] = await Promise.all([getTranscript(txId), resolveSessionPane(id)]);
  // One capture serves the permission-prompt check, the dialog scrape and the statusline.
  const capture = pane ? await capturePane(pane) : "";
  const pt = pendingToolCall(txId);
  const approval = resolveApproval(txId, id, pt, pane, capture);
  const dialog = pane ? resolveDialog(await nativeStatus(id), approval, pt, capture) : null;
  // The live statusline + permission mode, scraped from the pane (the only faithful
  // source for the user's custom statusline and the auto/plan mode).
  const statusline = pane ? await readPaneStatusline(pane, capture) : {};
  if (tx.pendingScripts) tx.pendingScripts = withScreenTotals(tx.pendingScripts, capture);
  const draft = pane ? await macDraft(txId, pane) : null;
  return {
    ...tx,
    approval,
    dialog,
    ...statusline,
    macDraft: draft,
    ...(await compactingField(txId)),
    autoCompactWindow: await autoCompactWindow(),
    contextWindow: contextWindow(txId, statusline.statusline),
  };
}

/**
 * Tail-first initial paint: `?tail=<n>` trims the payload to the last n turns,
 * marked `partial: true` and stripped of `rev` — a partial copy must never
 * satisfy the `?rev=` short-circuit or be held by the client as a full
 * revision. A payload already at or under n turns passes through untouched
 * (full, `rev` kept, no `partial`), as does any out-of-bounds or garbage `n`.
 */
export function applyTail(payload: TranscriptPayload, tailParam: string | null): TranscriptPayload {
  const n = Number(tailParam);
  if (!tailParam || !Number.isInteger(n) || n < 1 || n > 500) return payload;
  const turns = payload.turns;
  if (!Array.isArray(turns) || turns.length <= n) return payload;
  const { rev: _rev, ...rest } = payload;
  return { ...rest, turns: turns.slice(-n), partial: true };
}

// One source of truth for the transcript route: the FIXTURES early-return must keep
// matching exactly what the real handler below matches, or `?tail` silently diverges
// between demo and production.
const TRANSCRIPT_PATH = /^\/sessions\/([^/]+)\/transcript$/;
// An image block's bytes, by the `ref` its transcript marker carries ("<uuid>/<index>").
const IMAGE_PATH = /^\/sessions\/([^/]+)\/image\/([^/]+\/\d+)$/;

// Shell-sheet scrollback: the last runs, oldest first. Process memory only (see the route).
const shellRuns: ShellRun[] = [];
let shellBusy = false; // one command at a time — the phone shows one pending bubble

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  // --- Public: static shell (carries no secret/data) ---
  const staticFile = STATIC[path];
  if (method === "GET" && staticFile) return await staticResponse(staticFile);

  // --- Everything below is protected (request-guard.ts) ---
  const verdict = await guard(req);
  if (verdict !== "ok") return json({ ok: false, reason: verdict } satisfies GuardRefusal, 403);

  if (method === "GET" && path === "/checkout") return json({ dir: CHECKOUT_DIR, head: CHECKOUT_HEAD });

  // Fixture misses must never reach real actions. Only share the stream protocol and diagnostics.
  if (FIXTURES) {
    // The canned transcript honors `?tail` too — this branch returns before the
    // real transcript handler below, and the design loop needs the partial paint.
    const fixtureTx = method === "GET" ? path.match(TRANSCRIPT_PATH)?.[1] : undefined;
    if (fixtureTx !== undefined) return json(applyTail(fixtureTranscript(fixtureTx), url.searchParams.get("tail")));
    const fixture = fixtureData(method, path, url.searchParams);
    if (fixture !== undefined) return json(fixture);
    const shared =
      (method === "GET" && path === "/stream") ||
      (method === "POST" &&
        ["/stream/open", "/push/goodbye", "/net/trace", "/client/errors", "/client/caught", "/dictation/trace", "/viewport/trace"].includes(
          path,
        ));
    if (!shared) return json({ ok: false, reason: "no-fixture" } satisfies Refusal, 404);
  }
  if (!PRIMARY && path.startsWith("/push/") && path !== "/push/goodbye")
    return json({ ok: false, reason: "push-disabled" } satisfies Refusal, 403);

  if (method === "GET" && path === "/sessions") return json(await sessionsPayload());
  if (method === "GET" && path === "/pending") return json(listPendingApprovals());
  // EventSource can't set headers, so the deviceId rides a query param here.
  if (method === "GET" && path === "/stream") {
    const d = url.searchParams.get("device");
    return streamResponse(isValidDeviceId(d) ? d : undefined);
  }

  // --- Web Push: per-device subscriptions (see core/web-push.ts) ---
  if (method === "GET" && path === "/push/vapid-key") {
    try {
      return json({ key: await getVapidPublicKey() } satisfies PushVapidKey);
    } catch (err) {
      traceCatch(err);
      // Keypair generation/persist failed — refuse rather than hand out a key
      // that won't survive the process (the client retries on next launch).
      return json({ ok: false, reason: "vapid-unavailable" } satisfies Refusal, 500);
    }
  }
  if (method === "POST" && path === "/push/subscribe") {
    const body = await jsonBody<PushSubscribeRequest>(req);
    const sub: Untrusted<PushSubscribeRequest["subscription"]> | undefined = isRecord(body.subscription) ? body.subscription : undefined;
    const keys: Untrusted<PushSubscribeRequest["subscription"]["keys"]> | undefined = isRecord(sub?.keys) ? sub.keys : undefined;
    if (
      !isValidDeviceId(body.deviceId) ||
      typeof sub?.endpoint !== "string" ||
      !sub.endpoint.startsWith("https://") ||
      typeof keys?.p256dh !== "string" ||
      typeof keys.auth !== "string"
    ) {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    saveSubscription(body.deviceId, {
      endpoint: sub.endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });
    return json({ ok: true });
  }
  // Server-truth for the client's launch check — pushManager.getSubscription()
  // can't see a server-side prune (404/410/VAPID-mismatch), so the client asks.
  if (method === "GET" && path === "/push/subscribed") {
    const d = url.searchParams.get("device");
    return json({ subscribed: isValidDeviceId(d) && getSubscription(d) !== null } satisfies PushSubscribed);
  }
  // Which sessions we pushed to this device lately, so the page can tell a
  // notification tap from a manual app open (it diffs this against the shade —
  // see shared/tap-target.js). Delete-on-read: one push, one attribution.
  if (method === "GET" && path === "/push/recent") {
    const d = url.searchParams.get("device");
    return json({ pushes: isValidDeviceId(d) ? takeRecentPushes(d) : {} } satisfies PushRecent);
  }
  // sendBeacon target fired on visibilitychange→hidden: the client closes its
  // EventSource FIRST (so no heartbeat re-touches the marker on a lingering
  // socket), then beacons. Body is text/plain (sendBeacon can't set headers).
  if (method === "POST" && path === "/push/goodbye") {
    const d = (
      await req.text().catch((err: unknown) => {
        traceCatch(err);
        return "";
      })
    ).trim();
    if (isValidDeviceId(d)) {
      clearDeviceConsumer(d);
      // Backgrounded = not watching: drop the transcript subscription (and its JSONL
      // watcher). The client re-subscribes on foreground via /stream/open.
      stream.subscribe(d, null);
      void watchSubscription(d, null);
    }
    return json({ ok: true });
  }
  if (method === "GET" && path === "/repos") return json(await cachedRepos(""));
  if (method === "GET" && path === "/history") return json(await historyPayload(url.searchParams, await historyEntries()));

  // New session: launch `claude` in a new tmux window for the chosen repo (TUI `n`).
  // --- Shell runner (portkey's shell sheet): one command in, its output out ---
  // Runs are kept in memory only — a pasted line can carry a credential, so neither the
  // scrollback nor the log ever holds the command text.
  if (method === "GET" && path === "/shell")
    return json({ runs: shellRuns } satisfies ShellScrollback, 200, { "cache-control": "no-store" });
  if (method === "POST" && path === "/shell") {
    const body = await jsonBody<ShellRequest>(req);
    if (typeof body.command !== "string" || !body.command.trim())
      return json({ ok: false, reason: "bad-args" } satisfies ShellRefusal, 400);
    if (shellBusy) return json({ ok: false, reason: "busy" } satisfies ShellRefusal, 409);
    shellBusy = true;
    try {
      const run = await runShell(body.command);
      shellRuns.push(run);
      if (shellRuns.length > SHELL_HISTORY) shellRuns.splice(0, shellRuns.length - SHELL_HISTORY);
      console.error(`shell: exit ${run.exit ?? "killed"} in ${run.ms}ms`);
      return json({ ok: true, run } satisfies ShellRunReply, 200, { "cache-control": "no-store" });
    } finally {
      shellBusy = false;
    }
  }

  if (method === "POST" && path === "/sessions/new") {
    const body = await jsonBody<NewSessionRequest>(req);
    if (typeof body.path !== "string" || typeof body.name !== "string") {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    // The phone mints the id so a launch whose response the network lost is still found by it.
    const sid = body.sessionId ?? crypto.randomUUID();
    if (typeof sid !== "string" || !isValidSessionId(sid)) return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    return sendResult(await createSession(body.path, body.name, sid));
  }

  const transcript = path.match(TRANSCRIPT_PATH);
  if (method === "GET" && transcript) {
    const id = decodeURIComponent(transcript[1]!);
    // Same shape check as /stream/open (and enforced again inside the resolver): a
    // metacharacter id must 400, not glob its way into other sessions' transcripts.
    if (!isValidSessionId(id)) return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    // Fast path: the client holds this exact transcript revision (`?rev=`), so skip rebuilding
    // and re-shipping the turns — the payload that scales with thread length. Everything
    // that can change WITHOUT the file changing still ships fresh: the pending
    // tool/question (hook events log), approval + statusline + Mac draft (pane scrape), the
    // subagent list (separate per-agent files — an agent finishing doesn't bump the
    // session file), and the pending scripts (runner liveness, agents' files, workflow
    // run dirs, the screen-read workflow total). The client merges these over its held turns.
    const wantRev = url.searchParams.get("rev");
    if (wantRev) {
      const txId = (await parkedJobSessions()).get(id) ?? id;
      const at = await transcriptRevAt(txId);
      if (at && at.rev === wantRev) {
        const [pane, subagents, pendingScripts] = await Promise.all([
          resolveSessionPane(id),
          listSubagents(at.paths),
          pendingScriptsFor(at.paths, at.liveSince),
        ]);
        const capture = pane ? await capturePane(pane) : "";
        const pt = pendingToolCall(txId);
        const statusline = pane ? await readPaneStatusline(pane, capture) : {};
        const approval = resolveApproval(txId, id, pt, pane, capture);
        return json({
          unchanged: true,
          rev: at.rev,
          ...pendingToolFields(pt),
          subagents, // always present here ([] clears) — the client overwrites its copy
          pendingScripts: pendingScripts.length > 0 ? withScreenTotals(pendingScripts, capture) : undefined, // omitted clears, as in the full payload
          approval,
          dialog: pane ? resolveDialog(await nativeStatus(id), approval, pt, capture) : null,
          ...statusline,
          macDraft: pane ? await macDraft(txId, pane) : null,
          ...(await compactingField(txId)),
          autoCompactWindow: await autoCompactWindow(),
          contextWindow: contextWindow(txId, statusline.statusline),
        } satisfies TranscriptUnchanged);
      }
    }
    const payload = applyTail(await composeTranscriptPayload(id), url.searchParams.get("tail"));
    // Remembers the rev for the subscribe that follows (it may declare it after it moved on).
    // `delta` is the client's opt-in: a shell cached from before it would read an append as
    // an empty thread.
    return json(stream.transcriptGetBody(id, payload, url.searchParams.has("delta") ? wantRev : null));
  }

  const report = path.match(/^\/reports\/([^/]+)(?:\/([1-9]\d?))?$/); // readReport validates the id
  if (method === "GET" && report) {
    const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
    const id = report[1]!;
    if (report[2]) {
      const image = await reportImage(id, Number(report[2]));
      if (!image) return json({ ok: false }, 404, headers);
      return new Response(image.file, { headers: { ...headers, "content-type": image.type } });
    }
    const saved = await readReport(id);
    if (!saved) return json({ ok: false }, 404, headers);
    const { images } = saved;
    if (url.searchParams.has("images")) return json({ images } satisfies ReportImages, 200, headers);
    const { turns } = await getTranscript(saved.sessionId);
    const origin = new URL(saved.url).origin;
    const found = reportReply(
      exchanges(
        turns.map((turn, i) => ({ turn, i })),
        isPromptTurn,
      ),
      saved.url,
      origin,
    );
    const prompt = found?.prompt?.turn.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    return json({ images, prompt, reply: found?.reply, origin } satisfies ReportResponse, 200, headers);
  }

  const image = path.match(IMAGE_PATH);
  if (method === "GET" && image) {
    const id = decodeURIComponent(image[1]!);
    const txId = (await parkedJobSessions()).get(id) ?? id;
    const img = await readTranscriptImage(txId, decodeURIComponent(image[2]!));
    if (!img) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    // A ref names one record's block, which Claude Code never rewrites — cache for good.
    return new Response(img.bytes, {
      headers: { "content-type": img.mediaType, "cache-control": "private, max-age=31536000, immutable" },
    });
  }

  // Transcript subscription (versioned state push): the device tells the bridge which
  // ONE session it has open; the bridge pushes that session's transcript over the
  // stream — a snapshot now (a zero-turn append when `rev` says the device already
  // holds the current transcript revision), then append/snapshot deltas as it changes
  // (JSONL watcher + hook events). `sessionId: null` unsubscribes.
  if (method === "POST" && path === "/stream/open") {
    const body = await jsonBody<StreamOpenRequest>(req);
    const sid = body.sessionId;
    // Shape-check the id like deviceId below: it reaches resolveTranscriptPath's Glob,
    // where metacharacters ("*", "../") would widen the scan past the named session.
    if (sid !== null && (typeof sid !== "string" || !isValidSessionId(sid))) {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    // Device identity rides the x-claude0-device header here (the app patches fetch);
    // only /stream itself uses ?device=, since EventSource can't set headers.
    const deviceId = deviceOf(req);
    if (!deviceId) return json({ ok: false, reason: "no-device" } satisfies Refusal, 400);
    stream.subscribe(deviceId, sid, typeof body.rev === "string" ? body.rev : null);
    if (PRIMARY && sid && body.handover === true) handOverSource(sid, deviceId);
    void watchSubscription(deviceId, sid);
    if (sid) void pushTranscriptNow(sid);
    return json({ ok: true });
  }

  // Drill into ONE subagent's full conversation. Anchored like `…/transcript$` so it isn't
  // shadowed; getSubagentTranscript validates the agentId (traversal guard) and 404s on a
  // bad id / missing file.
  const subagent = path.match(/^\/sessions\/([^/]+)\/subagents\/([^/]+)$/);
  if (method === "GET" && subagent) {
    const id = decodeURIComponent(subagent[1]!);
    const agentId = decodeURIComponent(subagent[2]!);
    const tx = await getSubagentTranscript(id, agentId);
    if (!tx) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    return json(tx);
  }

  const skills = path.match(/^\/sessions\/([^/]+)\/skills$/);
  if (method === "GET" && skills) {
    return json(await sessionSkills(decodeURIComponent(skills[1]!)));
  }

  // --- Dictation (ADR 37, docs/portkey.md § Dictation): transcribe returns the raw text
  // fast; the client then asks for the cleanup, which reuses the context gathered here. ---
  if (method === "GET" && path === "/dictation") return json({ available: !!openaiKey() } satisfies DictationAvailability);
  // The composer button's pinned skills (config ui.composerSkills).
  if (method === "GET" && path === "/composer") {
    const cfg = await loadConfig(); // a broken config is a logged 500, never the default pins
    return json({ skills: cfg.ui.composerSkills ?? DEFAULT_CONFIG.ui.composerSkills } satisfies ComposerConfig);
  }
  // Portkey's network trace (docs/portkey.md § Network trace): one `net-trace:` line per
  // failure the device queued while the network was down, and one `wait-trace:` line per
  // timed wait (§ Load timing) — a separate tag so `grep net-trace` stays failures only.
  if (method === "POST" && path === "/net/trace") {
    // NetTraceRequest, logged as it is.
    const entries: unknown = await req.json().catch((err: unknown) => {
      traceCatch(err);
      return [];
    });
    if (Array.isArray(entries)) {
      const list: unknown[] = entries.slice(0, NET_TRACE_CAP);
      for (const e of list) {
        const tag = isRecord(e) && e.kind === "wait" ? "wait-trace" : "net-trace";
        console.error(`${tag}: ${JSON.stringify({ device: deviceOf(req), entry: e }).slice(0, 500)}`);
      }
    }
    return json({ ok: true });
  }

  // Portkey's uncaught errors and unhandled rejections (docs/portkey.md § Client errors):
  // one `client-error:` line each.
  if (method === "POST" && path === "/client/errors") {
    const body: Untrusted<ClientErrorRequest> = await jsonBody<ClientErrorRequest>(req).catch((err: unknown) => {
      traceCatch(err);
      return {};
    });
    if (!Array.isArray(body.errors)) return json({ ok: false, reason: "bad-request" } satisfies Refusal<RouteRefusalCode>, 400);
    const list: unknown[] = body.errors.slice(0, CLIENT_ERROR_QUEUE_CAP);
    const device = deviceOf(req);
    for (const e of list) {
      const line = clientErrorLine(e, device);
      if (line) console.error(line);
    }
    return json({ ok: true });
  }

  // Portkey's caught errors (docs/portkey.md § Caught errors): one debug.log line each while it exists.
  if (method === "POST" && path === "/client/caught") {
    const body: Untrusted<CaughtErrorRequest> = await jsonBody<CaughtErrorRequest>(req).catch((err: unknown) => {
      traceCatch(err);
      return {};
    });
    if (!Array.isArray(body.errors)) return json({ ok: false, reason: "bad-request" } satisfies Refusal<RouteRefusalCode>, 400);
    const list: unknown[] = body.errors.slice(0, CAUGHT_BATCH_CAP);
    const device = deviceOf(req)?.slice(0, 8) ?? "?";
    for (const e of list) {
      const line = caughtErrorLine(e, device);
      if (line) await debugLog(line);
    }
    return json({ ok: true });
  }

  // Rare on-device failures from dictation and the composer button (`dtrace` in dictation.js).
  if (method === "POST" && path === "/dictation/trace") {
    console.error(
      `dictation-trace: ${(
        await req.text().catch((err: unknown) => {
          traceCatch(err);
          return "";
        })
      ).slice(0, 1000)}`,
    );
    return json({ ok: true });
  }

  // Temporary viewport diagnostics for the layout-clipping bug (the trail script in index.html).
  if (method === "POST" && path === "/viewport/trace") {
    const text = (
      await req.text().catch((err: unknown) => {
        traceCatch(err);
        return "";
      })
    ).slice(0, 8000);
    console.error(`viewport-trace: ${JSON.stringify({ device: deviceOf(req), text })}`);
    return json({ ok: true });
  }

  const dictate = path.match(/^\/sessions\/([^/]+)\/dictate$/);
  if (method === "POST" && dictate) {
    const id = decodeURIComponent(dictate[1]!);
    if (!isValidSessionId(id)) return json({ ok: false, reason: "bad-id" } satisfies DictateRefusal, 400);
    const key = openaiKey();
    if (!key) return json({ ok: false, reason: "dictation-unavailable" } satisfies DictateRefusal, 409);
    const form = await req.formData().catch((err: unknown) => {
      traceCatch(err);
      return null;
    });
    const audio = form?.get("audio");
    if (!(audio instanceof File) || audio.size < 1024) return json({ ok: false, reason: "no-audio" } satisfies DictateRefusal, 400);
    if (PRIMARY) refreshVocabIfStale(); // mining re-runs process.argv[1], which in a dev bridge is src/dev/serve.ts
    const t0 = performance.now();
    const ctx = await dictationContextFor(id);
    const tCtx = performance.now();
    const r = await transcribe(audio, ctx, key);
    console.error(
      `dictation: ${audio.size}B ctx=${Math.round(tCtx - t0)}ms stt=${Math.round(performance.now() - tCtx)}ms ${"error" in r ? `error ${r.error}` : `${r.text.length} chars`}`,
    );
    if ("error" in r) {
      console.error(`dictation: transcribe failed: ${r.error}`);
      if (r.error === "unsupported-audio") return json({ ok: false, reason: "no-audio" } satisfies DictateRefusal, 400); // final: the client retries only 5xx
      return json({ ok: false, reason: "transcribe-failed" } satisfies DictateRefusal, 502);
    }
    if (!r.text) return json({ ok: true, id: null, text: "" } satisfies DictateResponse);
    const micField = form?.get("mic");
    const mic = (typeof micField === "string" ? micField : "").slice(0, 120);
    const takeId = rememberDictation({ sessionId: id, raw: r.text, ctx, mic });
    void keepDictationAudio(takeId, audio);
    return json({ ok: true, id: takeId, text: r.text } satisfies DictateResponse);
  }

  const dictClean = path.match(/^\/dictation\/([^/]+)\/clean$/);
  if (method === "POST" && dictClean) {
    const takeId = decodeURIComponent(dictClean[1]!);
    const p = takeDictation(takeId);
    if (!p) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    const t0 = performance.now();
    const r = await cleanDictation(p.raw, p.ctx);
    const ms = Math.round(performance.now() - t0);
    logDictationTake({
      id: takeId,
      sessionId: p.sessionId,
      mic: p.mic,
      raw: p.raw,
      ms,
      ...("error" in r ? { error: r.error } : { cleaned: r.cleaned, guarded: r.guarded }),
    });
    if ("error" in r) {
      console.error(`dictation: cleanup failed: ${r.error}`);
      return json({ ok: false, reason: "clean-failed" } satisfies Refusal, 502);
    }
    if (r.guarded) console.error("dictation: cleanup dropped words; kept the raw transcript");
    return json({ ok: true, text: r.final, guarded: r.guarded } satisfies DictationCleanup);
  }

  if (method === "POST" && path === "/dictation/outcome") {
    const b = await jsonBody<DictationOutcomeRequest>(req);
    const items: unknown[] = Array.isArray(b.dictations) ? b.dictations : [];
    const dictations = items.filter(
      (d): d is Untrusted<DictatedText> & Pick<DictatedText, "raw" | "final"> =>
        isRecord(d) && typeof d.raw === "string" && typeof d.final === "string",
    );
    if (typeof b.sessionId !== "string" || typeof b.sent !== "string" || !dictations.length)
      return json({ ok: false, reason: "bad-request" } satisfies Refusal, 400);
    logDictationOutcome({
      sessionId: b.sessionId,
      dictations: dictations.map(({ id, raw, final }) => ({ id: typeof id === "string" ? id : null, raw, final })),
      sent: b.sent,
    });
    // Awaited (a claude -p check per candidate, usually none) so portkey can show what was learned, with an Undo.
    return json({ ok: true, learned: await learnFromOutcome(dictations, b.sent) } satisfies DictationOutcome);
  }

  if (method === "POST" && path === "/dictation/forget") {
    const b = await jsonBody<DictationForgetRequest>(req);
    const items: unknown[] = Array.isArray(b.pairs) ? b.pairs : [];
    const pairs = items.filter(
      (p): p is DictationForgetRequest["pairs"][number] => isRecord(p) && typeof p.heard === "string" && typeof p.meant === "string",
    );
    if (!pairs.length) return json({ ok: false, reason: "bad-request" } satisfies Refusal, 400);
    return forgetCorrections(pairs) ? json({ ok: true }) : json({ ok: false, reason: "write-failed" } satisfies Refusal, 500);
  }

  // --- Repo-scoped read-only diff access (Portkey Layer 1) — containment-guarded to the
  // session's live repo root. 404 on no-live-repo (idle/archived) or an escaping path.
  // `relTo` re-derives the repo-relative path from the guard's validated abs (which may have
  // normalized `..`), so git only ever sees a path known to be inside the repo. ---
  const relTo = (root: string, abs: string) => relative(root, abs);

  // Files this branch changed vs its base branch (committed + uncommitted) — the changed-files
  // card + full list. Only changed files, never the whole repo. Carries `tiers`, the same work
  // split by how far it has travelled (pushed / committed-not-pushed / uncommitted), on the
  // same payload so the card and the list can never disagree about it.
  const changes = path.match(/^\/sessions\/([^/]+)\/changes$/);
  if (method === "GET" && changes) {
    const data = await cachedBranchChanges(decodeURIComponent(changes[1]!));
    if (!data) return json({ ok: false, reason: "no-repo" } satisfies Refusal, 404);
    return json(data);
  }

  // Single-file diff, branch vs its base (committed + uncommitted, + untracked). `path` =
  // repo-relative, sent by a changed-files row; git calls use
  // `-- <rel>` so a leading-dash path can't be read as a flag. `from`/`to` scope the patch to
  // one tier of the sync chain — the row's LOC and its patch then measure the same range.
  const diff = path.match(/^\/sessions\/([^/]+)\/diff$/);
  if (method === "GET" && diff) {
    const rel = url.searchParams.get("path");
    if (!rel) return json({ ok: false, reason: "no-path" } satisfies Refusal, 400);
    const id = decodeURIComponent(diff[1]!);
    const root = await repoRootForSession(id);
    if (!root) return json({ ok: false, reason: "no-repo" } satisfies Refusal, 404);
    const abs = safeRepoPath(root, decodeURIComponent(rel));
    if (!abs) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    const relPath = relTo(root, abs);
    const changed = await cachedBranchChanges(id);
    // Only a range this session's own chain published is honoured: the endpoints reach git as
    // a revspec, and a caller-supplied one could otherwise pose as an option (`--output=…`).
    // A pair that no longer matches (the chain moved since the list was fetched) degrades to
    // the branch-vs-base diff rather than erroring.
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to") || "";
    const tier = from ? changed?.tiers?.find((t) => t.from === from && t.to === to) : undefined;
    // `orig` (the old path of a rename) makes the diff show the true rename rather than a
    // whole-file add. Resolve it from the change list rather than trusting the caller to
    // supply it, so a caller that only knows the current path still gets the true rename.
    // The list is cached, so this costs nothing on the common path. An explicit `orig`
    // param still wins. Within a tier the lookup is scoped to THAT tier — a rename
    // committed but not pushed is a rename in one range and an ordinary file in the next.
    const origParam = url.searchParams.get("orig");
    const origAbs = origParam ? safeRepoPath(root, decodeURIComponent(origParam)) : null;
    let orig = origAbs ? relTo(root, origAbs) : undefined;
    if (!orig) orig = (tier?.files ?? changed?.files ?? []).find((f) => f.path === relPath)?.orig;
    if (tier?.to) return json(await rangeDiff(root, tier.from, tier.to, relPath, orig));
    // A tier ending at the working tree (`uncommitted`) still needs `fileDiff`'s untracked
    // fallback and pathspec normalization — only its start ref moves.
    if (tier) return json(await fileDiff(root, abs, relPath, orig, { ref: tier.from, label: tier.from }));
    return json(await fileDiff(root, abs, relPath, orig));
  }

  // The session's PRs (core/session-prs.ts) — the thread's PR card and the changed-files list's
  // exits to the real review surface — plus the measured branch's own no-pr / local-only state.
  const pr = path.match(/^\/sessions\/([^/]+)\/pr$/);
  if (method === "GET" && pr) {
    return json(await sessionPrs(decodeURIComponent(pr[1]!)));
  }

  const handoff = path.match(/^\/sessions\/([^/]+)\/handoff$/);
  if (method === "POST" && handoff) {
    // A JSON null refuses as bad-decision here (400), where other routes answer it with the 500.
    const body: Untrusted<SessionVerbBodies["handoff"]> = await jsonBody<SessionVerbBodies["handoff"]>(req).catch((err: unknown) => {
      traceCatch(err);
      return {};
    });
    if (typeof body.offerId !== "string" || (body.decision !== "approve" && body.decision !== "decline")) {
      return json({ ok: false, reason: "bad-decision" } satisfies Refusal, 400);
    }
    const store = getInboxStore();
    if (!store) return json({ ok: false, reason: "inbox-unavailable" } satisfies Refusal, 503);
    const id = decodeURIComponent(handoff[1]!);
    const result = await decideHandoff(store, id, body.offerId, body.decision);
    kickSessionsPush(id);
    return json(result satisfies ActionReply, result.ok ? 200 : 409);
  }

  const decision = path.match(/^\/sessions\/([^/]+)\/decision$/);
  if (method === "POST" && decision) {
    const body = await jsonBody<SessionVerbBodies["decision"]>(req);
    if (body.decision !== "allow" && body.decision !== "deny") {
      return json({ ok: false, reason: "bad-decision" } satisfies Refusal, 400);
    }
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    const toolUseId = typeof body.toolUseId === "string" ? body.toolUseId : undefined; // the card's tool
    const id = decodeURIComponent(decision[1]!);
    const txId = (await parkedJobSessions()).get(id) ?? id;
    const r = await decideSessionApproval(id, txId, body.decision, { reason, toolUseId });
    if (r.ok) markPortkeySource(id, { deviceId: deviceOf(req) });
    return sendResult(r);
  }

  // Answer the dialog covering a session's input box: `{option, label}` picks the option
  // the phone rendered (label-pinned against a dialog that changed underneath),
  // `{dismiss: true}` presses Escape.
  const dialog = path.match(/^\/sessions\/([^/]+)\/dialog$/);
  if (method === "POST" && dialog) {
    const body = await jsonBody<SessionVerbBodies["dialog"]>(req);
    const id = decodeURIComponent(dialog[1]!);
    // The card's dialog lines: the bridge refuses a tap from a card for another dialog (staleDialog).
    const lines: unknown[] | undefined = Array.isArray(body.text) ? body.text : undefined;
    const text = lines && lines.every((s) => typeof s === "string") ? lines.map(String) : undefined;
    if (body.dismiss === true) return sendResult(await answerDialog(id, "dismiss", text));
    if (typeof body.option !== "number" || !Number.isInteger(body.option) || typeof body.label !== "string")
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    return sendResult(await answerDialog(id, { option: body.option, label: body.label }, text));
  }

  const rewind = path.match(/^\/sessions\/([^/]+)\/rewind$/);
  if (method === "POST" && rewind) {
    const body = await jsonBody<SessionVerbBodies["rewind"]>(req);
    if (typeof body.upCount !== "number" || typeof body.text !== "string" || (body.mode !== "conversation" && body.mode !== "both")) {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    const id = decodeURIComponent(rewind[1]!);
    const r = await rewindSession(id, body.upCount, body.text, body.mode);
    if (r.ok) markPortkeySource(id, { deviceId: deviceOf(req), text: body.text }); // rewind re-sends text → attributes by text-match
    return sendResult(r);
  }

  const message = path.match(/^\/sessions\/([^/]+)\/message$/);
  if (method === "POST" && message) {
    const id = decodeURIComponent(message[1]!);
    // Multipart = a message with attachments; JSON = the original text-only path.
    if ((req.headers.get("content-type") || "").includes("multipart/form-data")) {
      const form = await req.formData().catch((err: unknown) => {
        traceCatch(err);
        return null;
      });
      if (!form) return json({ ok: false, reason: "bad-form" } satisfies Refusal, 400);
      // multipart/form-data encoding rewrites every LF in a text field to CRLF (per spec,
      // unlike the JSON path), so a multi-line caption would reach the pane — and Claude's
      // transcript record — as CRLF, and the client's optimistic bubble (LF) never retires.
      const caption = form.get("text");
      const text = typeof caption === "string" ? caption.replace(/\r\n/g, "\n") : "";
      const files = form.getAll("image").filter((v): v is File => v instanceof File);
      const docs = form.getAll("file").filter((v): v is File => v instanceof File);
      if (!text.trim() && files.length === 0 && docs.length === 0) return json({ ok: false, reason: "empty" } satisfies Refusal, 400);
      const saved = await saveUploadedImages(files);
      if ("error" in saved) return json({ ok: false, reason: saved.error } satisfies Refusal, 400);
      const docPaths: string[] = [];
      for (const f of docs) docPaths.push(await saveUploadedFile(await f.arrayBuffer(), f.name));
      pruneOldUploads();
      const message = withFileRefs(text, docPaths);
      const used = form.get("usedDraft");
      const r = await sendTracked(id, () => sendMessage(id, message, saved.paths, typeof used === "string" ? used : undefined), null);
      // Image-only (empty text) can't text-match; fall back to the turn's prompt_id anchor.
      if (r.ok) markPortkeySource(id, { deviceId: deviceOf(req), text: message.trim() ? message : undefined });
      return sendResult(r);
    }
    const body = await jsonBody<SessionVerbBodies["message"]>(req);
    const text = body.text;
    if (typeof text !== "string") return json({ ok: false, reason: "bad-text" } satisfies Refusal, 400);
    const used = typeof body.usedDraft === "string" ? body.usedDraft : undefined;
    const r = await sendTracked(id, () => sendMessage(id, text, [], used), text);
    if (r.ok) markPortkeySource(id, { deviceId: deviceOf(req), text });
    return sendResult(r);
  }

  const answer = path.match(/^\/sessions\/([^/]+)\/answer$/);
  if (method === "POST" && answer) {
    const body = await jsonBody<SessionVerbBodies["answer"]>(req);
    const sels: unknown[] | undefined = Array.isArray(body.selections) ? body.selections : undefined;
    // Optional pin to the question the client rendered — a stale card must not answer
    // the question that replaced it. Older cached clients omit it; the gate is skipped.
    const toolUseId = typeof body.toolUseId === "string" ? body.toolUseId : undefined;
    // One entry per question: each is a number (single-select) or number[] (multi-select).
    if (
      !sels ||
      sels.length === 0 ||
      !sels.every(
        (s): s is SessionVerbBodies["answer"]["selections"][number] =>
          typeof s === "number" || (Array.isArray(s) && s.every((n) => typeof n === "number")),
      )
    )
      return json({ ok: false, reason: "bad-selection" } satisfies Refusal<AnswerRefusalCode>, 400);
    const id = decodeURIComponent(answer[1]!);
    // A parked job's open question lives in the JOB session's hook state; its pane
    // resolves back through the parent (resolveSessionPane's parked-job join).
    const txId = (await parkedJobSessions()).get(id) ?? id;
    const r = await answerSessionQuestion(txId, sels, toolUseId);
    if (r.ok) markPortkeySource(id, { deviceId: deviceOf(req) }); // no text ⇒ anchors the current turn's prompt_id
    return sendResult(r);
  }

  // "Chat about this": decline the open question so the agent yields and waits for the
  // user's next message (the composer takes over on the phone). Works held (decision
  // file) and un-held (drives the native picker's own chat row).
  const clarify = path.match(/^\/sessions\/([^/]+)\/clarify$/);
  if (method === "POST" && clarify) {
    const id = decodeURIComponent(clarify[1]!);
    // Same parked-job routing as /answer: the held question is keyed by the job's id.
    const r = await clarifySessionQuestion((await parkedJobSessions()).get(id) ?? id);
    if (r.ok) markPortkeySource(id, { deviceId: deviceOf(req) }); // no text ⇒ anchors the current turn's prompt_id
    return sendResult(r);
  }

  // Mark read (cleared the unread glow on open) — clears the monitor's ⚡ on both devices.
  const read = path.match(/^\/sessions\/([^/]+)\/read$/);
  if (method === "POST" && read) {
    await markSessionRead(decodeURIComponent(read[1]!));
    return json({ ok: true });
  }

  // Archive (kill the tmux pane, ending the Claude process; conversation stays resumable).
  // Also writes the inbox's Done fact — but only when the kill succeeded OR the row is
  // already pane-less per our own discovery. Never blanket-treat no-pane as success on a
  // live row: archiveSession's failure exists because a swallowed pane-resolution race
  // once marked live sessions archived while their process kept running (see
  // core/session-api.ts) — a store-archive on that race would orphan a live pane invisibly.
  const archive = path.match(/^\/sessions\/([^/]+)\/archive$/);
  if (method === "POST" && archive) {
    const id = decodeURIComponent(archive[1]!);
    const result = await archiveSession(id);
    // Discovery-never-ran is UNKNOWN, not pane-less: a null lastDiscovered would
    // otherwise classify every id as pane-less and let the store write through a
    // failed kill — exactly the race the gate exists to block.
    const paneless = lastDiscovered !== null && !lastDiscovered.find((s) => s.id === id)?.tmuxPane;
    let stored = false;
    const store = getInboxStore();
    if (store && (result.ok || paneless)) {
      try {
        const now = Date.now();
        seedInboxRow(store, id, now);
        stored = store.archive(id, now);
      } catch (err) {
        traceCatch(err);
        // store write failed — the pane-kill result still answers the client
      }
    }
    historyCache = null; // the just-archived session should surface in History at once
    kickSessionsPush(id); // the killed pane drops from the next pushed list
    // A pane-less inbox row (parked/woken) archives successfully via the store alone.
    return result.ok || stored ? json({ ok: true } satisfies ActionReply) : sendResult(result);
  }

  // Inbox verbs (ADR 0013): park / unpark / un-archive from the phone. The store is the
  // authored layer (the section brain reads it); the pane-kill mirrors the sidebar's
  // dispositions — parking kills the pane, and only the wake or re-engagement resurrects
  // it. Kills are best-effort: a pane-less row (re-snoozing a parked session) still parks.
  const snooze = path.match(/^\/sessions\/([^/]+)\/snooze$/);
  if (method === "POST" && snooze) {
    const id = decodeURIComponent(snooze[1]!);
    // Phone: {preset}. An agent snoozing its own session (dotfiles `snooze-self`): {until, prompt}
    // — until is epoch ms or an ISO time, prompt the message the session resumes with.
    const body = await jsonBody<SessionVerbBodies["snooze"]>(req);
    const now = Date.now();
    const wakeAt =
      typeof body.preset === "string" && isWakePreset(body.preset)
        ? presetWakeAt(now, body.preset)
        : typeof body.until === "number"
          ? body.until
          : typeof body.until === "string"
            ? Date.parse(body.until)
            : NaN;
    const wakePrompt = typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.trim() : null;
    if (!Number.isFinite(wakeAt) || wakeAt <= now || (body.prompt !== undefined && !wakePrompt)) {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    const store = getInboxStore();
    if (!store) return inboxUnavailable();
    if (!store.snooze(id, wakeAt, now, deviceOf(req) ?? null, wakePrompt)) {
      return json({ ok: false, reason: "archived" } satisfies Refusal, 409);
    }
    seedInboxRow(store, id, now);
    await archiveSession(id).catch((err: unknown) => {
      traceCatch(err);
    }); // kill the pane; no-pane is fine
    kickSessionsPush(id);
    // wakeAt lets the client toast the resolved moment without re-deriving it
    return json({ ok: true, wakeAt } satisfies ActionReply);
  }

  const block = path.match(/^\/sessions\/([^/]+)\/block$/);
  if (method === "POST" && block) {
    const id = decodeURIComponent(block[1]!);
    const body = await jsonBody<SessionVerbBodies["block"]>(req);
    const note = typeof body.note === "string" ? body.note.trim() : "";
    const store = getInboxStore();
    if (!store) return inboxUnavailable();
    if (!store.block(id, note, Date.now())) return json({ ok: false, reason: "archived" } satisfies Refusal, 409);
    seedInboxRow(store, id, Date.now());
    await archiveSession(id).catch((err: unknown) => {
      traceCatch(err);
    });
    kickSessionsPush(id);
    return json({ ok: true } satisfies ActionReply);
  }

  // Explicit unpark (unblock / unsnooze): the row returns to Needs You pane-less; no pane
  // is spawned — only re-engagement resumes (ADR 0013: undo does not resurrect the pane).
  // Reason "manual" is what discovery's preserve rule keys on to keep the pane-less row.
  const unpark = path.match(/^\/sessions\/([^/]+)\/unpark$/);
  if (method === "POST" && unpark) {
    const id = decodeURIComponent(unpark[1]!);
    const store = getInboxStore();
    if (!store) return inboxUnavailable();
    if (store.unpark(id, Date.now()) === null) {
      return json({ ok: false, reason: "not-parked" } satisfies Refusal, 409);
    }
    kickSessionsPush(id);
    return json({ ok: true } satisfies ActionReply);
  }

  const unarchive = path.match(/^\/sessions\/([^/]+)\/unarchive$/);
  if (method === "POST" && unarchive) {
    const id = decodeURIComponent(unarchive[1]!);
    const store = getInboxStore();
    if (!store) return inboxUnavailable();
    if (!store.unarchive(id, Date.now())) return json({ ok: false, reason: "not-archived" } satisfies Refusal, 409);
    historyCache = null;
    kickSessionsPush(id);
    return json({ ok: true } satisfies ActionReply);
  }

  // Restore (resume an archived session in a new tmux window; blocks until its prompt is
  // live so a send right after opening lands). repoPath comes from discovery, not the client.
  const restore = path.match(/^\/sessions\/([^/]+)\/restore$/);
  if (method === "POST" && restore) {
    const id = decodeURIComponent(restore[1]!);
    // Full discovery (NOT skipArchived — that drops the archived sessions the phone DID
    // list → spurious not-found).
    const { sessions } = await discover();
    const s = sessions.find((x) => x.id === id);
    // Already live (the Mac resumed it between list-render and tap) — the client just opens it.
    if (s && s.status !== "archived") return json({ ok: true, sessionId: id } satisfies ActionReply);
    const paths = await sessionPaths(id, s);
    if (!paths) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    // Relocate to the base repo if the session's worktree was deleted, so the resume lands
    // (and doesn't fail `restoreSession`'s isDirectory guard). Mirrors the sidebar's resume path.
    const effectivePath = await recoverWorktreeTranscript(id, paths.repoPath, paths.basePath);
    const result = await restoreSession(id, effectivePath);
    // Restoring is an explicit way back in (ADR 35): clear the parked/archived fact —
    // only once the window exists, so a failed restore keeps the snooze or block.
    const store = result.ok ? getInboxStore() : null;
    if (store) {
      try {
        const now = Date.now();
        store.clearDisposition(id, now, "manual");
        store.unarchive(id, now);
      } catch (err) {
        traceCatch(err);
      }
    }
    historyCache = null; // the row's isActive/restorable just changed
    kickSessionsPush(id); // re-derive + push the now-live status
    return sendResult(result);
  }

  // Fork (mint a new session that resumes this one's history in a new tmux window; blocks
  // until the fork's prompt is live so the phone can open straight into it). The parent is
  // untouched. repoPath/name come from discovery, not the client, mirroring restore.
  const fork = path.match(/^\/sessions\/([^/]+)\/fork$/);
  if (method === "POST" && fork) {
    const id = decodeURIComponent(fork[1]!);
    const { sessions } = await discover();
    const s = sessions.find((x) => x.id === id);
    const paths = await sessionPaths(id, s);
    if (!paths) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    const result = await forkSession(id, paths.repoPath, paths.basePath, s?.name);
    if (result.ok && result.sessionId) {
      try {
        getInboxStore()?.link(result.sessionId, id, "fork", Date.now());
      } catch (error) {
        traceCatch(error);
        console.error("Failed to link fork", result.sessionId, error);
      }
    }
    historyCache = null;
    // The fork is a new session — surface it on the next pushed list.
    kickSessionsPush(result.ok ? result.sessionId : undefined);
    return sendResult(result);
  }

  // Interrupt (send Escape to stop a running turn). Interrupt fires no Stop hook, so the
  // event-sourced status stays "running"; nativeStatus de-latches it to "ready" ~1.5s
  // later but emits no SSE. So on success we poll nativeStatus and broadcast once it
  // leaves "running", pushing the flip to the list + other clients. The poll runs
  // un-awaited (fire-and-forget) so the response returns immediately.
  const interrupt = path.match(/^\/sessions\/([^/]+)\/interrupt$/);
  if (method === "POST" && interrupt) {
    const id = decodeURIComponent(interrupt[1]!);
    await typing.get(id)?.catch((err: unknown) => {
      traceCatch(err);
    });
    const result = await interruptSession(id);
    if (result.ok) reconcileAfterInterrupt(id);
    return sendResult(result);
  }

  // Clear the pane's input box. Called by the phone after a confirmed interrupt-revert:
  // Claude Code parked the interrupted prompt back in the pane's input, the composer has
  // restored it phone-side, and the pane copy would otherwise flip future interrupts from
  // revert to keep and pollute the draft guard (ADR 9). Recoverable at the Mac via C-y.
  const clearInput = path.match(/^\/sessions\/([^/]+)\/clear-input$/);
  if (method === "POST" && clearInput) {
    const id = decodeURIComponent(clearInput[1]!);
    return sendResult(await clearPaneInput(id));
  }

  // Switch model or reasoning effort. Body carries EXACTLY ONE of `model`/`effort`, each
  // validated against the allowlist before anything reaches the pane. Response includes
  // Claude's verbatim confirmation `line` (states the applied value + scope).
  const config = path.match(/^\/sessions\/([^/]+)\/config$/);
  if (method === "POST" && config) {
    const id = decodeURIComponent(config[1]!);
    const body = await jsonBody<SessionVerbBodies["config"]>(req);
    const model = typeof body.model === "string" ? body.model : undefined;
    const effort = typeof body.effort === "string" ? body.effort : undefined;
    // need exactly one, from its allowlist
    if (model !== undefined && effort === undefined && isModelArg(model))
      return sendResult(await setSessionModelEffort(id, "model", model));
    if (effort !== undefined && model === undefined && isEffortArg(effort))
      return sendResult(await setSessionModelEffort(id, "effort", effort));
    return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
  }

  return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
}

// ---------------------------------------------------------------------------
// Bind — fail-closed to loopback: request-guard trusts identity headers only because
// Tailscale Serve, in front, strips forged copies. A direct tailnet bind has nothing in front.
// ---------------------------------------------------------------------------

export function isAllowedHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

// The checkout this process loaded and its HEAD at startup (docs/portkey.md § Which checkout).
const CHECKOUT_DIR = resolve(import.meta.dir, "../..");
const CHECKOUT_HEAD = shortHead(CHECKOUT_DIR);

function watchLiveState(): void {
  if (!existsSync(EVENTS_DIR)) {
    console.error("EVENTS_DIR not found: live push disabled; restart bridge after claude0 setup");
  }
  watchEvents((id) => kickSessionsPush(id));

  // Sync the unread/⚡ set from the monitor (which rewrites state.json ~every 3s). Only
  // push when the set of needs-attention panes actually changes, so a Mac-side
  // focus-clear or a fresh attention reaches the phone without refresh spam. Watching
  // the config dir (state.json is replaced by rename, so a watch on the file itself would
  // lose the inode) removes the old 3s bridge-side poll from the ⚡ latency chain; if the
  // watch can't be established, fall back to that poll.
  let lastUnreadKey: string | null = null;
  const checkUnread = async () => {
    if (!PRIMARY && stream.clientCount() === 0) return;
    try {
      const state = await loadState();
      const key = Object.entries(state.sessions)
        .filter(([, st]) => st.needsAttention || st.held)
        .map(([pane, st]) => (st.held ? `${pane}:held` : pane))
        .sort()
        .join(",");
      if (lastUnreadKey === null) {
        lastUnreadKey = key; // first sight: establish baseline, don't push
        return;
      }
      if (key !== lastUnreadKey) {
        lastUnreadKey = key;
        kickSessionsPush(); // re-project + push with the new unread flags
      }
    } catch (err) {
      traceCatch(err);
      // state.json missing/locked mid-write — the next change/tick retries
    }
  };
  void checkUnread(); // establish the baseline
  try {
    let unreadTimer: ReturnType<typeof setTimeout> | null = null;
    watch(PATHS.dir, (_event, filename) => {
      if (!filename?.startsWith("state.json")) return; // and its temp file, whichever name a rename reports
      if (unreadTimer) clearTimeout(unreadTimer);
      unreadTimer = setTimeout(() => void checkUnread(), 300);
    });
  } catch (err) {
    traceCatch(err);
    setInterval(() => void checkUnread(), 3000);
  }

  // Follow the inbox store: the daemon commits a fresh snapshot every 3s, and a
  // section flip (a just-sent session turning Running, a Mac-side verb) otherwise
  // sits unpushed until an unrelated trigger — the next hook event could be a whole
  // turn away. PRAGMA data_version is a free read that bumps on another
  // connection's commit, so poll it and re-project on change. Gated on connected
  // clients (phones close their stream on background), with the baseline reset
  // while idle so a reconnect doesn't kick for changes it already received via the
  // on-connect snapshot. pushSessions dedupes, so unchanged recomputes stay off
  // the wire.
  let lastInboxVersion: number | null = null;
  setInterval(() => {
    if (stream.clientCount() === 0) {
      lastInboxVersion = null;
      return;
    }
    try {
      const store = getInboxStore();
      if (!store) return;
      const v = store.dataVersion();
      if (lastInboxVersion !== null && v !== lastInboxVersion) kickSessionsPush();
      lastInboxVersion = v;
    } catch (err) {
      traceCatch(err);
      // db mid-replace or briefly locked — the next tick retries
    }
  }, 1000);
}

/** Returns the server so tests can bind port 0 and stop it; `claude0 bridge` ignores it. */
export function startBridge(): ReturnType<typeof Bun.serve> {
  const host = process.env.CLAUDE0_BRIDGE_HOST ?? "127.0.0.1";
  const port = Number(process.env.CLAUDE0_BRIDGE_PORT ?? "8473");
  // A sandbox bridge writes markers and panes/ under HOME: refuse one not pointed at its sandbox.
  if (SANDBOX && (!process.env.CLAUDE0_HOME || process.env.CLAUDE0_HOME !== homedir())) {
    throw new Error("A sandbox bridge needs HOME and CLAUDE0_HOME set to its sandbox. Use c0 dev up --sandbox.");
  }

  if (!isAllowedHost(host)) {
    throw new Error(`CLAUDE0_BRIDGE_HOST=${host} is not loopback — refusing to bind (fail-closed; reach it through tailscale serve)`);
  }
  void refreshTailnet();

  // Warm the config cache so sync paths (abbreviateRepo in fork window naming)
  // see user config before the first route-level loadConfig() refreshes it.
  void loadConfig().catch((err: unknown) => {
    traceCatch(err);
  });

  if (!OWNS_HOME && !FIXTURES) inboxStore = new InboxStore(undefined, { existingOnly: true });
  if (!FIXTURES) watchLiveState();
  setInterval(() => {
    if (stream.clientCount() > 0) touchMarker(BRIDGE_CONSUMER); // keep the marker fresh while a phone is live
    for (const deviceId of stream.connectedDeviceIds()) touchDeviceConsumer(deviceId);
    // Named `ping` (not a comment): EventSource surfaces it to a listener, so the
    // client can measure stream silence and rebuild a zombie socket that still
    // claims OPEN. A `:` comment keeps the socket alive but is invisible to JS.
    stream.pushRaw(`event: ping\ndata: ${JSON.stringify({ trace: debugEnabled() } satisfies StreamPing)}\n\n`);
    // Drop subscriptions (and their JSONL watchers) whose device has been gone for a
    // while — the goodbye beacon is the normal teardown; this catches a missed one.
    for (const deviceId of stream.staleSubscriptions(60_000)) {
      stream.subscribe(deviceId, null);
      void watchSubscription(deviceId, null);
    }
  }, 15_000);

  const server = Bun.serve({
    hostname: host,
    port,
    maxRequestBodySize: 32 * 1024 * 1024, // uploads: images are downscaled first, files go up whole (the client refuses >30MB, MAX_FILE_BYTES)
    idleTimeout: 255, // long-lived SSE; heartbeat (15s) keeps it active well within
    async fetch(req) {
      try {
        return await compressJson(req, await route(req));
      } catch (e) {
        traceCatch(e);
        const url = new URL(req.url);
        console.error(`unhandled error on ${req.method} ${url.pathname}:`, e);
        return json({ ok: false, reason: "internal-error" } satisfies Refusal, 500);
      }
    },
  });
  bindHost = bindHostHeader(host, server.port!); // the bound port — CLAUDE0_BRIDGE_PORT may be 0
  console.error(`claude0 bridge listening on http://${host}:${server.port}${FIXTURES ? " (fixtures mode — canned data)" : ""}`);

  // Pre-warm the /sessions projection so the phone's first request after a bridge
  // (re)start hits the served-from-cache path instead of paying the discovery sweep.
  if (PRIMARY) {
    void computeSessionsPayload().catch((err: unknown) => {
      traceCatch(err);
    });
    void pruneReports();
    setInterval(() => void pruneReports(), 86_400_000).unref();
  }
  return server;
}
