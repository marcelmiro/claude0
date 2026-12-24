/**
 * Background tasks a session launched and may still be waiting on — recovered
 * purely from the session's transcript JSONL by pairing task launches against
 * `<task-notification>` records. This is what lets the phone show "waiting on
 * script" for a session that reads `ready` (the turn genuinely ends while a
 * `run_in_background` command runs; skills like pr-triage wait this way for
 * tens of minutes).
 *
 * Detection rules (each validated against the full transcript history on disk):
 * - A candidate is a `tool_use` that runs in the background: Bash with
 *   `run_in_background: true`, any `Workflow` call, or an `Agent` call without
 *   `run_in_background: false` (background is its default and the key is often absent).
 * - The paired `tool_result` must CONFIRM a task was created — "Command running
 *   in background with ID: <id>" for Bash, "Async agent launched successfully…
 *   agentId: <id>" for Agent. Without it no notification will ever come: an
 *   Agent result without the confirmation ran synchronously (the result is its
 *   final report), and a Bash launch without it was denied or failed to start.
 *   A Workflow is confirmed by "Workflow launched in background. Task ID: <id>",
 *   whose "Transcript dir:" line names the run dir holding its agents' transcripts
 *   (`workflowProgress`). Nothing holds a workflow's output file open, so it has
 *   no runner probe: it is pending until its notification or a `TaskStop`.
 *   Gating on the result of a known background tool_use also means a foreground
 *   command that merely PRINTS launch-shaped text can't false-positive.
 * - A foreground command that outlives its timeout is moved to the background by
 *   the harness: a Bash tool_result that OPENS with "Command did not complete
 *   within its Ns timeout and was moved to the background (ID: <id>)", or a user
 *   `!` command's `<bash-stdout>` with that notice at the start of a line — the
 *   stdout keeps whatever the command printed before the timeout. Anchored,
 *   because output quoting the notice (grepping transcripts) contains it mid-line.
 * - The completion arrives as a `<task-notification>` payload in one of three
 *   carriers: a `user` message (session was idle), or a `queue-operation` /
 *   queued_command `attachment` record (session was mid-turn). Paired by
 *   task-id or tool-use-id; unmatched notifications (nested-agent completions
 *   routed to the parent, launches on the far side of a /clear split) are ignored.
 *   One notice can carry several `<task-id>`s: after a restart the harness reports
 *   every task the previous process left unfinished in one notice, and each ends.
 * - A `Monitor` call is a script, confirmed by "Monitor started (task <id>". It
 *   streams one notification per event, so only a notification carrying a
 *   `<status>` (its stream ended, or it was stopped) or an `[Monitor expired`
 *   event ends it; the newest line of each earlier event is kept as its `lastEvent`. It
 *   has no output file to probe while it runs, so its liveness
 *   is its own `timeoutMs` deadline (≤30m) instead of the runner probe.
 * - A successful `TaskStop` result (`{"message":"Successfully stopped task: <id>`)
 *   kills that task: a stopped Monitor gets no notification at all. Only a result
 *   paired with a `TaskStop` tool_use counts, so printed output of that shape can't.
 * - A script launched by one of the session's agents (a fork, a teammate, a subagent)
 *   is recorded in that agent's own transcript, never in the session's: see
 *   `scanAgentScripts`.
 */

import { resolveVerdicts, runnersAlive, type RunnerProbe } from "./runner-verdicts";
import { jsonlLines } from "./jsonl-reader";
import type { BackgroundLead, BackgroundTask, BackgroundTaskKind, RecordContent, WorkflowProgress, Written } from "../types";
import { subagentStatus } from "./agent-status";
import { toolUseResultObject } from "./transcript";
import { parseRecord, parseSubagentMeta } from "./claude-formats";
import { has, hasOneOf, isRecord, num, str } from "./parse";
import { traceCatch } from "./debug";

