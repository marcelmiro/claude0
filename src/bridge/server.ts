/**
 * Portkey's HTTP/SSE transport over `core/`. No Claude-wrapping logic belongs here: a route
 * checks its request and calls `core/`.
 *
 * It binds loopback only and has no token: `request-guard.ts` is the access control (ADR 33).
 * `/decision`, `/message`, `/answer`, `/config` and `/dialog` are remote code execution
 * by design (`/config` is clamped to an allowlist).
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
import { answerSessionQuestion, clarifySessionQuestion, decideSessionApproval } from "../core/answers";
import { liveDialog, switchTarget, promptIsFor, answerDialog } from "../core/dialogs";
import { interruptSession } from "../core/interrupt";
import { createSession, restoreState, restoreSession, forkSession } from "../core/launch-session";
import { userEnqueueAfter, rememberQueuedSend, transcriptMark } from "../core/message-queue";
import { readPaneStatusline, stepModelEffort, contextWindow, setSessionModelEffort, isModelArg, isEffortArg } from "../core/model-effort";
import { pageOpenLine } from "../core/page-builds";
import { resolveSessionPane } from "../core/pane-session";
import { isRewinding, rewindSession } from "../core/rewind";
import { takeBack } from "../core/taken-back";
import { sendMessage, clearPaneInput } from "../core/send-message";
import { getTranscript, getTranscriptTail, transcriptRevAt, pendingScriptsFor } from "../core/session-transcript";
import { pendingToolFields } from "../core/slim-turns";
import { getSubagentTranscript, listSubagents } from "../core/subagents";
import type { SendReceipt, SendResult } from "../types";
import { NATIVE_STATUS_DIR, nativeStatus, parkedJobSessions, refreshNativeStatuses, shownSessionId } from "../core/session-state";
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
import { saveUploadedBytes, saveUploadedFile, uploadedFile } from "../core/uploads";
import { pruneReports, readReport, reportImage } from "../core/report-images";
import { exchanges } from "./public/exchanges.js";
import { reportReply } from "./public/report-parts.js";
import { CAUGHT_BATCH_CAP, CAUGHT_FIELD_CAPS, CLIENT_ERROR_FIELD_CAPS, CLIENT_ERROR_QUEUE_CAP } from "./public/client-errors.js";
import { firstLine, repeatsNote } from "../shared/error-text.js";
import { NET_TRACE_CAP } from "../shared/net-trace.js";
import { isPromptTurn, withFileRefs } from "../shared/message-text.js";
import { listPendingApprovals, loggedToolInput, snoozeSelfRequest } from "../core/approval";
import {
  CONSUMERS_DIR,
  isValidDeviceId,
  getVapidPublicKey,
  saveSubscription,
  sendWebPush,
  getSubscription,
  pushesSentSince,
  takeRecentPushes,
} from "../core/web-push";
import { deviceUsed } from "../core/last-device";
import { IN_USE_MS } from "../shared/in-use-ms.js";
import { watchEvents } from "../core/watch";
import { EVENTS_DIR, compactionInFlight, pendingToolCall, sessionPendingToolCall } from "../core/hook-events";
import { capturePane, killPane, listPanes } from "../core/tmux";
import { closeOut, type CloseVerb } from "../core/inbox-verbs";
import { isPermissionPrompt, sessionActivityAt } from "../core/status";
import {
  loadNameCache,
  nameOrder,
  saveNames,
  generateAIName,
  getSessionName,
  takeNamingLock,
  BACKGROUND_NAMING_TIMEOUT_MS,
  loadNamingSkips,
  setNamingSkip,
  inNamingCooldown,
  needsNaming,
  type NewName,
  shouldRebaseline,
  type NameCache,
  namingSource,
} from "../core/names";
import { buildSessionLabel, disambiguateByRepo, snippet } from "../core/session-label";
import { attentionNow } from "../core/attention";
import { classifyTransition } from "../core/notifications";
import { liveScriptTasks } from "../core/script-wait";
import { loadState, markRead, updateState } from "../core/state";
import { InboxStore } from "../core/inbox-store";
import { decideHandoff, pendingHandoff } from "../core/handoff";
import { composeSessions, sessionGroups, isWakePreset, type InboxSession } from "../core/inbox-model";
import { presetWakeAt } from "../shared/wake-abs";
import { orderInboxRows, type DiscoverySeen } from "./inbox-payload";
import { withDeadline } from "../core/deadline";
import { isRecord, str } from "../core/parse";
import * as stream from "./stream";
import { loadAllSessions } from "../core/search";
import { buildSearch, type SessionSearch } from "../core/search-rank";
import { fixtureData, fixtureSessions, fixtureTranscript } from "./fixtures";
import { readPr, sessionAsk } from "./focus";
import { probe } from "../core/doctor";
import { inOrder } from "./key-queue";
import { bindHostHeader, guardRequest, parseTailscaleStatus, tailnetIdentity, type GuardVerdict } from "./request-guard";
import type {
  ActionReply,
  AnswerRefusalCode,
  AnswerReply,
  ApprovalCard,
  BackgroundLead,
  BackgroundTask,
  ClarifyReply,
  ComposerConfig,
  DictationAvailability,
  DictationCleanRequest,
  DictationCleanup,
  DictationOutcome,
  DictateRefusal,
  DictateResponse,
  DictatedText,
  DeviceUseRequest,
  DictationForgetRequest,
  DictationOutcomeRequest,
  GuardRefusal,
  HistoryPayload,
  HistoryRow,
  NewSessionRequest,
  PendingApproval,
  PullRequestInfo,
  PushRecent,
  PushShown,
  PushSubscribeRequest,
  PushSubscribed,
  PushVapidKey,
  Refusal,
  RepoEntry,
  ReportImages,
  ReportResponse,
  RestoreState,
  Session,
  SessionPrs,
  SessionRow,
  SessionsPayload,
  SlashCommand,
  BridgePosts,
  SessionRead,
  SessionVerb,
  SessionVerbBodies,
  StreamOpenRequest,
  StreamPing,
  TranscriptLive,
  TranscriptPayload,
  TranscriptUnchanged,
  Untrusted,
  ClientError,
  CaughtError,
  CaughtErrorRequest,
  ClientErrorRequest,
  SessionStatus,
} from "../types";
import { debugEnabled, debugLog, traceCatch } from "../core/debug";

const PUBLIC_DIR = `${import.meta.dir}/public`;

// Serves canned data (fixtures.ts) instead of querying core/. The guard and static serving stay
// real.
const FIXTURES = !!process.env.CLAUDE0_BRIDGE_FIXTURES;
const DEV = !!process.env.CLAUDE0_DEV;
// A sandbox dev bridge runs with HOME in a throwaway directory (src/dev/sandbox.ts).
const SANDBOX = DEV && !!process.env.CLAUDE0_SANDBOX;
// Only the installed bridge names sessions and runs maintenance.
const PRIMARY = !FIXTURES && !DEV;
// Whether this bridge's claude0 state is its own. A live dev bridge shares the installed one's: it
// writes no bridge-consumer marker or panes/ files and never migrates the inbox, but its verbs act on
// real sessions.
const OWNS_HOME = !FIXTURES && (!DEV || SANDBOX);
// A live dev bridge: a prototype used for real work, on the installed one's state. The monitor pushes to
// its devices as to any other, so it takes their subscriptions and says when they are watching.
const LIVE = DEV && !SANDBOX && !FIXTURES;
// Never call discoverSessions directly: a live dev bridge's discovery must not write panes/.
const discover = (opts: Omit<NonNullable<Parameters<typeof discoverSessions>[0]>, "persistPanes"> = {}) =>
  discoverSessions({ ...opts, persistPanes: OWNS_HOME });

// An allow-map: never join a raw url.pathname onto PUBLIC_DIR (path traversal).
const STATIC: Record<string, string> = {
  "/": "index.html",
  "/app.js": "app.js",
  "/markup.js": "markup.js",
  "/table-layout.js": "table-layout.js",
  "/charts.js": "charts.js",
  "/drawing.js": "drawing.js",
  "/state.js": "state.js",
  "/bridge-json.js": "bridge-json.js",
  "/request.js": "request.js",
  "/repos.js": "repos.js",
  "/transcript.js": "transcript.js",
  "/net.js": "net.js",
  "/crash.js": "crash.js",
  "/client-errors.js": "client-errors.js",
  "/trace.js": "trace.js",
  "/feedback.js": "feedback.js",
  "/session-format.js": "session-format.js",
  "/row-moves.js": "row-moves.js",
  "/data.js": "data.js",
  "/push.js": "push.js",
  "/update.js": "update.js",
  "/stream.js": "stream.js",
  "/actions.js": "actions.js",
  "/clipboard.js": "clipboard.js",
  "/press.js": "press.js",
  "/images.js": "images.js",
  "/pages.js": "pages.js",
  "/keyboard.js": "keyboard.js",
  "/next-page.js": "next-page.js",
  "/turn.js": "turn.js",
  "/exchanges.js": "exchanges.js",
  "/report.js": "report.js",
  "/report-parts.js": "report-parts.js",
  "/report-document.js": "report-document.js",
  "/lightbox.js": "lightbox.js",
  "/reading-position.js": "reading-position.js",
  "/search-jump.js": "search-jump.js",
  "/reload.js": "reload.js",
  "/failed-sends.js": "failed-sends.js",
  "/waiting.js": "waiting.js",
  "/cards.js": "cards.js",
  "/dictation.js": "dictation.js",
  "/prepare-attachment.js": "prepare-attachment.js",
  "/send-failures.js": "send-failures.js",
  "/drafts.js": "drafts.js",
  "/deliver.js": "deliver.js",
  "/dictation-take.js": "dictation-take.js",
  "/slash-menu.js": "slash-menu.js",
  "/composer-button.js": "composer-button.js",
  "/links.js": "links.js",
  "/lists.js": "lists.js",
  "/quick-answer.js": "quick-answer.js",
  "/take-row.js": "take-row.js",
  "/composer.js": "composer.js",
  "/files.js": "files.js",
  "/sheets.js": "sheets.js",
  "/agents.js": "agents.js",
  "/history.js": "history.js",
  "/new-session.js": "new-session.js",
  "/wide.js": "wide.js",
  "/icons.js": "icons.js",
  "/press-menu.js": "press-menu.js",
  "/find.js": "find.js",
  "/session-menu.js": "session-menu.js",
  "/rows.js": "rows.js",
  "/keys.js": "keys.js",
  "/hold.js": "hold.js",
  "/confirm-sends.js": "confirm-sends.js",
  "/risks.js": "risks.js",
  "/swipe-actions.js": "swipe-actions.js",
  "/wide.css": "wide.css",
  "/pr.js": "pr.js",
  "/outgoing.js": "outgoing.js",
  "/dock-banner.js": "dock-banner.js",
  "/detail.js": "detail.js",
  "/sw.js": "sw.js",
  "/time-ago.js": "../../shared/time-ago.js",
  "/tool-label.js": "../../shared/tool-label.js",
  "/models.js": "../../shared/models.js",
  "/diff-lines.js": "../../shared/diff-lines.js",
  "/tap-target.js": "../../shared/tap-target.js",
  "/in-use-ms.js": "../../shared/in-use-ms.js",
  "/in-use.js": "in-use.js",
  "/wake-format.js": "../../shared/wake-format.js",
  "/wake-abs.js": "../../shared/wake-abs.js",
  "/sync.js": "../../shared/sync.js",
  "/reconnect.js": "../../shared/reconnect.js",
  "/net-trace.js": "../../shared/net-trace.js",
  "/wait-state.js": "../../shared/wait-state.js",
  "/message-text.js": "../../shared/message-text.js",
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

let bindHost = "";
const tailnet: { name: string | null; owner: string | null } = { name: null, owner: null };
let tailnetReadAt = 0;
let tailnetTriedAt = 0;
let tailnetRead: Promise<void> | null = null;
let tailnetProblem = "";
const TAILSCALE = Bun.which("tailscale") ?? "tailscale";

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
  // The last discovery, not sessionsPayload(): with a cache over 10s old that waits on a full
  // recompute, in front of the transcription the user is waiting for.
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
 * A good read is trusted for 30s, since the node can be renamed. A failed one (tailscale not up yet
 * at boot) may retry after 2s.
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
      noteTailnetProblem(`tailscale status --json failed: ${String(e)}`);
    } finally {
      tailnetRead = null;
    }
  })();
  return tailnetRead;
}

/** Logged once per distinct problem: the 2s retry would otherwise flood the journal. */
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