const LABEL_CAP = 160;
const BASH_LAUNCH_RE = /Command running in background with ID: (\S+?)\./;
const OUTPUT_PATH_RE = /Output is being written to: (\S+)/;
const TIMEOUT_NOTICE = String.raw`Command did not complete within its \d+s timeout and was moved to the background \(ID: (\w+)\)`;
const TIMEOUT_LAUNCH_RE = new RegExp(`^${TIMEOUT_NOTICE}`);
const BANG_TIMEOUT_LAUNCH_RE = new RegExp(`(?:^<bash-stdout>|\n)${TIMEOUT_NOTICE}`);
const BASH_INPUT_RE = /<bash-input>([\s\S]*?)<\/bash-input>/;
const AGENT_LAUNCH_RE = /Async agent launched successfully[\s\S]*?agentId: (\w+)/;
const NOTIF_TASK_ID_RE = /<task-id>(\S+?)<\/task-id>/g;
const NOTIF_TOOL_USE_RE = /<tool-use-id>(\S+?)<\/tool-use-id>/;
const NOTIF_STATUS_RE = /<status>(\w+)<\/status>/;
const MONITOR_LAUNCH_RE = /^Monitor started \(task (\w+)/;
const MONITOR_EXPIRED = "[Monitor expired";
const MONITOR_EVENT_RE = /<event>([\s\S]*?)<\/event>/;
const EVENT_CAP = 120;
/** Claude Code's cap on a Monitor's `timeoutMs`, used when the launch record omits it. */
const MONITOR_MAX_MS = 30 * 60 * 1000;
const TASK_STOP_RE = /^\{"message":"Successfully stopped task: (\w+)/;
const WORKFLOW_LAUNCH_RE = /^Workflow launched in background\. Task ID: (\w+)/;
const WORKFLOW_DIR_RE = /^Transcript dir: (\S+)$/m;
const WORKFLOW_SUMMARY_RE = /^Summary: (.+)$/m;
const USAGE_FIELD = (name: string) => new RegExp(`<${name}>(\\d+)</${name}>`);
const USAGE_DONE_RE = USAGE_FIELD("agents_done");
const USAGE_ERRORS_RE = USAGE_FIELD("agents_error");
const USAGE_DURATION_RE = USAGE_FIELD("duration_ms");

function blockText(content: RecordContent | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" ? String(b.text ?? "") : "")).join("\n");
}

/** Parse one transcript's background tasks, launch-order preserved. Never throws. */
export function parseBackgroundTasks(jsonl: string | string[]): BackgroundTask[] {
  const parser = taskLineParser();
  for (const line of typeof jsonl === "string" ? jsonl.split("\n") : jsonl) parser.feed(line);
  return parser.tasks();
}

/**
 * Same parse fed straight from disk via the streaming line reader, so a multi-MB
 * live transcript never materializes as one contiguous string (macOS malloc keeps
 * large freed blocks, so repeated full-file reads ratchet a long-lived process's
 * RSS permanently). Throws on a missing/unreadable file, so callers' catch paths
 * return their empty defaults WITHOUT caching a partial parse as if it were complete.
 */
export async function parseBackgroundTasksFile(path: string): Promise<BackgroundTask[]> {
  const parser = taskLineParser();
  for await (const line of jsonlLines(path)) parser.feed(line);
  return parser.tasks();
}

/** The line-by-line parsing core shared by the string and streaming entry points. */
function taskLineParser(retained = false): { feed: (line: string) => void; tasks: () => BackgroundTask[] } {
  const byToolUse = new Map<string, BackgroundTask>();
  const byTaskId = new Map<string, BackgroundTask>();
  // Background tool_uses awaiting their tool_result, so the launch can be confirmed
  // and labelled. Also drives the line prefilter (a result line carries its use's id).
  const candidates = new Map<string, { name: string; label: string; command: string }>();
  // Foreground Bash calls, in case one times out into the background.
  const foregroundBash = new Map<string, { label: string; command: string }>();
  // TaskStop calls, so only their own results can kill a task.
  const stops = new Set<string>();
  // A `!` command's input and output are separate records; the output carries no command.
  let lastBashInput = "";

  const launch = (
    toolUseId: string,
    kind: BackgroundTaskKind,
    label: string,
    command: string,
    taskId: string | undefined,
    text: string,
    ts: string | undefined,
  ): BackgroundTask => {
    const task: BackgroundTask = { toolUseId, kind, label, status: "pending" };
    if (kind === "script" && isServiceScript(label, command)) task.service = true;
    if (taskId) {
      task.taskId = taskId;
      byTaskId.set(taskId, task);
    }
    // Strip the sentence's trailing period — the path itself ends in ".output".
    const outputPath = text.match(OUTPUT_PATH_RE)?.[1]?.replace(/\.$/, "");
    if (outputPath) task.outputPath = outputPath;
    if (ts) task.launchedAt = ts;
    byToolUse.set(toolUseId, task);
    return task;
  };

  const feed = (line: string): void => {
    // Cheap prefilter — a launch's tool_result may not contain any fixed marker
    // text, so lines carrying a known candidate tool_use id also pass. A retained
    // parser also needs ordinary results to release completed foreground commands.
    if (
      !(retained && foregroundBash.size && line.includes('"tool_result"')) &&
      !line.includes("run_in_background") &&
      !line.includes("task-notification") &&
      !line.includes('"name":"Workflow"') &&
      !line.includes('"name":"Agent"') &&
      !line.includes('"name":"Monitor"') &&
      !line.includes('"name":"TaskStop"') &&
      !line.includes("Successfully stopped task") &&
      !line.includes('"name":"Bash"') &&
      !line.includes("<bash-input>") &&
      !line.includes("moved to the background")
    ) {
      let carries = false;
      for (const id of candidates.keys()) {
        if (line.includes(id)) {
          carries = true;
          break;
        }
      }
      if (!carries) return;
    }
    const rec = parseRecord(line);
    if (!rec) return; // torn/partial line
    // Claude Code's copy of an API request: it replays already-logged messages, untimestamped.
    if (rec.type === "api-request-blob") return;
    const content = rec.message?.content;
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
    const toolUseResult = toolUseResultObject(rec);

    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "tool_use") {
          const name = String(block.name ?? "");
          const input = block.input ?? {};
          const isCandidate =
            input["run_in_background"] === true ||
            name === "Workflow" ||
            name === "Monitor" ||
            (name === "Agent" && input["run_in_background"] !== false);
          if (!isCandidate) {
            if (name === "TaskStop") stops.add(String(block.id));
            if (name === "Bash") {
              foregroundBash.set(String(block.id), {
                label: (str(input["description"]) ?? str(input["command"]) ?? name).slice(0, LABEL_CAP),
                command: str(input["command"]) ?? "",
              });
            }
            continue;
          }
          // Description first: it's the model's own human label ("Background wait for
          // Codex review"), far more readable on a phone than the shell loop it runs.
          candidates.set(String(block.id), {
            name,
            label: (str(input["description"]) ?? str(input["command"]) ?? name).slice(0, LABEL_CAP),
            command: str(input["command"]) ?? "",
          });
        } else if (block.type === "tool_result") {
          const toolUseId = String(block.tool_use_id ?? "");
          const text = blockText(block.content);
          const use = candidates.get(toolUseId);
          if (!use) {
            const fg = foregroundBash.get(toolUseId);
            if (retained) foregroundBash.delete(toolUseId);
            const timedOut = text.match(TIMEOUT_LAUNCH_RE);
            if (fg && timedOut) launch(toolUseId, "script", fg.label, fg.command, timedOut[1], text, ts);
            const stopped = stops.has(toolUseId) ? byTaskId.get(text.match(TASK_STOP_RE)?.[1] ?? "") : undefined;
            if (stopped) {
              stopped.status = "killed";
              if (stopped.kind === "workflow" && ts) stopped.endedAt ??= ts;
            }
            continue;
          }
          candidates.delete(toolUseId);
          if (use.name === "Monitor") {
            const started = text.match(MONITOR_LAUNCH_RE);
            if (!started) continue; // denied / failed to start
            const timeoutMs = toolUseResult?.timeoutMs;
            const task = launch(toolUseId, "script", use.label, use.command, started[1], text, ts);
            task.deadline = (ts ? Date.parse(ts) : 0) + (typeof timeoutMs === "number" ? timeoutMs : MONITOR_MAX_MS);
            continue;
          }
          if (use.name === "Workflow") {
            const started = text.match(WORKFLOW_LAUNCH_RE);
            if (!started) continue; // denied / failed to start
            const name = toolUseResult?.workflowName;
            const label = typeof name === "string" && name ? name : (text.match(WORKFLOW_SUMMARY_RE)?.[1] ?? use.label);
            const task = launch(toolUseId, "workflow", label.slice(0, LABEL_CAP), "", started[1], text, ts);
            const runDir = text.match(WORKFLOW_DIR_RE)?.[1];
            if (runDir) task.runDir = runDir;
            continue;
          }
          const bash = text.match(BASH_LAUNCH_RE);
          const agent = text.match(AGENT_LAUNCH_RE);
          if (use.name === "Bash" && !bash) continue; // denied / failed to start
          if (use.name === "Agent" && !agent) continue; // ran synchronously
          launch(toolUseId, use.name === "Bash" ? "script" : "agent", use.label, use.command, bash?.[1] ?? agent?.[1], text, ts);
        }
      }
    }

    if (typeof content === "string") {
      const input = content.match(BASH_INPUT_RE)?.[1];
      if (input !== undefined) lastBashInput = input.trim();
      const taskId = content.match(BANG_TIMEOUT_LAUNCH_RE)?.[1];
      if (taskId) launch(taskId, "script", lastBashInput.slice(0, LABEL_CAP), lastBashInput, taskId, content, ts);
    }

    const attachment = rec.attachment;
    const notifText =
      blockText(content) +
      (typeof rec.content === "string" ? rec.content : "") +
      (typeof attachment?.prompt === "string" ? attachment.prompt : "");
    if (notifText.includes("<task-notification>")) {
      // One notice can name several tasks: after a restart the harness reports every task
      // the previous process left unfinished in a single notice, one <task-id> each.
      const byId = [...notifText.matchAll(NOTIF_TASK_ID_RE)].flatMap((m) => byTaskId.get(m[1]!) ?? []);
      const toolUseId = notifText.match(NOTIF_TOOL_USE_RE)?.[1];
      const fallback = toolUseId ? byToolUse.get(toolUseId) : undefined;
      const status = notifText.match(NOTIF_STATUS_RE)?.[1];
      for (const task of byId.length > 0 ? byId : fallback ? [fallback] : []) {
        // A Monitor's per-event notifications carry no <status>; only its end does.
        const ends = task.deadline === undefined || status !== undefined || notifText.includes(MONITOR_EXPIRED);
        if (!ends) {
          // Lines arriving close together are batched into one event, oldest first.
          const event = notifText
            .match(MONITOR_EVENT_RE)?.[1]
            ?.split("\n")
            .findLast((l) => l.trim());
          if (event) task.lastEvent = event.trim().slice(0, EVENT_CAP);
          continue;
        }
        task.status = status === "killed" ? "killed" : "completed";
        // The same notice can land twice (queued, then delivered): the first one dates it.
        if (task.kind === "workflow" && !task.endedAt) {
          if (ts) task.endedAt = ts;
          const done = notifText.match(USAGE_DONE_RE)?.[1];
          const duration = notifText.match(USAGE_DURATION_RE)?.[1];
          if (done && duration) {
            task.outcome = { done: +done, failed: +(notifText.match(USAGE_ERRORS_RE)?.[1] ?? 0), durationMs: +duration };
          }
        }
      }
    }
  };

  return { feed, tasks: () => [...byToolUse.values()] };
}

/**
 * The scripts and workflows a session is waiting on per the TRANSCRIPT — launched, no
 * notification yet. Agents are excluded: running subagents are already surfaced from
 * the `subagents/` directory. A workflow's own agents live a level deeper, under its run
 * dir, so the workflow itself is what shows. Callers that render should use
 * `liveScripts` — the transcript can lie (an orphaned task's notification never
 * arrives); the runner-liveness probe is what makes it honest.
 */
export function pendingScripts(tasks: BackgroundTask[]): BackgroundTask[] {
  return tasks.filter((t) => (t.kind === "script" || t.kind === "workflow") && t.status === "pending");
}

/** Up to `limit` ended workflows, newest first — the sheet keeps them like finished agents. */
export function endedWorkflows(tasks: BackgroundTask[], limit = 10): BackgroundTask[] {
  return tasks
    .filter((t) => t.kind === "workflow" && t.status !== "pending")
    .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))
    .slice(0, limit);
}

// A script Claude launched to keep running (a dev server, a tunnel) rather than to wait
// on. The label (the model-written description) names it, or the command binds a port,
// opens a tunnel or runs a dev server. A label that opens with a wait verb is a wait
// even when it names a service ("Wait for the preview deploy").
const SERVICE_NOUN =
  /\b(dev server|server(?!-)|serve|tunnels?|port[- ]forward|ssm|vite|next dev|localhost|proxy|embedded postgres)\b|\bon port \d+/i;