// `x-claude0-trace`: whether debug.log exists, so portkey sends its caught errors (docs/portkey.md § Caught errors).
function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "x-claude0-trace": debugEnabled() ? "1" : "0", ...extra },
  });
}

/** The server answers it 400 with `reason`, whichever route threw it. */
class BadRequest extends Error {
  constructor(readonly reason: "bad-args" | "bad-request") {
    super(reason);
  }
}

/**
 * Every value is unchecked until the route narrows it (docs/portkey.md § Typed bridge requests). A
 * body that isn't a JSON object is refused: read as an empty one, it would `/block` a session with
 * an empty note.
 */
async function jsonBody<T>(req: Request): Promise<Untrusted<T>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch (err) {
    traceCatch(err);
  }
  if (!isRecord(body)) throw new BadRequest("bad-request");
  return body;
}

// Large transcripts justify Brotli's CPU on a mobile link, off the event loop so status updates can
// pass a multi-MB download. SSE must stream unbuffered, and the service worker already caches the
// static shell. BREACH: no JSON body may ever echo attacker-influenced input next to a secret,
// since the compressed length would leak the secret to a tailnet observer.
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

// The shell's build id (ADR 38). public/ is served from disk with no bridge restart, so it is
// re-derived when a file's mtime or size changes, checked at most once a second. sw.js is outside
// the hash: it carries the id.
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
    // a shell file vanished mid-edit: keep the last id
  }
  return buildMemo.id;
}

const MODULES = Object.keys(STATIC).filter((path) => /\.m?js$/.test(path) && path !== "/sw.js");

/**
 * The page, asking for every module at an address of its build. WebKit answers a module it still holds
 * in memory without asking the worker, whatever its cache headers say, so at a fixed address the reload
 * into a new build ran the old one's code (docs/portkey.md § App shell and updates).
 */
function stampPage(html: string, build: string): string {
  const own = MODULES.map((path) => `"${path}": "${path}?b=${build}",`).join("\n          ");
  return html
    .replaceAll("__BUILD__", build)
    .replace(/"(\/[^"]+\.m?js)"/g, `"$1?b=${build}"`)
    .replace('"imports": {', `$&\n          ${own}`); // for the modules' own imports of each other
}

async function staticResponse(rel: string): Promise<Response> {
  const type = rel.endsWith(".html")
    ? "text/html;charset=utf-8"
    : rel.endsWith(".mjs") || rel.endsWith(".js")
      ? "text/javascript;charset=utf-8"
      : rel.endsWith(".json")
        ? "application/manifest+json;charset=utf-8"
        : rel.endsWith(".css")
          ? "text/css;charset=utf-8"
          : rel.endsWith(".png")
            ? "image/png"
            : "application/octet-stream";
  // Mobile Safari serves an old bundle without no-cache.
  const cache = rel.startsWith("vendor/") ? "public, max-age=86400" : "no-cache";
  // The worker installs a shell only when every file carries its own build (sw.js install). No
  // framing: a framed app's own fetches are same-origin and Serve attaches the owner's identity, so
  // request-guard can't tell a page on another site steering it (ADR 33).
  const build = shellBuild();
  const file = Bun.file(`${PUBLIC_DIR}/${DEV && !LIVE && rel === "sw.js" ? "sw-dev.js" : rel}`);
  const body =
    rel === "index.html"
      ? stampPage(await file.text(), build)
      : rel === "sw.js"
        ? (await file.text()).replaceAll("__BUILD__", LIVE ? "" : build) // with no build it keeps no shell
        : file;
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

/** By the id the phone gave each message, for when its answer got lost on the way back. The newest last. */
const receipts = new Map<string, Omit<SendReceipt, "upMs">>();
const RECEIPTS_MAX = 200;
async function withReceipt(req: Request, take: () => Promise<Response>): Promise<Response> {
  const id = req.headers.get("x-send-id");
  if (!id) return take();
  const note = (r: Omit<SendReceipt, "upMs">) => {
    receipts.delete(id);
    receipts.set(id, r);
    const oldest = receipts.size > RECEIPTS_MAX && receipts.keys().next();
    if (oldest && !oldest.done) receipts.delete(oldest.value);
  };
  note({ state: "busy" });
  try {
    const res = await take();
    const said: unknown = res.ok ? null : await res.clone().json();
    const reason = isRecord(said) ? str(said.reason) : undefined;
    note(res.ok ? { state: "sent" } : res.status < 500 ? { state: "refused", reason } : { state: "unsure" });
    return res;
  } catch (err) {
    note({ state: "unsure" });
    throw err;
  }
}

function sendResult(r: SendResult): Response {
  return json(r, r.ok ? 200 : 409);
}

/** A message for a session, resumed first when the phone asks for it. */
async function takeMessage(id: string, req: Request): Promise<Response> {
  if ((req.headers.get("content-type") || "").includes("multipart/form-data")) {
    const form = await req.formData().catch((err: unknown) => {
      traceCatch(err);
      return null;
    });
    if (!form) return json({ ok: false, reason: "bad-form" } satisfies Refusal, 400);
    // multipart/form-data rewrites every LF in a text field to CRLF, so a multi-line caption
    // would land as a turn the client's optimistic bubble (LF) never matches.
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
    const back = form.has("restore") ? await bringBack(id) : null;
    if (back && !back.ok) return sendResult(back);
    const r = await sendTracked(id, () => sendMessage(id, message, saved.paths), null);
    return sendResult(r);
  }
  const body = await jsonBody<SessionVerbBodies["message"]>(req);
  const text = body.text;
  if (typeof text !== "string") return json({ ok: false, reason: "bad-text" } satisfies Refusal, 400);
  const back = body.restore ? await bringBack(id) : null;
  if (back && !back.ok) return sendResult(back);
  const r = await sendTracked(id, () => sendMessage(id, text), text);
  return sendResult(r);
}

const bringingBack = new Map<string, Promise<SendResult>>();
/**
 * Resumes a closed session in a new window; ok at once when it already runs. A second request waits
 * for the first: two Claudes would write to one transcript.
 */
function bringBack(id: string): Promise<SendResult> {
  let p = bringingBack.get(id);
  if (!p) {
    p = resumeClosed(id).finally(() => bringingBack.delete(id));
    bringingBack.set(id, p);
  }
  return p;
}

async function resumeClosed(id: string): Promise<SendResult> {
  // Not skipArchived: that drops the archived sessions the phone lists.
  const look = async () => (await discover()).sessions.find((x) => x.id === id);
  let s = await look();
  // Listed as live with no pane: its Claude was closed a moment ago and is still going.
  for (const until = Date.now() + 5000; s && s.status !== "archived"; s = await look()) {
    if (await resolveSessionPane(id)) return { ok: true, sessionId: id }; // resumed at the desk before the tap
    if (Date.now() > until) return { ok: false, reason: "no-pane" };
    await Bun.sleep(300);
  }
  const paths = await sessionPaths(id, s);
  if (!paths) return { ok: false, reason: "no-transcript" };
  // A session whose worktree was deleted resumes in its base repo.
  const effectivePath = await recoverWorktreeTranscript(id, paths.repoPath, paths.basePath);
  const result = await restoreSession(id, effectivePath);
  // Restoring clears the parked or archived fact (ADR 35), but only once the window exists, so a
  // failed restore keeps the snooze or block.
  const store = result.ok ? getInboxStore() : null;
  if (store) {
    try {
      store.reopen(id, Date.now());
    } catch (err) {
      traceCatch(err);
    }
  }
  historyCache = null; // the row's isActive/restorable just changed
  kickSessionsPush(id);
  return result;
}

/**
 * When Claude was busy, also answers whether it queued the message, and remembers the text in case
 * the enqueue record carries none (`rememberQueuedSend`). Null `text` (a send with attachments)
 * skips both: the phone hands back only text sends on Stop.
 */
async function sendTracked(id: string, send: () => Promise<SendResult>, text: string | null): Promise<SendResult> {
  const { r, mark, from } = await inOrder(id, async () => {
    const from = Date.now();
    const mark = text !== null && (await nativeStatus(id, { fresh: true })) === "running" ? await transcriptMark(id) : null;
    return { r: await send(), mark, from };
  });
  if (!r.ok || !mark) return r;
  const queued = await userEnqueueAfter(mark, 600);
  if (queued && text !== null) rememberQueuedSend(mark.path, from, Date.now(), text);
  return { ...r, queued };
}

const UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

async function saveUploadedImages(files: File[]): Promise<{ paths: string[] } | { error: "bad-image" }> {
  const paths: string[] = [];
  for (const f of files) {
    const dest = await saveUploadedBytes(await f.arrayBuffer(), f.type);
    if (!dest) return { error: "bad-image" };
    paths.push(dest);
  }
  return { paths };
}

/** An image's bytes live in the JSONL after submit, so its file can go. */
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
        // vanished mid-scan
      }
    }
  } catch (err) {
    traceCatch(err);
    // no uploads dir yet
  }
}

/**
 * A label that degrades to the bare branch means the session has no name yet: what the user asked
 * for identifies it better.
 */