// "Play the call through the real server": the server is the route, the run is a wait.
const THROUGH_SERVER = /\bthrough (?:the|a|its)\b[^.]*\bserver\b/i;
const SERVICE_COMMAND =
  /(?<![A-Z0-9_])PORT=\d+|--port[ =]\d+|\bssm start-session\b|-L \d+:|\bvite(?![\w.-]|\s+build)|\b(next dev|serve)\b|\bngrok (http|tcp|tls|start)\b|(?<!-)\brun(?:\s+--?\w[\w-]*(?:=\S+|\s+(?!-|dev\b)\S+)?)*\s+dev(?![\w-])|\bconvex[: ]dev\b|(?:^|\s)bridge\s*(?:$|[;&|>])/;
// A command the script itself backgrounds (`server &`, `(server &)`) runs beside a script that
// goes on to finish, so it says nothing about the task. `2>&1` and `&>` are redirections, not `&`.
const SELF_BACKGROUNDED = /(?:[^\n;&|()]|[<>]&|&>)+(?<![<>])&(?![&>])/g;
const WAIT_VERB = /^\s*(background[- ])?(wait|poll|watch|monitor)\b/i;
// Every "Boot …" label on disk launched a server, most with no port in the command.
const SERVICE_VERB = /^\s*boot\b/i;