function sessionLabel(s: Session): string {
  const base = buildSessionLabel(s);
  if (base === s.branch) {
    const snip = snippet(s.firstPrompt);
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
  unreadAt: number | undefined,
  restorable?: RestoreState,
  pendingScriptCount?: number,
  background?: BackgroundLead,
): SessionRow {
  // Blocked on the user, read from the hook log rather than the status: discovery can mislabel a
  // live blocked session as `archived`. An in-flight auto-approved tool is not pending.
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
    // The monitor's ⚡: a finished turn or a block not yet seen at the desk or in portkey.
    unread,
    // A turn end whose ⚡ the monitor holds while the session waits on its own script
    // (core/turn-hold.ts); reading it on the phone drops it.
    held: held ? true : undefined,
    unreadAt: unreadAt === undefined ? undefined : new Date(unreadAt).toISOString(),
    firstPrompt: s.firstPrompt,
    modified: s.modified.toISOString(),
    // Falls back to the mtime when the transcript holds no timestamped turn.
    lastTurn: sessionActivityAt(s).toISOString(),
    // /clear mints a new id on the same pane, so the phone follows an archived session to the live one
    // that now holds its pane.
    paneId: s.tmuxPane?.paneId,
    // Archived sessions only.
    restorable,
    // Scripts still awaited, live sessions only: without it a `ready` session mid-wait reads as
    // done.
    pendingScripts: pendingScriptCount || undefined,
    background: background || undefined,
  };
}

/** Pane ids: those that want their owner, those whose turn-end alert the monitor holds, and since when. */
async function attentionPanes(sessions: Session[]): Promise<{ unread: Set<string>; held: Set<string>; since: Map<string, number> }> {
  const state = await loadState();
  let probed: ReturnType<typeof liveScriptTasks> | undefined;
  const scripts = () => (probed ??= liveScriptTasks(sessions.filter((s) => s.status === "ready").map((s) => s.id)));
  const unread = new Set<string>();
  const held = new Set<string>();
  const since = new Map<string, number>();
  await Promise.all(
    sessions.map(async ({ id, status, tmuxPane }) => {
      if (!tmuxPane) return;
      const { paneId } = tmuxPane;
      const st = state.sessions[paneId];
      const wants = await attentionNow(st, { id, paneId, status }, scripts);
      if (wants !== null) unread.add(paneId);
      if (st?.held) held.add(paneId);
      const at = st?.held?.since ?? wants ?? st?.lastTransition;
      if (at !== undefined) since.set(paneId, at);
    }),
  );
  return { unread, held, since };
}

/**
 * Drops the held turn-end alert too: the turn has been read, so its release must not push. The
 * monitor re-reads the flags from disk and preserves them, so this stays cleared until the next
 * real transition.
 */
async function markSessionRead(sessionId: string): Promise<void> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return;
  let cleared = false;
  // Read before the monitor's tick raised it, clearing nothing would leave that tick to alert about it.
  for (const until = Date.now() + 5000; ; await Bun.sleep(200)) {
    const state = updateState(({ sessions }) => (cleared = markRead(sessions[paneId])));
    if (cleared) return kickSessionsPush(sessionId);
    const seen = (state ?? (await loadState())).sessions[paneId];
    const status = lastDiscovered?.find((s) => s.id === sessionId)?.status;
    if (!seen || !status || classifyTransition(seen.status, status) === "none" || Date.now() > until) return;
  }
}

// Reads the last discovery: repo membership changes on human timescales, so no sweep of its own.
// `recent`: 0 = most used.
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
// When this bridge first saw an id whose transcript holds no timestamped turn yet: a stable age
// anchor, see DiscoverySeen.since.
const firstSeenAt = new Map<string, number>();
// Reused so a request needn't re-run the ps/tmux/git sweep.
let lastDiscovered: Session[] | null = null;

// Null when the store can't open (unwritable dir, corrupt db): the payload then carries only
// untagged rows, flagged stale.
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

// `applied: false` only for a failure before the first side effect: it promises a retry is safe.
function inboxUnavailable(): Response {
  return json({ ok: false, reason: "no-store", applied: false } satisfies ActionReply, 500);
}

/**
 * A verb on a session the daemon has never snapshotted (born since its last 3s tick, or the daemon
 * is down) writes a fact composeSessions can't surface: the session would vanish from the inbox. So
 * seed a minimal snapshot row from the bridge's own discovery; the daemon's preserve rule then
 * carries it.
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
    // only the row's visibility is at stake: the verb's own write already succeeded
  }
}

/**
 * Null when it went through. Refuses `no-pane`, filing nothing, when discovery lists the session on
 * a pane that can't be found now: filed anyway, it would look closed while its Claude ran on.
 */
async function closeSession(id: string, verb: CloseVerb): Promise<Response | null> {
  const store = getInboxStore();
  if (!store) return inboxUnavailable();
  const paneId = await resolveSessionPane(id);
  // Listed afresh: the last list can still show a window closed at the desk a moment ago.
  if (!paneId && (await discover()).sessions.find((s) => s.id === id)?.tmuxPane) {
    return json({ ok: false, reason: "no-pane" } satisfies Refusal, 409);
  }
  const now = Date.now();
  const filed = await closeOut(store, id, verb, now, async () => {
    seedInboxRow(store, id, now);
    if (paneId) await killPane(paneId);
  });
  if (!filed) return json({ ok: false, reason: "archived" } satisfies Refusal, 409);
  historyCache = null; // the closed session should surface in History at once
  kickSessionsPush(id);
  return null;
}

/**
 * A row for a session outside discovery's window (parked with no pane, or done approaching the 24h
 * edge): enough to list, open and restore it.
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
    firstPrompt: "",
    modified: at,
    lastTurn: at,
    restorable: await restoreState(s.id, s.repoPath ?? "", ""),
  };
}

let pushesLoggedAt = Date.now();
/** Which returns to the app a notification came before: read with the wait-traces (docs/notifications.md § Preload). */
function logSentPushes(): void {
  for (const push of pushesSentSince(pushesLoggedAt)) {
    console.log(`push-sent: ${JSON.stringify({ ...push, at: new Date(push.at).toISOString() })}`);
    pushesLoggedAt = Math.max(pushesLoggedAt, push.at);
  }
}

// A repo appearing or disappearing is a human-timescale event.
const REPOS_TTL = 15_000;
const cachedRepos = swrCache(REPOS_TTL, () => reposPayload());

/**
 * Stale-while-revalidate: an expired hit is served while one recompute runs behind it, and a failed
 * recompute keeps the old value. A cold miss, or an expired value `servable` rejects, blocks the
 * request.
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
    if (!hit) return start(key);
    if (Date.now() - hit.ts >= ttl) {
      if (!servable(hit.value)) return start(key);
      start(key).catch((err: unknown) => {
        traceCatch(err);
      });
    }
    return hit.value;
  };
}

// The changed-files list opens over a thread whose header asks for the branch's size too, so every
// transcript revision asks twice: 1s of freshness collapses that into one git sweep. An edit made
// elsewhere shows on the fetch after. `/diff` shares it to resolve renames; a stale `orig` corrects
// itself on the next fetch.
const CHANGES_TTL = 1000;
const cachedBranchChanges = swrCache(CHANGES_TTL, (sessionId) => branchChanges(sessionId));

// GitHub is the slow part, and a PR's state changes on human timescales, so each lookup is reused
// for a minute. The set of PRs is rebuilt from the transcript on every request, so one the session
// just opened shows at once. The branch lookup is per session: one opened just after its checkout
// switched branches looks the new one up.
const PR_TTL = 60_000;
// A lookup whose subprocess exit is lost (core/deadline.ts) would sit in flight forever; rejecting
// clears it, so the next request retries.
const gh = <T>(lookup: Promise<T>) => withDeadline(lookup, 20_000, "PR lookup");
const prByNumber = swrCache(PR_TTL, (key) => {
  const i = key.lastIndexOf("#");
  return gh(pullRequestInRepo(key.slice(0, i), Number(key.slice(i + 1))));
});
const prRead = swrCache(
  PR_TTL,
  (key) => gh(readPr(key.slice(0, key.lastIndexOf("#")), Number(key.slice(key.lastIndexOf("#") + 1)))),
  (v) => v !== null,
);
// A stale "no PR" is never served: it would hide the PR just opened, and one the transcript scan
// can't see (`gh pr create | tail -1` keeps only gh's trailing hint) would stay missing until the
// session next writes.
const prByBranch = swrCache(
  PR_TTL,
  (key) => gh(branchPullRequest(key.slice(key.indexOf("\0") + 1))),
  (v) => v.state !== "no-pr" && v.state !== "local-only",
);
const prSlug = swrCache(PR_TTL, (dir) => gh(repoSlug(dir)));
// Caught after the cache, so a timed-out lookup is retried rather than cached, and reads as
// unknown: a line may be missing, never wrong.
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
// The scan is incremental and pins worktree PRs, so it lives across requests. One compute runs per
// session and at most one waits. A request joins only the waiting one: a running one may already
// have scanned past the point where the newest PR landed.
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

// Keyed by repo dir. "" (a session with no live pane) holds only the builtin and user commands.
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
 * A projection up to SESSIONS_FRESH_MS old serves as-is; up to SESSIONS_MAX_STALE_MS, it serves
 * with a recompute behind it. Past that the request waits: a phone returning from a long background
 * must paint the current world, not its last connected moment's.
 */
const SESSIONS_FRESH_MS = 1000;
const SESSIONS_MAX_STALE_MS = 10_000;
let sessionsRefreshing: Promise<SessionsPayload> | null = null;