/**
 * Whether a background script is a long-lived service rather than a wait: a wait holds its
 * session in Running and its turn-end alert (`hasOwnWait`), a service hands the turn back.
 */
export function isServiceScript(label: string, command: string): boolean {
  if (WAIT_VERB.test(label)) return false;
  return (
    SERVICE_VERB.test(label) ||
    (SERVICE_NOUN.test(label) && !THROUGH_SERVER.test(label)) ||
    SERVICE_COMMAND.test(command.replace(SELF_BACKGROUNDED, ""))
  );
}

/** The verdict-store key for a task: the harness task id, or the tool use it came from. */
export function taskKey(task: BackgroundTask): string {
  return task.taskId ?? task.toolUseId;
}

/**
 * `pendingScripts` filtered to tasks whose runner is actually alive — what the phone
 * renders (the rule is `taskLive`, which the ⏳ prefix and the inbox share). Note
 * the flip side of trusting the probe: an intentionally-infinite background
 * daemon shows for as long as it truly runs — a true statement.
 *
 * Verdicts come from the shared persisted store, so a task already known to be dead
 * costs no probe here no matter which process asks (see `runner-verdicts.ts`).
 */
export async function liveScripts(tasks: BackgroundTask[], probe: RunnerProbe = runnersAlive): Promise<BackgroundTask[]> {
  const pending = pendingScripts(tasks);
  const now = Date.now();
  const verdicts = await resolveVerdicts(
    pending.flatMap((t) => (t.outputPath ? [{ key: taskKey(t), outputPath: t.outputPath }] : [])),
    now,
    probe,
  );
  return pending.filter((t) => taskLive(t, verdicts.get(taskKey(t)), now));
}

/**
 * The one liveness rule for a pending task, shared by `liveScripts` and `liveTasks`
 * (`core/script-wait.ts`) so the phone and the ⏳/inbox placement can't disagree: a
 * Monitor is live until its deadline; any other task by its runner verdict, and one
 * without an outputPath can't be probed and counts as live.
 */
export function taskLive(task: { deadline?: number; outputPath?: string }, verdict: boolean | undefined, now: number): boolean {
  if (task.deadline !== undefined) return now < task.deadline;
  return !task.outputPath || verdict === true;
}

/** A pending script one of the session's agents launched; `src` is the agent transcript, relative to the projects dir. */
export type AgentScript = BackgroundTask & { src: string };

const KINDS: Record<BackgroundTaskKind, true> = { script: true, agent: true, workflow: true };
const STATUSES: Record<BackgroundTask["status"], true> = { pending: true, completed: true, killed: true };