/** Rejections propagate to the awaiting callers. */
function startSessionsRefresh(): Promise<SessionsPayload> {
  if (!sessionsRefreshing) {
    // Every request joins this one promise, so a compute that never settles (a lost subprocess
    // exit, core/deadline.ts) must reject: the next request then starts a fresh one.
    sessionsRefreshing = withDeadline(computeSessionsPayload(), 30_000, "sessions compute")
      .then((value) => {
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
    });
  return sessionsCache.value;
}

// History: every session Claude still retains, with no 24h window, kept between a search's keystrokes;
// archive and restore drop it.
const HISTORY_PAGE = 50;
const HISTORY_TTL_MS = 15_000;
let historyCache: { ts: number; search: Promise<SessionSearch>; loaded?: SessionSearch } | null = null;

/**
 * Discovery's row, else (for a session older than discovery's 24h archived sweep) its History row;
 * null when neither has it.
 */
async function sessionPaths(id: string, s: Session | undefined): Promise<{ repoPath: string; basePath: string } | null> {
  if (s) return { repoPath: s.repoPath, basePath: s.baseRepoPath };
  const entry = (await historySearch()).all.find((e) => e.sessionId === id);
  return entry ? { repoPath: entry.projectPath, basePath: entry.baseRepoPath } : null;
}

/**
 * A request arriving mid-load waits for the same load, unless something dropped the cache meanwhile. One
 * that finds an old copy gets it at once, and the next gets the fresh one: reading every session again
 * takes seconds.
 */
function historySearch(): Promise<SessionSearch> {
  const old = historyCache;
  if (old && Date.now() - old.ts < HISTORY_TTL_MS) return old.search;
  const load: NonNullable<typeof historyCache> = { ts: Date.now(), search: loadHistory(), loaded: old?.loaded };
  historyCache = load;
  load.search.then(
    (search) => (load.loaded = search),
    (err: unknown) => {
      traceCatch(err); // the request itself still fails; the next one loads again
      if (historyCache === load) historyCache = null;
    },
  );
  return old?.loaded ? Promise.resolve(old.loaded) : load.search;
}

async function loadHistory(): Promise<SessionSearch> {
  const nameCache = await loadNameCache();
  // isActive means a live pane to switch to; discovery's archived entries carry ids too and must
  // not count.
  const live = (lastDiscovered ?? []).filter((s) => s.tmuxPane);
  return buildSearch(await loadAllSessions(nameCache, live));
}

export async function historyPayload(params: URLSearchParams, search: SessionSearch): Promise<HistoryPayload> {
  const id = params.get("id");
  const q = (params.get("q") || "").trim();
  const repo = (params.get("repo") || "").trim();
  const offset = Math.max(0, Math.floor(Number(params.get("offset"))) || 0);
  const home = homedir();
  const roots = (await loadConfig()).repositories.roots.map((p) => p.replace(/^~/, home).replace(/\/+$/, ""));

  // Before the repo filter, so its menu lists every repo the query still matches.
  const found = search.find(q);
  const matched = found.entries;
  const repoCounts = new Map<string, number>();
  for (const e of matched) repoCounts.set(e.repo, (repoCounts.get(e.repo) ?? 0) + 1);

  // The menu is for your own repos: a direct child of a configured root, a root that is itself a repo
  // (`~/.dotfiles`), or $HOME, where general sessions live. The temp clones Claude spawned aren't in
  // it; their rows still list.
  const primary = new Set<string>();
  for (const e of matched) {
    const base = (e.baseRepoPath || "").replace(/\/+$/, "");
    if (base === home || roots.some((r) => base === r || (base.startsWith(`${r}/`) && !base.slice(r.length + 1).includes("/")))) {
      primary.add(e.repo);
    }
  }

  const inRepo = repo ? matched.filter((e) => e.repo === repo) : matched;
  const listed = id ? search.all.filter((e) => e.sessionId === id) : inRepo;
  // Before the first await: the index can move a match's passage.
  const rows = listed.slice(offset, offset + HISTORY_PAGE).map((e) => ({ e, match: id ? undefined : found.match(e) }));

  const payload: HistoryRow[] = await Promise.all(
    rows.map(async ({ e, match }): Promise<HistoryRow> => ({
      id: e.sessionId,
      repo: e.repo,
      branch: e.branch,
      name: e.name,
      firstPrompt: e.firstPrompt,
      lastAssistant: e.lastAssistant,
      modified: e.modified.toISOString(),
      isActive: e.isActive,
      match,
      // Disk checks, so only for the returned page.
      restorable: e.isActive ? undefined : await restoreState(e.sessionId, e.projectPath, e.baseRepoPath),
    })),
  );

  return {
    rows: payload,
    total: listed.length,
    next: offset + rows.length < listed.length ? offset + rows.length : null,
    repos: [...repoCounts.entries()]
      .filter(([r]) => primary.has(r))
      .map(([r, count]): HistoryPayload["repos"][number] => ({ repo: r, count })),
  };
}

async function computeSessionsPayload(): Promise<SessionsPayload> {
  const now = Date.now();
  const nameCache = await loadNameCache();
  const { sessions } = await discover({ nameMap: nameCache.names, archivedTtlMs: 15_000 });
  lastDiscovered = sessions;
  const approvalIds = new Set(listPendingApprovals().map((a) => a.sessionId));
  const tracked = sessions.filter((s) => s.id); // untracked panes (no id) are unaddressable
  for (const s of tracked) if (s.status === "waiting" && isRewinding(s.id)) s.status = "idle";
  const { unread, held, since } = await attentionPanes(tracked);
  // Parent session id → its live parked job's id. The job's hook state and scripts are recorded
  // under the job's id, while the phone lists the parent.
  const parkedJobs = await parkedJobSessions();
  // One event-log read per session per build: the waiting check and projectSession both need it.
  const pendingById = new Map(
    tracked.map((s): [string, ReturnType<typeof pendingToolCall>] => [s.id, sessionPendingToolCall(s.id, parkedJobs)]),
  );
  // A permission prompt has a pending-file only when the PreToolUse hook holds it for the phone;
  // any other shows only on the pane. Uses the same predicates as the conversation's cards
  // (resolveApproval, resolveDialog), so a row never promises a card that doesn't render.
  const dialogIds = new Set<string>();
  await Promise.all(
    tracked.map(async (s) => {
      if (s.status !== "waiting" || approvalIds.has(s.id) || !s.tmuxPane) return;
      const pt = pendingById.get(s.id) ?? null;
      if (pt?.name === "AskUserQuestion" && pt.question) return;
      const capture = await capturePane(s.tmuxPane.paneId);
      if (isAttachedApproval(s.id, pt, capture)) approvalIds.add(s.id);
      else if (resolveDialog(await nativeStatus(s.id), null, pt, capture)) dialogIds.add(s.id);
    }),
  );
  for (const s of tracked) s.name = getSessionName(s.id, nameCache) || s.name;
  const dnMap = disambiguateByRepo(
    tracked.map((s) => ({ id: s.id, name: s.name, repo: s.repo })),
    nameOrder(nameCache),
  );
  for (const s of tracked) s.name = dnMap.get(s.id) ?? s.name;
  const restorableMap = new Map<string, RestoreState>();
  await Promise.all(
    tracked
      .filter((s) => s.status === "archived")
      .map(async (s) => {
        restorableMap.set(s.id, await restoreState(s.id, s.repoPath, s.baseRepoPath));
      }),
  );
  // Sessions with a live Claude only: without one the task runner is gone, and a stale "pending"
  // would mark a dead session forever. A parked job's scripts are recorded in the job's own
  // transcript, so count both.
  const scriptCounts = new Map<string, number>();
  const leads = new Map<string, BackgroundLead>();
  await Promise.all(
    tracked
      .filter((s) => s.status === "running" || s.status === "ready" || s.status === "waiting")
      .map(async (s) => {
        const ids = [s.id, parkedJobs.get(s.id)].filter((id): id is string => !!id);
        const paths = (await Promise.all(ids.map((id) => resolveTranscriptPath(id)))).filter((p): p is string => !!p);
        const tasks = (await Promise.all(paths.map(pendingScriptsAt))).flat();
        // From the agents' own files: one resumed with SendMessage has no Agent launch in the
        // parent transcript to count.
        const agents: BackgroundTask[] = (await Promise.all(ids.map(async (id) => listSubagents(await resolveTranscriptPaths(id)))))
          .flat()
          .filter((a) => a.status === "running")
          .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))
          .map((a) => ({ toolUseId: a.agentId, kind: "agent", label: a.description || a.agentType, status: "pending" }));
        if (tasks.length > 0) scriptCounts.set(s.id, tasks.length);
        const lead = await backgroundLead([...tasks, ...agents]);
        // Status detection already captured the pane, which shows the workflow's total.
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
      !!s.tmuxPane && unread.has(s.tmuxPane.paneId),
      !!(s.tmuxPane && held.has(s.tmuxPane.paneId)),
      s.tmuxPane && since.get(s.tmuxPane.paneId),
      restorableMap.get(s.id),
      scriptCounts.get(s.id),
      leads.get(s.id),
    ),
  );
  // The store decides every row's section (ADR 13); the bridge only joins row detail by id. Rows
  // with no store row (idle panes, 24h-window archived) follow untagged: they never render in the
  // home list, but the client still looks sessions up by id in this payload.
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
      // A question left open in the hook log of a session closed without a pane must not pull it
      // back into Needs You.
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
      // store unreadable this pass: serve the untagged rows, flagged stale
    }
  }
  await Promise.all(
    rows.map(async (r) => {
      const ask = r.inbox && r.inbox.section !== "done" ? await sessionAsk(r.id) : null;
      if (ask) r.ask = ask;
    }),
  );
  const payload = { sessions: rows, inboxStale };
  sessionsCache = { ts: now, value: payload };
  if (PRIMARY) maybeGenerateNames(tracked, nameCache);
  return payload;
}

// The monitor names only sessions that have no name, and only while a tmux client is attached:
// renaming one whose subject drifted happens here alone (docs/naming.md § Refresh). The naming lock
// keeps the two from naming a session twice.
let namingActive = false;
const NAMING_BATCH = 3; // keep concurrent `claude -p` low so cold starts don't starve past the timeout

function maybeGenerateNames(sessions: Session[], cache: NameCache): void {
  if (namingActive) return;
  namingActive = true;
  let release: (() => void) | null = null;
  void (async () => {
    try {
      const skips = await loadNamingSkips();
      const todo = sessions
        .filter(
          (s) => s.id && !inNamingCooldown(skips, s.id, cache) && (s.firstPrompt || s.lastPrompt) && needsNaming(cache, s.id, s.lastPrompt),
        )
        .slice(0, NAMING_BATCH);
      if (todo.length === 0) return;
      release = takeNamingLock();
      if (!release) return; // the monitor is naming
      const named: NewName[] = [];
      await Promise.all(
        todo.map(async (s) => {
          const { transcriptBytes, ...extras } = await readNamingExtras(s.repoPath, s.id);
          const name = await generateAIName({
            sessionId: s.id,
            firstPrompt: s.firstPrompt,
            lastPrompt: s.lastPrompt,
            ...extras,
            // The transcript's branch beats the live HEAD (see the monitor's note).
            branch: extras.dominantBranch || s.branch,
            siblingNames: sessions
              .filter((o) => o.id !== s.id && o.repoPath === s.repoPath)
              .map((o) => cache.names[o.id] ?? "")
              .filter(Boolean),
            // Withheld once the session has outgrown its name, so a stale one can't anchor forever.
            currentName: shouldRebaseline(cache, s.id, transcriptBytes) ? undefined : cache.names[s.id],
            // Nothing awaits this loop, so it can outwait haiku's latency spikes (5–35s measured).
            timeoutMs: BACKGROUND_NAMING_TIMEOUT_MS,
          });
          // On success too, so a drifting session isn't renamed over and over.
          await setNamingSkip(s.id);
          if (name) named.push({ sessionId: s.id, name, source: namingSource(s), bytes: transcriptBytes });
        }),
      );
      if (named.length > 0) {
        await saveNames(named, PATHS.transcripts);
        kickSessionsPush();
      }
    } catch (err) {
      traceCatch(err);
    } finally {
      release?.();
      namingActive = false;
    }
  })();
}

// The PreToolUse holds act only while the bridge-consumer marker is fresh (CONSUMER_FRESH_S,
// cli.ts): its mtime is the only on-disk sign that a phone is connected. A live dev bridge is not
// the phone, so it never writes one.
function touchMarker(path: string): void {
  try {
    closeSync(openSync(path, "w")); // bumps the mtime
  } catch (err) {
    traceCatch(err);
  }
}
function clearMarker(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    traceCatch(err);
    // already gone
  }
}

// consumers/<deviceId>: what push suppression reads. The PreToolUse holds read the aggregate
// PATHS.bridgeConsumer instead.
/** When each device was last used, as its page says. Forgotten in a restart, which the page answers by saying it again. */
const usedAt = new Map<string, number>();
/** Connected isn't enough: an app left open on a desk stays connected with nobody there. */
function markDevice(deviceId: string): void {
  if (!OWNS_HOME && !LIVE) return;
  if (Date.now() - (usedAt.get(deviceId) ?? 0) >= IN_USE_MS) return clearDeviceConsumer(deviceId);
  try {
    mkdirSync(CONSUMERS_DIR, { recursive: true });
  } catch (err) {
    traceCatch(err);
  }
  touchMarker(`${CONSUMERS_DIR}/${deviceId}`);
}
function clearDeviceConsumer(deviceId: string): void {
  if (OWNS_HOME || LIVE) clearMarker(`${CONSUMERS_DIR}/${deviceId}`);
}

/** Null when `e` isn't a reported error. */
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

/** Null when `e` isn't a caught error. */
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

function deviceOf(req: Request): string | undefined {
  const d = req.headers.get("x-claude0-device");
  return isValidDeviceId(d) ? d : undefined;
}

const IDLE_RECOMPUTE_MS = 15_000;
let idleRecompute: ReturnType<typeof setTimeout> | null = null;

/** A `sessionId` also pushes that session's transcript to its subscribers. */
function kickSessionsPush(sessionId?: string): void {
  // The canned payload is the state: never push a real recompute over it.
  if (FIXTURES) {
    if (sessionId) scheduleTranscriptPush(sessionId);
    return;
  }
  // No stream client: hook events fire on every tool call in every session (~40 full recomputes a
  // minute measured) and nobody receives the push. Recompute at most every IDLE_RECOMPUTE_MS, so
  // naming (ADR 28) and the cached payload still move.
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
    // The running compute won't see this change, so run one more after it. Concurrent calls join
    // that one.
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

// Hook events arrive already debounced (150ms, watchEvents); the JSONL watcher asks for 100ms,
// about Claude's gap between a burst's records. The earliest deadline wins: a later event never
// postpones a pending push, however busy the session's writes are.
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

// One compose in flight per session: a long transcript's first read outlasts the
// push delays, and two overlapping ones could finish out of order and push an older thread over a
// newer one. Value: whether a re-run was asked for.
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
        // The stream is never compressed, so log a big frame: sizes and counts only, never content.
        if (f.bytes >= PUSH_TRACE_BYTES) console.error(`push-trace: ${JSON.stringify({ ...f, turns })}`);
      }
    }
  } catch (err) {
    traceCatch(err);
    // the next change, or the client's fallback GET, covers it
  } finally {
    const again = txComposing.get(sessionId);
    txComposing.delete(sessionId);
    if (again) void pushTranscriptNow(sessionId);
  }
}

// The transcript grows mid-turn with no hook event (streamed text, queue consumption). Watches the
// parent dir: fs.watch on the file itself breaks on an atomic rename-replace.
const subWatchers = new Map<string, FSWatcher>();
// Per-device call generation: a call whose path resolves after a newer one's must not install its
// watcher. Comparing subscriptions can't tell A→B→A from plain A.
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
    const txId = await shownSessionId(sessionId);
    const path = await resolveTranscriptPath(txId);
    if (!path) return; // no file yet — hook-event pushes still cover it
    const cut = path.lastIndexOf("/");
    const dir = path.slice(0, cut);
    const base = path.slice(cut + 1);
    const w = watch(dir, (_event, filename) => {
      if (filename === base) scheduleTranscriptPush(sessionId, 100);
    });
    if (subWatcherGen.get(deviceId) === gen) subWatchers.set(deviceId, w);
    else w.close();
  } catch (err) {
    traceCatch(err);
    // hook events still drive pushes
  }
}