/** An `AgentScript` as `script-wait.json` holds it, each optional field kept when it has its type; null without the required ones. */
export function parseAgentScript(v: unknown): AgentScript | null {
  if (
    !isRecord(v) ||
    !has(v, "toolUseId", "string") ||
    !hasOneOf(v, "kind", KINDS) ||
    !has(v, "label", "string") ||
    !hasOneOf(v, "status", STATUSES) ||
    !has(v, "src", "string")
  )
    return null;
  const { progress, outcome } = v;
  const script: Written<AgentScript> = {
    taskId: str(v.taskId),
    toolUseId: v.toolUseId,
    kind: v.kind,
    label: v.label,
    status: v.status,
    launchedAt: str(v.launchedAt),
    outputPath: str(v.outputPath),
    service: v.service === true ? true : undefined,
    deadline: num(v.deadline),
    lastEvent: str(v.lastEvent),
    runDir: str(v.runDir),
    progress:
      isRecord(progress) && has(progress, "done", "number") && has(progress, "lastAt", "number")
        ? { phase: str(progress.phase), done: progress.done, lastAt: progress.lastAt, total: num(progress.total) }
        : undefined,
    endedAt: str(v.endedAt),
    outcome:
      isRecord(outcome) && has(outcome, "done", "number") && has(outcome, "failed", "number") && has(outcome, "durationMs", "number")
        ? { done: outcome.done, failed: outcome.failed, durationMs: outcome.durationMs }
        : undefined,
    src: v.src,
  };
  return script;
}

/** A session's agent-launched pending scripts, current up to the `newest` agent-transcript mtime. */
export interface AgentScripts {
  newest: number;
  pending: AgentScript[];
}

/**
 * The pending scripts a session's agents launched, read from the agents' own transcripts
 * (`<proj>/<sessionId>/subagents/agent-*.jsonl`: forks, teammates and subagents all write
 * there). The session's own transcript never records these launches, so without this a
 * session whose fork stopped to wait on its own script reads as having no background
 * work at all.
 *
 * Every project dir is searched, not just the transcript's: an agent's file lands under
 * the project dir of the session's cwd at launch, and a session that moved into a
 * worktree keeps its transcript in the base repo's dir.
 *
 * "Pending" here is weaker than in the session's transcript: once the agent has stopped,
 * the harness delivers the script's completion notice to the PARENT, so the agent's file
 * says pending forever. Only the runner probe (`taskLive`) makes these honest — every
 * script carries an output path or a Monitor deadline, so each one resolves. A Monitor
 * whose end notice went to the parent shows until its deadline (≤30m).
 *
 * Incremental against `prev`: only files modified after `prev.newest` are re-parsed, the
 * rest keep their tasks, so a steady-state call costs one stat per agent file (<2ms for
 * 91 files). Returns `prev` itself when nothing changed, and undefined when the session
 * has no agent transcripts.
 */
export async function scanAgentScripts(transcriptPath: string, prev?: AgentScripts): Promise<AgentScripts | undefined> {
  const [, dir, sessionId] = transcriptPath.match(/^(.*)\/[^/]+\/([A-Za-z0-9-]+)\.jsonl$/) ?? [];
  if (!dir || !sessionId) return prev;
  const files: { name: string; mtimeMs: number }[] = [];
  try {
    const names = await Array.fromAsync(new Bun.Glob(`*/${sessionId}/subagents/agent-*.jsonl`).scan({ cwd: dir }));
    await Promise.all(
      names.map(async (name) => {
        try {
          files.push({ name, mtimeMs: (await Bun.file(`${dir}/${name}`).stat()).mtimeMs });
        } catch (err) {
          traceCatch(err);
          // vanished between the scan and the stat
        }
      }),
    );
  } catch (err) {
    traceCatch(err);
    // unreadable projects dir — no agent transcripts
  }
  const present = new Set(files.map((f) => f.name));
  const changed = files.filter((f) => f.mtimeMs > (prev?.newest ?? -1));
  if (prev ? changed.length === 0 && prev.pending.every((t) => present.has(t.src)) : files.length === 0) return prev;
  const reparsed = new Set(changed.map((f) => f.name));
  const pending = (prev?.pending ?? []).filter((t) => present.has(t.src) && !reparsed.has(t.src));
  for (const { name } of changed) {
    try {
      // Scripts only: a workflow has no runner probe, so one whose notice went to the
      // parent would never resolve.
      for (const t of pendingScripts(await parseBackgroundTasksFile(`${dir}/${name}`))) {
        if (t.kind === "script") pending.push({ ...t, src: name });
      }
    } catch (err) {
      traceCatch(err);
      // unreadable agent transcript — no tasks from it
    }
  }
  return { newest: Math.max(prev?.newest ?? -1, ...files.map((f) => f.mtimeMs)), pending };
}

// `scanAgentScripts` state for a long-lived caller (the bridge), per session transcript.
const agentCache = new Map<string, AgentScripts>();

/** A transcript's agent-launched pending scripts, incrementally cached in this process. */
export async function agentScriptsAt(transcriptPath: string): Promise<AgentScript[]> {
  const scan = await scanAgentScripts(transcriptPath, agentCache.get(transcriptPath));
  if (scan) agentCache.set(transcriptPath, scan);
  return scan?.pending ?? [];
}

interface TaskScan {
  ino: number;
  size: number;
  mtimeMs: number;
  tail: Uint8Array;
  parser: ReturnType<typeof taskLineParser>;
  tasks: BackgroundTask[];
}

// Home reads every live session together. Expire closed sessions without evicting
// still-active parsers on every refresh when the user has many panes open.
const pathCache = new Map<string, { seen: number; scan: Promise<TaskScan> }>();

/**
 * Cached live pending scripts for a transcript file and the agents it launched
 * (runner-probed). [] on unreadable.
 */
export async function pendingScriptsAt(path: string): Promise<BackgroundTask[]> {
  try {
    return liveScripts([...(await cachedTasks(path)), ...(await agentScriptsAt(path))]);
  } catch (err) {
    traceCatch(err);
    return [];
  }
}

async function cachedTasks(path: string): Promise<BackgroundTask[]> {
  const seen = Date.now();
  const prev = pathCache.get(path);
  if (!prev) {
    for (const [key, entry] of pathCache) if (seen - entry.seen > 60_000) pathCache.delete(key);
  }
  // Serialize feeds for one path. A failed read can leave a half-advanced parser.
  const scan = scanTasks(path, prev?.scan);
  pathCache.set(path, { seen, scan });
  try {
    return (await scan).tasks;
  } catch (error) {
    if (pathCache.get(path)?.scan === scan) pathCache.delete(path);
    throw error;
  }
}

/** Resume only at a complete record in the same file. A trailing fragment still
 * goes through the normal JSONL reader, but the next change replays it from scratch. */
async function scanTasks(path: string, previous?: Promise<TaskScan>): Promise<TaskScan> {
  const prev = await previous;
  const file = Bun.file(path);
  const { ino, size, mtimeMs } = await file.stat();
  if (prev && prev.ino === ino && prev.size === size && prev.mtimeMs === mtimeMs) return prev;

  // Claude appends even for rewinds. This boundary check catches a truncate
  // and regrow between polls unless it preserves the old final 256 bytes.
  const tail = (end: number) => file.slice(Math.max(0, end - 256), end).bytes();
  const append =
    prev && prev.ino === ino && size > prev.size && prev.tail.at(-1) === 10 && Bun.deepEquals(prev.tail, await tail(prev.size));
  const parser = append ? prev.parser : taskLineParser(true);
  for await (const line of jsonlLines(path, append ? prev.size : 0, size)) parser.feed(line);
  // Notifications mutate tasks in place. Earlier payloads must keep their snapshot.
  const tasks = parser.tasks().map((task) => ({ ...task }));
  return { ino, size, mtimeMs, tail: await tail(size), parser, tasks };
}

/**
 * A workflow's progress from its run dir, where every agent it starts gets an
 * `agent-<id>.meta.json` (with its `workflowPhase`) and a transcript. An agent is done by
 * the same rule as any subagent (`subagentStatus`: a workflow agent ends with its
 * `StructuredOutput` result), so a done transcript's mtime is when it finished. The
 * harness's `journal.jsonl` is not read: on a real run it stopped 20 minutes before the
 * run did, which froze the count and read a healthy run as stalled. No planned total is
 * recorded while a run lives (a script can spawn agents as it goes). `lastAt` is 0 until
 * an agent finishes. Null when the dir or its newest agent's meta is unreadable.
 */