function streamResponse(deviceId?: string, takesRows = false): Response {
  let self: ReadableStreamDefaultController;
  const body = new ReadableStream({
    start(controller) {
      self = controller;
      stream.addClient(controller, deviceId, takesRows);
      if (OWNS_HOME) touchMarker(PATHS.bridgeConsumer);
      controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      // No transcript here: the client re-declares its subscription on every open, carrying the rev
      // it holds.
      const cached = FIXTURES ? fixtureSessions() : sessionsCache?.value;
      const cachedAt = sessionsCache?.ts ?? Date.now();
      // An old snapshot keeps this client's pill on "syncing" until a fresher computedAt reaches it.
      const old = Date.now() - cachedAt >= SESSIONS_MAX_STALE_MS;
      if (cached) stream.pushSessions(cached, cachedAt, { only: controller, old });
      if (!FIXTURES)
        void startSessionsRefresh().catch((err: unknown) => {
          traceCatch(err);
        });
    },
    cancel() {
      if (stream.removeClient(self) === 0 && OWNS_HOME) clearMarker(PATHS.bridgeConsumer);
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

// Only an approval that needs a decision, never the in-flight pendingTool. A call the PreToolUse
// hook holds for the phone has a pending-file; one left at the desk has none, so confirm its prompt
// is live on the pane and build the same card from the pending tool call.
function resolveApproval(
  txId: string,
  id: string,
  pt: ReturnType<typeof pendingToolCall>,
  pane: string | null,
  capture: string,
): ApprovalCard | null {
  let approval: PendingApproval | null = listPendingApprovals().find((a) => a.sessionId === txId) ?? null;
  if (!approval && pane && pt && isAttachedApproval(txId, pt, capture)) {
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
 * A permission prompt on the pane asking about the pending tool call. Any other prompt (a
 * subagent's) goes to the dialog card.
 */
function isAttachedApproval(txId: string, pt: ReturnType<typeof pendingToolCall>, capture: string): boolean {
  if (!pt || (pt.name === "AskUserQuestion" && pt.question) || !isPermissionPrompt(capture)) return false;
  return promptIsFor(capture, pt, () => loggedToolInput(txId, pt.toolUseId));
}

// A dialog covering the input box; null when a question or an approval explains the screen, since
// those have their own cards.
function resolveDialog(status: SessionStatus | null, approval: unknown, pt: ReturnType<typeof pendingToolCall>, capture: string) {
  if (approval || (pt?.name === "AskUserQuestion" && pt.question)) return null;
  const dialog = liveDialog(status, capture);
  return dialog && { ...dialog, switchTo: switchTarget(dialog) };
}

// The transcript shows nothing of a compaction until it ends. Sent only while true: an omitted
// field means cleared.
async function compactingField(txId: string): Promise<Pick<TranscriptPayload, "compacting" | "compactingSince">> {
  const inFlight = compactionInFlight(txId);
  if (!inFlight || (await nativeStatus(txId)) !== "running") return {};
  return { compacting: true, compactingSince: inFlight.since ? new Date(inFlight.since).toISOString() : undefined };
}

/**
 * `txId` is the conversation `id`'s pane shows (`shownSessionId`): hook state is the shown
 * session's, screen state the pane's.
 */
async function liveState(
  id: string,
  txId: string,
  pane: string | null,
  scripts: TranscriptLive["pendingScripts"],
): Promise<TranscriptLive> {
  // One capture serves every read of the pane below.
  const capture = pane ? await capturePane(pane) : "";
  const pt = pendingToolCall(txId);
  const approval = resolveApproval(txId, id, pt, pane, capture);
  // Only the pane shows the user's custom statusline and the auto/plan mode.
  const statusline = pane ? { ...stepModelEffort(txId), ...(await readPaneStatusline(pane, capture)) } : {};
  return {
    ...pendingToolFields(pt),
    pendingScripts: scripts?.length ? withScreenTotals(scripts, capture) : undefined,
    approval,
    dialog: pane && !isRewinding(id) ? resolveDialog(await nativeStatus(id), approval, pt, capture) : null,
    ...statusline,
    ...(await compactingField(txId)),
    autoCompactWindow: await autoCompactWindow(),
    contextWindow: contextWindow(txId, statusline.statusline),
  };
}

/** `tail`: the newest turns will do, when all of them take a while to read. */
async function composeTranscriptPayload(id: string, tail: number | null = null): Promise<TranscriptPayload> {
  const txId = await shownSessionId(id);
  const [tx, pane] = await Promise.all([
    (async () => (tail && (await getTranscriptTail(txId, tail))) || getTranscript(txId))(),
    resolveSessionPane(id),
  ]);
  return { ...tx, ...(await liveState(id, txId, pane, tx.pendingScripts)) };
}

/** The `?tail=` of a request, or null for the whole thread. */
export function tailAsked(url: URL): number | null {
  const n = Number(url.searchParams.get("tail"));
  return Number.isInteger(n) && n >= 1 && n <= 500 ? n : null;
}

/**
 * Trims to the last n turns for the first paint. The partial copy loses its `rev`: it must never
 * satisfy the `?rev=` short-circuit, or be held by the client as a full revision.
 */
export function applyTail(payload: TranscriptPayload, n: number | null): TranscriptPayload {
  if (n === null) return payload;
  const turns = payload.turns;
  if (!Array.isArray(turns) || turns.length <= n) return payload;
  const { rev: _rev, ...rest } = payload;
  return { ...rest, turns: turns.slice(-n), partial: true };
}

// The second group is the image's `ref`: "<uuid>/<index>".
const IMAGE_PATH = /^\/sessions\/([^/]+)\/image\/([^/]+\/\d+)$/;

type Method = "GET" | "POST";
type RouteCtx = { req: Request; url: URL };
type Handler = (ctx: RouteCtx) => Response | Promise<Response>;

// `abs` comes validated from safeRepoPath, so git only ever sees a path inside the repo.
const relTo = (root: string, abs: string) => relative(root, abs);

const ROUTES: Partial<Record<`${Method} ${string}`, Handler>> & Record<`POST ${keyof BridgePosts}`, Handler> = {
  "GET /sessions": async () => json(await sessionsPayload()),
  // EventSource can't set headers, so the deviceId rides a query param here.
  "GET /stream": ({ url }) => {
    const d = url.searchParams.get("device");
    const device = isValidDeviceId(d) ? d : undefined;
    if (device)
      console.log(
        pageOpenLine({ device, build: url.searchParams.get("build"), name: url.searchParams.get("name") }, url.searchParams.get("push")),
      );
    return streamResponse(device, url.searchParams.has("rows"));
  },
  "GET /push/vapid-key": async () => {
    try {
      return json({ key: await getVapidPublicKey() } satisfies PushVapidKey);
    } catch (err) {
      traceCatch(err);
      // Refuse rather than hand out a key that won't survive the process.
      return json({ ok: false, reason: "vapid-unavailable" } satisfies Refusal, 500);
    }
  },
  "POST /push/subscribe": async ({ req }) => {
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
    const known = getSubscription(body.deviceId) !== null;
    saveSubscription(body.deviceId, {
      endpoint: sub.endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });
    // The first one shows on the device that it works, or by not coming that it doesn't.
    if (!known) {
      const hello = {
        title: "Notifications are on",
        body: "A session that needs you tells the device you used last, and your iPhone if you don't respond.",
        sessionId: "",
      };
      const device = body.deviceId;
      void sendWebPush(device, hello)
        .then((sent) => console.log(`push-hello: ${JSON.stringify({ device, sent })}`))
        .catch((err) => {
          traceCatch(err);
        });
    }
    return json({ ok: true });
  },
  // pushManager.getSubscription() can't see a subscription pruned on the server (404/410/VAPID
  // mismatch), so the client asks at launch.
  "GET /push/subscribed": ({ url }) => {
    const d = url.searchParams.get("device");
    return json({ subscribed: isValidDeviceId(d) && getSubscription(d) !== null } satisfies PushSubscribed);
  },
  // Delete-on-read: one push, one tap attribution (shared/tap-target.js).
  "GET /push/recent": ({ url }) => {
    logSentPushes(); // before they go
    const d = url.searchParams.get("device");
    return json({ pushes: isValidDeviceId(d) ? takeRecentPushes(d) : {} } satisfies PushRecent);
  },
  // A push its service took can still not show: the worker reports what is on the lock screen right after one, the page
  // what is left there when it opens.
  "POST /push/shown": async ({ req }) => {
    const { session, shown, error } = await jsonBody<PushShown>(req);
    const by = session === "" ? (deviceOf(req) ?? "?") : "worker";
    console.log(`push-shown: ${JSON.stringify({ by, session, shown: Array.isArray(shown) ? shown.slice(0, 20) : null, error })}`);
    return json({ ok: true });
  },
  // The sendBeacon target when the app is hidden. The client closes its EventSource first, so no
  // heartbeat re-touches the marker. The body is text/plain: sendBeacon can't set headers.
  "POST /push/goodbye": async ({ req }) => {
    const d = (
      await req.text().catch((err: unknown) => {
        traceCatch(err);
        return "";
      })
    ).trim();
    if (isValidDeviceId(d)) {
      clearDeviceConsumer(d);
      // Backgrounded means not watching. The client re-subscribes on return (/stream/open).
      stream.subscribe(d, null);
      void watchSubscription(d, null);
    }
    return json({ ok: true });
  },
  "GET /send": ({ url }) =>
    json({
      ...(receipts.get(url.searchParams.get("id") ?? "") ?? { state: "unknown" }),
      upMs: Math.round(process.uptime() * 1000),
    } satisfies SendReceipt),
  "GET /pr-read": async ({ url }) => {
    const repo = url.searchParams.get("repo") ?? "";
    const number = Number(url.searchParams.get("number"));
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(number) || number < 1)
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    const pr = await prRead(`${repo}#${number}`);
    return json(pr, pr ? 200 : 502);
  },
  "GET /repos": async () => json(await cachedRepos("")),
  "GET /history": async ({ url }) => json(await historyPayload(url.searchParams, await historySearch())),
  "POST /sessions/new": async ({ req }) => {
    const body = await jsonBody<NewSessionRequest>(req);
    if (typeof body.path !== "string" || typeof body.name !== "string") {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    // The phone mints the id so a launch whose response the network lost is still found by it.
    const sid = body.sessionId ?? crypto.randomUUID();
    if (typeof sid !== "string" || !isValidSessionId(sid)) return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    return sendResult(await createSession(body.path, body.name, sid));
  },
  // `sessionId: null` unsubscribes; `rev` and `marks` are what the device holds (docs/sync.md).
  "POST /stream/open": async ({ req }) => {
    const body = await jsonBody<StreamOpenRequest>(req);
    const sid = body.sessionId;
    // The id reaches resolveTranscriptPath's Glob, where metacharacters ("*", "../") would widen
    // the scan past the named session.
    if (sid !== null && (typeof sid !== "string" || !isValidSessionId(sid))) {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    const deviceId = deviceOf(req);
    if (!deviceId) return json({ ok: false, reason: "no-device" } satisfies Refusal, 400);
    stream.subscribe(
      deviceId,
      sid,
      typeof body.rev === "string" ? { rev: body.rev, marks: str(body.marks) ?? "", bulk: str(body.bulk) ?? "" } : null,
    );
    void watchSubscription(deviceId, sid);
    if (sid) void pushTranscriptNow(sid);
    return json({ ok: true });
  },
  "POST /device/use": async ({ req }) => {
    const { ago, phone } = await jsonBody<DeviceUseRequest>(req);
    const deviceId = deviceOf(req);
    if (!deviceId || typeof ago !== "number" || !(ago >= 0)) return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    const at = Date.now() - ago;
    usedAt.set(deviceId, Math.max(at, usedAt.get(deviceId) ?? 0));
    markDevice(deviceId);
    if (PRIMARY || LIVE) deviceUsed(deviceId, at, phone === true);
    return json({ ok: true } satisfies ActionReply);
  },
  // Dictation: ADR 37, docs/portkey.md § Dictation.
  "GET /dictation": () => json({ available: !!openaiKey() } satisfies DictationAvailability),
  "POST /dictation/clean": async ({ req }) => {
    const { id } = await jsonBody<DictationCleanRequest>(req);
    if (typeof id !== "string") return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    const p = takeDictation(id);
    if (!p) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    const t0 = performance.now();
    const r = await cleanDictation(p.raw, p.ctx);
    const ms = Math.round(performance.now() - t0);
    logDictationTake({
      id,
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
  },
  "GET /composer": async () => {
    const cfg = await loadConfig(); // a broken config is a logged 500, never the default pins
    return json({ skills: cfg.ui.composerSkills ?? DEFAULT_CONFIG.ui.composerSkills } satisfies ComposerConfig);
  },
  // docs/portkey.md § Network trace. A timed wait and an opened search result (docs/search.md § What was
  // opened) get their own tags, so `grep net-trace` stays failures only.
  "POST /net/trace": async ({ req }) => {
    // NetTraceRequest, logged as it is.
    const entries: unknown = await req.json().catch((err: unknown) => {
      traceCatch(err);
      return [];
    });
    if (Array.isArray(entries)) {
      const list: unknown[] = entries.slice(0, NET_TRACE_CAP);
      for (const e of list) {
        const tag = isRecord(e) && e.kind === "wait" ? "wait-trace" : isRecord(e) && e.kind === "search" ? "search-open" : "net-trace";
        const device = deviceOf(req);
        const line = tag === "search-open" && isRecord(e) ? { device, ...e } : { device, entry: e }; // flat, as the sidebar logs its own
        console.error(`${tag}: ${JSON.stringify(line).slice(0, 500)}`);
      }
    }
    return json({ ok: true });
  },
  // docs/portkey.md § Client errors.
  "POST /client/errors": async ({ req }) => {
    const body = await jsonBody<ClientErrorRequest>(req);
    if (!Array.isArray(body.errors)) return json({ ok: false, reason: "bad-request" } satisfies Refusal, 400);
    const list: unknown[] = body.errors.slice(0, CLIENT_ERROR_QUEUE_CAP);
    const device = deviceOf(req);
    for (const e of list) {
      const line = clientErrorLine(e, device);
      if (line) console.error(line);
    }
    return json({ ok: true });
  },
  // docs/portkey.md § Caught errors. Written only while debug.log exists.
  "POST /client/caught": async ({ req }) => {
    const body = await jsonBody<CaughtErrorRequest>(req);
    if (!Array.isArray(body.errors)) return json({ ok: false, reason: "bad-request" } satisfies Refusal, 400);
    const list: unknown[] = body.errors.slice(0, CAUGHT_BATCH_CAP);
    const device = deviceOf(req)?.slice(0, 8) ?? "?";
    for (const e of list) {
      const line = caughtErrorLine(e, device);
      if (line) await debugLog(line);
    }
    return json({ ok: true });
  },
  // Rare on-device failures from dictation and the composer button (`dtrace` in dictation.js).
  "POST /dictation/trace": async ({ req }) => {
    console.error(
      `dictation-trace: ${(
        await req.text().catch((err: unknown) => {
          traceCatch(err);
          return "";
        })
      ).slice(0, 1000)}`,
    );
    return json({ ok: true });
  },
  "POST /dictation/outcome": async ({ req }) => {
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
    // Awaited so portkey can show what was learned, with an Undo: a claude -p check per candidate,
    // usually none.
    return json({ ok: true, learned: await learnFromOutcome(dictations, b.sent) } satisfies DictationOutcome);
  },
  "POST /dictation/forget": async ({ req }) => {
    const b = await jsonBody<DictationForgetRequest>(req);
    const items: unknown[] = Array.isArray(b.pairs) ? b.pairs : [];
    const pairs = items.filter(
      (p): p is DictationForgetRequest["pairs"][number] => isRecord(p) && typeof p.heard === "string" && typeof p.meant === "string",
    );
    if (!pairs.length) return json({ ok: false, reason: "bad-request" } satisfies Refusal, 400);
    return forgetCorrections(pairs) ? json({ ok: true }) : json({ ok: false, reason: "write-failed" } satisfies Refusal, 500);
  },
};

type SessionHandler = (id: string, ctx: RouteCtx) => Response | Promise<Response>;

/** Once Claude has let go of the prompt, every device's thread ends before it. */
async function andTakeBack(id: string, prompt: string, done: Promise<SendResult>): Promise<SendResult> {
  const r = await done;
  if (r.ok) {
    takeBack(await shownSessionId(id), prompt);
    kickSessionsPush(id);
  }
  return r;
}

/** The dispatcher decodes and checks the id. */
const SESSION_ROUTES: Record<`GET ${SessionRead}` | `POST ${SessionVerb}`, SessionHandler> = {
  "GET transcript": async (id, { url }) => {
    // The client already holds these turns: skip rebuilding and re-shipping them. Everything that
    // can change without the session file changing (hook state, the pane, subagents' own files,
    // scripts) still ships fresh.
    const wantRev = url.searchParams.get("rev");
    const bulk = url.searchParams.get("bulk") ?? "";
    if (wantRev) {
      const txId = await shownSessionId(id);
      const at = await transcriptRevAt(txId);
      if (at && at.rev === wantRev) {
        const [pane, subagents, pendingScripts] = await Promise.all([
          resolveSessionPane(id),
          listSubagents(at.paths),
          pendingScriptsFor(txId, at.paths, at.liveSince),
        ]);
        return json({
          unchanged: true,
          rev: at.rev,
          ...stream.withBulk({ subagents }, bulk.split("_")), // here even when there are none: [] clears
          ...(await liveState(id, txId, pane, pendingScripts)),
        } satisfies TranscriptUnchanged);
      }
    }
    const payload = applyTail(await composeTranscriptPayload(id, tailAsked(url)), tailAsked(url));
    // The worker's, as a push arrives (sw.js): it saves the thread as a page of this build would.
    if (url.searchParams.has("preload")) {
      console.log(`push-preload: ${JSON.stringify({ session: id, turns: payload.turns?.length ?? 0 })}`);
      return json(stream.transcriptGetBody(payload, null), 200, { "x-claude0-build": shellBuild() });
    }
    const marks = url.searchParams.get("marks");
    return json(stream.transcriptGetBody(payload, wantRev && marks ? { rev: wantRev, marks, bulk } : null));
  },
  "GET skills": async (id) => {
    return json(await sessionSkills(id));
  },
  "POST dictate": async (id, { req }) => {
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
  },
  "GET changes": async (id) => {
    const data = await cachedBranchChanges(id);
    if (!data) return json({ ok: false, reason: "no-repo" } satisfies Refusal, 404);
    return json(data);
  },
  // `from`/`to` scope the patch to one tier, so a row's line counts and its patch measure the same
  // range.
  "GET diff": async (id, { url }) => {
    const rel = url.searchParams.get("path");
    if (!rel) return json({ ok: false, reason: "no-path" } satisfies Refusal, 400);
    const root = await repoRootForSession(id);
    if (!root) return json({ ok: false, reason: "no-repo" } satisfies Refusal, 404);
    const abs = safeRepoPath(root, rel);
    if (!abs) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    const relPath = relTo(root, abs);
    const changed = await cachedBranchChanges(id);
    // Only a range this session's own chain published is honoured: the endpoints reach git as a
    // revspec, and a caller's own could pose as an option (`--output=…`). A pair that no longer
    // matches (the chain moved) falls back to the branch-vs-base diff.
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to") || "";
    const tier = from ? changed?.tiers?.find((t) => t.from === from && t.to === to) : undefined;
    // A rename's old path makes git show the rename rather than a whole-file add. The caller's
    // `orig` wins, else the cached list's, scoped to the tier: a rename committed but not pushed is
    // a rename in one range and an ordinary file in the next.
    const origParam = url.searchParams.get("orig");
    const origAbs = origParam ? safeRepoPath(root, origParam) : null;
    let orig = origAbs ? relTo(root, origAbs) : undefined;
    if (!orig) orig = (tier?.files ?? changed?.files ?? []).find((f) => f.path === relPath)?.orig;
    if (tier?.to) return json(await rangeDiff(root, tier.from, tier.to, relPath, orig));
    // A tier ending at the working tree still needs `fileDiff`'s untracked fallback and pathspec
    // normalization.
    if (tier) return json(await fileDiff(root, abs, relPath, orig, { ref: tier.from, label: tier.from }));
    return json(await fileDiff(root, abs, relPath, orig));
  },
  "GET pr": async (id) => {
    return json(await sessionPrs(id));
  },
  "POST handoff": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["handoff"]>(req);
    if (typeof body.offerId !== "string" || (body.decision !== "approve" && body.decision !== "decline")) {
      return json({ ok: false, reason: "bad-decision" } satisfies Refusal, 400);
    }
    const store = getInboxStore();
    if (!store) return json({ ok: false, reason: "inbox-unavailable" } satisfies Refusal, 503);
    const result = await decideHandoff(store, id, body.offerId, body.decision);
    kickSessionsPush(id);
    return json(result satisfies ActionReply, result.ok ? 200 : 409);
  },
  "POST decision": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["decision"]>(req);
    if (body.decision !== "allow" && body.decision !== "deny") {
      return json({ ok: false, reason: "bad-decision" } satisfies Refusal, 400);
    }
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    if (typeof body.toolUseId !== "string") return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    const { decision, toolUseId } = body; // the card's tool
    const txId = await shownSessionId(id);
    const r = await inOrder(id, () => decideSessionApproval(id, txId, decision, { reason, toolUseId }));
    return sendResult(r);
  },
  // `label` pins the option, in case the dialog changed underneath.
  "POST dialog": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["dialog"]>(req);
    // The card's dialog lines: a tap from a card for another dialog is refused (staleDialog).
    const lines: unknown[] | undefined = Array.isArray(body.text) ? body.text : undefined;
    const text = lines && lines.every((s) => typeof s === "string") ? lines.map(String) : undefined;
    if (body.dismiss === true) return sendResult(await inOrder(id, () => answerDialog(id, "dismiss", text)));
    if (typeof body.option !== "number" || !Number.isInteger(body.option) || typeof body.label !== "string")
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    const choice = { option: body.option, label: body.label };
    return sendResult(await inOrder(id, () => answerDialog(id, choice, text)));
  },
  "POST rewind": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["rewind"]>(req);
    const { upCount, at, text, mode } = body;
    if (typeof upCount !== "number" || typeof at !== "string" || typeof text !== "string" || (mode !== "conversation" && mode !== "both")) {
      return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    }
    return sendResult(await inOrder(id, () => andTakeBack(id, at, rewindSession(id, upCount, text, mode))));
  },
  "POST message": (id, { req }) => withReceipt(req, () => takeMessage(id, req)),
  "POST answer": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["answer"]>(req);
    const sels: unknown[] | undefined = Array.isArray(body.selections) ? body.selections : undefined;
    // Pinned to the question the client rendered: a stale card must not answer the one that
    // replaced it.
    if (typeof body.toolUseId !== "string") return json({ ok: false, reason: "bad-args" } satisfies AnswerReply, 400);
    const toolUseId = body.toolUseId;
    if (
      !sels ||
      sels.length === 0 ||
      !sels.every(
        (s): s is SessionVerbBodies["answer"]["selections"][number] =>
          typeof s === "number" || (Array.isArray(s) && s.every((n) => typeof n === "number")),
      )
    )
      return json({ ok: false, reason: "bad-selection" } satisfies Refusal<AnswerRefusalCode>, 400);
    // A parked job's open question is in the job's hook state; its pane resolves back through the
    // parent.
    const txId = await shownSessionId(id);
    const r = await inOrder(id, () => answerSessionQuestion(txId, sels, toolUseId));
    return sendResult(r);
  },
  // "Chat about this": declines the question so the agent waits for the user's next message. Works
  // held (decision file) and un-held (the native picker's own chat row).
  "POST clarify": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["clarify"]>(req);
    if (typeof body.toolUseId !== "string") return json({ ok: false, reason: "bad-args" } satisfies ClarifyReply, 400);
    // As in /answer: a parked job's question is keyed by the job's id.
    const { toolUseId } = body;
    const txId = await shownSessionId(id);
    const r = await inOrder(id, () => clarifySessionQuestion(txId, toolUseId));
    return sendResult(r);
  },
  "POST read": async (id) => {
    await markSessionRead(id);
    return json({ ok: true });
  },
  "POST archive": async (id) => (await closeSession(id, { kind: "archive" })) ?? json({ ok: true } satisfies ActionReply),
  "POST snooze": async (id, { req }) => {
    // Portkey sends {preset}, and its Undo {until, prompt}, as does an agent snoozing its own session
    // (`snooze-self`): epoch ms or an ISO time, and the message the session resumes with.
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
    const refused = await closeSession(id, { kind: "snooze", until: wakeAt, deviceId: deviceOf(req), wakePrompt });
    // wakeAt lets the client toast the resolved moment without re-deriving it.
    return refused ?? json({ ok: true, wakeAt } satisfies ActionReply);
  },
  "POST block": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["block"]>(req);
    const note = typeof body.note === "string" ? body.note.trim() : "";
    return (await closeSession(id, { kind: "block", note })) ?? json({ ok: true } satisfies ActionReply);
  },
  // Spawns no pane: undo doesn't resurrect it, only re-engagement resumes (ADR 13).
  "POST unpark": (id) => {
    const store = getInboxStore();
    if (!store) return inboxUnavailable();
    if (store.unpark(id, Date.now()) === null) {
      return json({ ok: false, reason: "not-parked" } satisfies Refusal, 409);
    }
    kickSessionsPush(id);
    return json({ ok: true } satisfies ActionReply);
  },
  "POST unarchive": (id) => {
    const store = getInboxStore();
    if (!store) return inboxUnavailable();
    if (!store.unarchive(id, Date.now())) return json({ ok: false, reason: "not-archived" } satisfies Refusal, 409);
    historyCache = null;
    kickSessionsPush(id);
    return json({ ok: true } satisfies ActionReply);
  },
  // Answers once the fork's prompt is live, so the phone can open straight into it.
  "POST fork": async (id) => {
    const { sessions } = await discover();
    const s = sessions.find((x) => x.id === id);
    const paths = await sessionPaths(id, s);
    if (!paths) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
    const result = await forkSession(getInboxStore(), id, paths.repoPath, s?.name);
    historyCache = null;
    kickSessionsPush(result.ok ? result.sessionId : undefined);
    return sendResult(result);
  },
  "POST interrupt": async (id) => {
    const result = await inOrder(id, () => interruptSession(id));
    kickSessionsPush(id);
    return json(result, result.ok ? 200 : 409);
  },
  // Called after a confirmed interrupt-revert: Claude parked the prompt back in the pane's input
  // and the composer restored it on the phone, so the pane's copy would flip later interrupts from
  // revert to keep and pollute the draft guard (ADR 9). C-y brings it back at the desk.
  "POST clear-input": async (id, { req }) => {
    const { at } = await jsonBody<SessionVerbBodies["clear-input"]>(req);
    if (typeof at !== "string") return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
    return sendResult(await inOrder(id, () => andTakeBack(id, at, clearPaneInput(id))));
  },
  "POST config": async (id, { req }) => {
    const body = await jsonBody<SessionVerbBodies["config"]>(req);
    const model = typeof body.model === "string" ? body.model : undefined;
    const effort = typeof body.effort === "string" ? body.effort : undefined;
    // exactly one of the two, from its allowlist
    if (model !== undefined && effort === undefined && isModelArg(model))
      return sendResult(await inOrder(id, () => setSessionModelEffort(id, "model", model)));
    if (effort !== undefined && model === undefined && isEffortArg(effort))
      return sendResult(await inOrder(id, () => setSessionModelEffort(id, "effort", effort)));
    return json({ ok: false, reason: "bad-args" } satisfies Refusal, 400);
  },
};

const sessionRoutes = new Map<string, SessionHandler>(Object.entries(SESSION_ROUTES));

/**
 * GET only: no type ties a pattern to its caller, so a POST is a `ROUTES` entry with its id in the
 * body.
 */
const PATTERN_ROUTES: { method: "GET"; path: RegExp; handle: (parts: PathParts, ctx: RouteCtx) => Response | Promise<Response> }[] = [
  // readReport validates the id
  {
    method: "GET",
    path: /^\/reports\/([^/]+)(?:\/([1-9]\d?))?$/,
    handle: async ([id, imageNumber], { url }) => {
      const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
      if (imageNumber) {
        const image = await reportImage(id, Number(imageNumber), url.searchParams.has("small"));
        if (!image) return json({ ok: false }, 404, headers);
        // A saved image never changes; the phone keeps it as long as it can be here (`pruneReports`).
        const kept = "private, max-age=7776000, immutable";
        return new Response(image.body, { headers: { ...headers, "cache-control": kept, "content-type": image.type } });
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
    },
  },
  {
    method: "GET",
    path: IMAGE_PATH,
    handle: async ([id, ref]) => {
      const img = await readTranscriptImage(await shownSessionId(checkedSessionId(id)), ref);
      if (!img) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
      // A ref names one record's block, which Claude Code never rewrites — cache for good.
      return new Response(img.bytes, {
        headers: { "content-type": img.mediaType, "cache-control": "private, max-age=31536000, immutable" },
      });
    },
  },
  // A file sent before, back in the message box of the one being edited. Never a page: only the app's fetch reads it.
  {
    method: "GET",
    path: /^\/uploads\/([^/]+\/[^/]+)$/,
    handle: async ([path]) => {
      const file = await uploadedFile(path);
      if (!file) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
      return new Response(file, {
        headers: {
          "cache-control": "private, no-store",
          "content-disposition": "attachment",
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff",
        },
      });
    },
  },
  // getSubagentTranscript validates the agentId (path traversal).
  {
    method: "GET",
    path: /^\/sessions\/([^/]+)\/subagents\/([^/]+)$/,
    handle: async ([id, agentId]) => {
      const tx = await getSubagentTranscript(await shownSessionId(checkedSessionId(id)), agentId);
      if (!tx) return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
      return json(tx);
    },
  },
];

/** The fixtures branch reads its transcript through it too, so `?tail` can't diverge between demo and production. */
const SESSION_PATH = /^\/sessions\/([^/]+)\/([a-z-]+)$/;

type PathParts = [first: string, second: string];

/** The two groups `pattern` captures, %-decoded once ("" for one that matched nothing); null when it doesn't match. */
function pathParts(path: string, pattern: RegExp): PathParts | null {
  const m = path.match(pattern);
  if (!m) return null;
  try {
    return [decodeURIComponent(m[1] ?? ""), decodeURIComponent(m[2] ?? "")];
  } catch (err) {
    traceCatch(err); // a malformed %-escape
    throw new BadRequest("bad-args");
  }
}

/**
 * Refuses an id without a session id's shape: a metacharacter would glob its way into other
 * sessions' transcripts.
 */
function checkedSessionId(id: string): string {
  if (!isValidSessionId(id)) throw new BadRequest("bad-args");
  return id;
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  // Public: the static shell carries no secret or data.
  const staticFile = STATIC[path];
  if (method === "GET" && staticFile) return await staticResponse(staticFile);

  // Everything below is guarded (request-guard.ts).
  const verdict = await guard(req);
  if (verdict !== "ok") return json({ ok: false, reason: verdict } satisfies GuardRefusal, 403);

  if (method === "GET" && path === "/checkout") return json({ dir: CHECKOUT_DIR, head: CHECKOUT_HEAD, changed: changedSinceStart() });

  // A fixture miss must never reach a real action.
  if (FIXTURES) {
    const [fixtureId, noun] = (method === "GET" && pathParts(path, SESSION_PATH)) || [];
    if (fixtureId !== undefined && noun === "transcript")
      return json(applyTail(fixtureTranscript(fixtureId), tailAsked(url)), 200, { "x-claude0-build": shellBuild() });
    const fixture = fixtureData(method, path, url.searchParams);
    if (fixture !== undefined) return json(fixture);
    const shared =
      (method === "GET" && path === "/stream") ||
      (method === "POST" &&
        ["/stream/open", "/device/use", "/push/goodbye", "/net/trace", "/client/errors", "/client/caught", "/dictation/trace"].includes(
          path,
        ));
    if (!shared) return json({ ok: false, reason: "no-fixture" } satisfies Refusal, 404);
  }
  if (!PRIMARY && !LIVE && path.startsWith("/push/") && path !== "/push/goodbye")
    return json({ ok: false, reason: "push-disabled" } satisfies Refusal, 403);

  if (method !== "GET" && method !== "POST") return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
  const ctx: RouteCtx = { req, url };
  const exact = ROUTES[`${method} ${path}`];
  if (exact) return await exact(ctx);
  const session = pathParts(path, SESSION_PATH);
  const sessionRoute = session && sessionRoutes.get(`${method} ${session[1]}`);
  if (sessionRoute) return await sessionRoute(checkedSessionId(session[0]), ctx);
  for (const r of PATTERN_ROUTES) {
    const parts = r.method === method ? pathParts(path, r.path) : null;
    if (parts) return await r.handle(parts, ctx);
  }
  return json({ ok: false, reason: "not-found" } satisfies Refusal, 404);
}

// Loopback only: request-guard trusts identity headers because Tailscale Serve, in front, strips
// forged copies. A direct tailnet bind has nothing in front.
export function isAllowedHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

// Read once at startup: the checkout this process loaded (docs/portkey.md § Which checkout the
// bridge runs).
const CHECKOUT_DIR = resolve(import.meta.dir, "../..");
const CHECKOUT_HEAD = shortHead(CHECKOUT_DIR);

// By content, not by commit: the checkout can hold uncommitted edits when the bridge starts. Bun
// keeps ES modules in require.cache too, the public/ files this process imports among them, but adds
// each only once it has finished loading: this file isn't there yet.
const hashFile = (path: string) => {
  try {
    return Bun.hash(readFileSync(path));
  } catch (err) {
    traceCatch(err);
    return null; // deleted since
  }
};
const LOADED = new Map([import.meta.path, ...Object.keys(require.cache)].map((path) => [path, hashFile(path)]));
/** The files this process runs an older version of, relative to the checkout. */
function changedSinceStart(): string[] {
  return [...LOADED].filter(([path, hash]) => hashFile(path) !== hash).map(([path]) => relative(CHECKOUT_DIR, path));
}

/**
 * Claude writes that a turn ended after its Stop hooks have run, and no hook says an interrupted one
 * did, so a push on hook events alone leaves the phone on "running".
 */
function watchStatuses(): void {
  const SETTLE_MS = 50; // Claude replaces the file in several events
  let known: Map<string, SessionStatus> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const check = async () => {
    timer = null;
    try {
      const now = await refreshNativeStatuses();
      for (const [id, status] of now) if (known && known.get(id) !== status) kickSessionsPush(id);
      known = now;
    } catch (err) {
      traceCatch(err);
    }
  };
  try {
    watch(NATIVE_STATUS_DIR, () => {
      timer ??= setTimeout(() => void check(), SETTLE_MS);
    });
    void check();
  } catch (err) {
    traceCatch(err); // Claude has never run here
  }
}

function watchLiveState(): void {
  if (!existsSync(EVENTS_DIR)) {
    console.error("EVENTS_DIR not found: live push disabled; restart bridge after claude0 setup");
  }
  watchEvents((id) => kickSessionsPush(id));
  watchStatuses();

  // The monitor rewrites state.json every ~3s, so push only when the set of ⚡ or held panes
  // changes. Watch the dir: state.json is replaced by rename, and a watch on the file itself would
  // lose the inode.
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
        lastUnreadKey = key; // first sight: a baseline, not a change
        return;
      }
      if (key !== lastUnreadKey) {
        lastUnreadKey = key;
        kickSessionsPush();
      }
    } catch (err) {
      traceCatch(err);
      // state.json missing or mid-write: the next change or tick retries
    }
  };
  void checkUnread();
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

  // The daemon commits a snapshot every 3s, and a section flip in it would sit unpushed until the
  // next hook event, maybe a turn away. PRAGMA data_version is a free read that bumps on another
  // connection's commit. The baseline resets while no phone is connected: a reconnecting one gets
  // the on-connect snapshot.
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
      // db mid-replace or briefly locked: the next tick retries
    }
  }, 1000);
}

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

  // Sync paths (abbreviateRepo in fork window naming) read the config cache, which is empty until a
  // first loadConfig().
  void loadConfig().catch((err: unknown) => {
    traceCatch(err);
  });

  if (!OWNS_HOME && !FIXTURES) inboxStore = new InboxStore(undefined, { existingOnly: true });
  if (!FIXTURES) watchLiveState();
  setInterval(() => {
    if (PRIMARY || LIVE) logSentPushes();
    if (stream.clientCount() > 0 && OWNS_HOME) touchMarker(PATHS.bridgeConsumer);
    for (const deviceId of stream.connectedDeviceIds()) markDevice(deviceId);
    // A named event, not a `:` comment, which JS can't see: the client measures stream silence by
    // it and rebuilds a zombie socket that still claims OPEN. Every 15s, since iOS drops an idle
    // background socket after ~30s.
    stream.pushRaw(`event: ping\ndata: ${JSON.stringify({ trace: debugEnabled(), build: shellBuild() } satisfies StreamPing)}\n\n`);
    // The goodbye beacon is the normal teardown; this catches a missed one.
    for (const deviceId of stream.staleSubscriptions(60_000)) {
      stream.subscribe(deviceId, null);
      void watchSubscription(deviceId, null);
    }
  }, 15_000);

  const server = Bun.serve({
    hostname: host,
    port,
    maxRequestBodySize: 32 * 1024 * 1024, // uploads: images are downscaled first, files go up whole (the client refuses >30MB, MAX_FILE_BYTES)
    idleTimeout: 255, // long-lived SSE: the 15s heartbeat keeps it active
    async fetch(req) {
      try {
        return await compressJson(req, await route(req));
      } catch (e) {
        traceCatch(e);
        if (e instanceof BadRequest) return json({ ok: false, reason: e.reason } satisfies Refusal, 400);
        const url = new URL(req.url);
        console.error(`unhandled error on ${req.method} ${url.pathname}:`, e);
        return json({ ok: false, reason: "internal-error" } satisfies Refusal, 500);
      }
    },
  });
  bindHost = bindHostHeader(host, server.port!); // the bound port — CLAUDE0_BRIDGE_PORT may be 0
  console.error(`claude0 bridge listening on http://${host}:${server.port}${FIXTURES ? " (fixtures mode — canned data)" : ""}`);

  // The first list reads every live session's files: a page asking for it finds it done, or under way.
  if (!FIXTURES) {
    void startSessionsRefresh().catch((err: unknown) => {
      traceCatch(err);
    });
  }
  if (PRIMARY) {
    void pruneReports();
    setInterval(() => void pruneReports(), 86_400_000).unref();
  }
  return server;
}