export async function workflowProgress(runDir: string): Promise<WorkflowProgress | null> {
  try {
    const ids = (await Array.fromAsync(new Bun.Glob("agent-*.meta.json").scan({ cwd: runDir }))).map((n) =>
      n.slice(0, -".meta.json".length),
    );
    let done = 0;
    let lastAt = 0;
    let newest = { at: -1, id: "" };
    await Promise.all(
      ids.map(async (id) => {
        const transcript = `${runDir}/${id}.jsonl`;
        if ((await subagentStatus(transcript)) === "done") {
          done++;
          lastAt = Math.max(lastAt, Bun.file(transcript).lastModified);
        }
        const startedAt = Bun.file(`${runDir}/${id}.meta.json`).lastModified;
        if (startedAt > newest.at) newest = { at: startedAt, id };
      }),
    );
    let phase: string | undefined;
    if (newest.id) {
      const meta = parseSubagentMeta(await Bun.file(`${runDir}/${newest.id}.meta.json`).text());
      if (!meta) return null;
      phase = meta.workflowPhase;
    }
    return { phase: typeof phase === "string" ? phase : undefined, done, lastAt };
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** `tasks` with each workflow's current `progress` attached — copies, so cached tasks stay untouched. */
export async function withWorkflowProgress(tasks: BackgroundTask[]): Promise<BackgroundTask[]> {
  return Promise.all(
    tasks.map(async (t) => {
      if (t.kind !== "workflow" || !t.runDir) return t;
      const progress = await workflowProgress(t.runDir);
      if (!progress) return t;
      // Quiet is measured from the launch until the first agent finishes.
      if (!progress.lastAt && t.launchedAt) progress.lastAt = Date.parse(t.launchedAt);
      return { ...t, progress };
    }),
  );
}

// Claude Code's footer row for a running workflow: "◯ <name>  <bar>  91/165 · 12m03s · …".
// The total (every agent() call so far, queued included) lives only in its memory while
// the run lives: no file, hook or statusline input carries it. Only the widest layout
// shows N/M, and the row hides under menus and dialogs.
const FOOTER_TOTAL_RE = /^\s*\S (.+?) {2,}.*?\b\d+\/(\d+) · /;

/**
 * A running workflow's agent total read off a pane capture, best effort: undefined unless
 * every footer row naming `label` (a truncated name matches by prefix) shows the same total,
 * at least `done`. Same-named runs (a fan-out of one script) can't be told apart, so they
 * share a total only when they agree. A failed read just leaves the total out.
 */
export function screenTotal(capture: string, label: string, done: number): number | undefined {
  const totals: number[] = [];
  for (const line of Bun.stripANSI(capture).split("\n")) {
    const m = line.match(FOOTER_TOTAL_RE);
    if (!m) continue;
    const name = m[1]!.trim();
    if (name === label || (name.endsWith("…") && label.startsWith(name.slice(0, -1)))) totals.push(+m[2]!);
  }
  return totals.length > 0 && totals.every((t) => t === totals[0]) && totals[0]! >= done ? totals[0] : undefined;
}

/** `tasks` with each running workflow's screen-read total attached, where the read succeeds. */
export function withScreenTotals(tasks: BackgroundTask[], capture: string): BackgroundTask[] {
  if (!capture) return tasks;
  return tasks.map((t) => {
    if (t.kind !== "workflow" || !t.progress) return t;
    const total = screenTotal(capture, t.label, t.progress.done);
    return total === undefined ? t : { ...t, progress: { ...t.progress, total } };
  });
}

/** No agent finishing for this long reads as stalled. The phone's `WORKFLOW_QUIET_MS` (`bridge/public/agents.js`) mirrors it. */
export const WORKFLOW_STALL_MS = 15 * 60_000;

/**
 * The lead of a session's live background tasks: a workflow (a stalled one, else the
 * newest, with its progress), else a script Claude waits on, else its running agents (in start order, so
 * labelled by the newest), else a service it left running. A service is its own kind because it hands
 * the turn back: the row must not read as waiting.
 */
export async function backgroundLead(tasks: BackgroundTask[]): Promise<BackgroundLead | undefined> {
  const workflows = await withWorkflowProgress(tasks.filter((t) => t.kind === "workflow"));
  const now = Date.now();
  const workflow = workflows.find((w) => w.progress && now - w.progress.lastAt > WORKFLOW_STALL_MS) ?? workflows.at(-1);
  if (workflow) {
    return {
      kind: "workflow",
      label: workflow.label,
      launchedAt: workflow.launchedAt || undefined,
      progress: workflow.progress || undefined,
    };
  }
  const wait = tasks.find((t) => t.kind === "script" && !t.service);
  if (wait) return { kind: "wait", label: wait.label };
  const agents = tasks.filter((t) => t.kind === "agent");
  if (agents.length > 0) return { kind: "agents", label: agents.at(-1)!.label, count: agents.length };
  const service = tasks.find((t) => t.service);
  return service && { kind: "service", label: service.label };
}
