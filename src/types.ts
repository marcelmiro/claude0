export interface TmuxPane {
  paneId: string;
  windowIndex: number;
  sessionName: string;
  windowName: string;
}

/** `archived`: no terminal runs it. */
export type SessionStatus = "running" | "waiting" | "ready" | "idle" | "archived";

export interface Session {
  id: string;
  repo: string;
  repoPath: string;
  baseRepoPath: string;
  branch: string;
  status: SessionStatus;
  modified: Date;
  /**
   * The last user/assistant turn, where the session's age starts (`core/last-turn.ts`). Absent when
   * no transcript record carries a timestamp: fall back to `modified`, the file mtime, which
   * bookkeeping writes and bulk resumes advance without any conversation.
   */
  lastTurnAt?: Date;
  firstPrompt: string;
  /** The newest user prompt near the transcript's end (so it follows a /rewind), else its newest `last-prompt` record. */
  lastPrompt: string;
  name: string;
  tmuxPane?: TmuxPane;
  /** The pane capture status detection read, reused to save a tmux call. */
  lastCapture?: string;
  /** Most trusted first: Claude's own status file (`native`), the hook log (`event`), the pane (`scraper`). */
  statusSource?: "event" | "scraper" | "native";
}

/**
 * "relocated": the worktree is gone, so it resumes in the base repo. "no": the base repo or the
 * transcript is gone, so it can only be read. Never test it as a boolean: "no" is truthy.
 */
export type RestoreState = "yes" | "relocated" | "no";

export interface PaneInfo {
  tty: string;
  paneId: string;
  sessionName: string;
  windowIndex: number;
  windowName: string;
  currentPath: string;
}

/** `coord` is tmux-resurrect's `session:window.pane`: the key `save-sessions` writes and `restore-sessions` matches. */
export interface PaneCoord {
  paneId: string;
  coord: string;
  cwd: string;
}

export interface ClaudeProcess {
  pid: number;
  tty: string;
  command: string;
  /** From Claude's own `<pid>.json`, so it follows /clear and is a fork's real id. Undefined while
   *  Claude boots, and for a shell wrapper. */
  nativeId?: string;
  /** The session its command line names, stale after a /clear. Undefined for a fork launched
   *  without `--session-id`: its `--resume` names the parent. */
  launchId?: string;
  /** Launched with `--fork-session`: its SessionStart hook recorded the PARENT's id. */
  isFork: boolean;
}

export interface NotificationConfig {
  statusMonitor: boolean;
  windowPrefix: boolean;
  nativeNotification: boolean;
  /** Notification-click `-activate` bundle id; absent ⇒ Ghostty default, "" ⇒ no -activate */
  terminalBundleId?: string;
}

export interface SessionNotificationState {
  status: Session["status"];
  needsAttention: boolean;
  attentionType?: "blocked" | "turnComplete";
  /**
   * A push went out for this attention episode, so `dispatchAttentionPushes` stops its per-tick
   * retry. Reset when attention clears.
   */
  phonePushed?: boolean;
  /** Held while the session waits on its own background script (`core/turn-hold.ts`). */
  held?: HeldAlert;
  tmuxSession?: string;
  tmuxWindow?: number;
  tmuxPane?: string;
  lastTransition?: number;
}

export interface HeldAlert {
  /** When the held turn ended. */
  since: number;
  /** The session whose turn it was: a /clear on the pane starts a different one. */
  sessionId: string;
  /** First tick the session was seen with no wait of its own. */
  waitGoneSince?: number;
}

export interface State {
  sessions: Record<string, SessionNotificationState>;
}

export interface AggregateStatus {
  needsAttention: number;
  running: number;
}

export interface TransitionEvent {
  sessionKey: string;
  previousStatus: string;
  currentStatus: string;
  classification: "blocked" | "turnComplete" | "none";
  session: Session;
}

/** As persisted in push-subscriptions.json. */
export interface StoredSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** What the service worker renders. What may go in: `pushPayloadFor` (core/notifications.ts). */
export interface PushPayload {
  title: string;
  body: string;
  sessionId: string;
  /** Every session an alert still stands for: the device closes its others. Left out, it closes none. */
  open?: string[];
  /** Epoch ms, set as it is sent: `open` says nothing of a push sent after it. */
  sentAt?: number;
}

/** Test seam for RFC 8291 encryption: the §5 vector fixes salt + sender keypair. */
export interface EncryptSeams {
  salt?: Uint8Array<ArrayBuffer>; // 16 bytes
  senderKeys?: CryptoKeyPair; // ECDH P-256 — the "ephemeral" application-server pair
}

export interface WizardRepo {
  name: string; // a worktree carries its base repo's name
  path: string; // absolute
  currentBranch: string;
  isWorktree?: boolean;
  hasSession?: boolean; // base repos only: an active or recent session, which sorts it to the top
  head?: string; // worktrees only: the checked-out commit's sha
  committedAt?: number; // worktrees only: that commit's time (epoch ms)
}

/** With the defaults filled in, by `tmuxKeys()`. */
export interface TmuxKeys {
  next: string;
  sidebarFocus: string;
  sidebarToggle: string;
}

/**
 * "host" owns tmux, the sessions, the daemon, the bridge and the inbox; "client" is a terminal
 * attaching to a remote host; "local" is both on one machine.
 */
export type DeploymentRole = "local" | "host" | "client";

export interface Config {
  $schema?: string;
  schemaVersion: 1;
  /** Absent: `resolveRole` infers it. */
  deployment?: {
    role: DeploymentRole;
  };
  repositories: {
    roots: string[]; // dirs to scan 1-level deep for canonical git repos
  };
  terminal: {
    defaultTarget: "local" | "remote";
    remoteHost: string | null;
    localSession: string;
    remoteSession: string;
    /** Pastes the Mac clipboard image into the remote Claude pane (client role); absent ⇒ "cmd+shift+v". */
    imagePasteKey?: string;
  };
  ui: {
    statusMonitor: boolean;
    windowPrefix: boolean;
    /** Repo name → short display name (e.g. {"claude0":"c0"}). */
    repoAbbreviations?: Record<string, string>;
    /** Pinned in portkey's composer-button menu, first = nearest the thumb; absent ⇒ DEFAULT_CONFIG's. */
    composerSkills?: string[];
  };
  notifications: {
    native: boolean;
    /** Bundle id the notification click raises; absent ⇒ Ghostty default, "" ⇒ no -activate */
    terminalBundleId?: string;
    /** VAPID contact sent to push services; absent ⇒ derived from `git config user.email` */
    pushContact?: string;
  };
  tmux?: {
    /** tmux key bindings in tmux notation: "prefix X" ⇒ bind-key X, bare "M-x" ⇒ bind-key -n M-x */
    keys?: Partial<TmuxKeys>;
  };
}

/** Claude Code's raw hook payload, one JSON object per line in `events/<session_id>.jsonl`, read through `parseHookEvent` (core/claude-formats.ts). */
export interface HookEvent {
  session_id: string;
  hook_event_name:
    | "SessionStart"
    | "UserPromptSubmit"
    | "PreToolUse"
    | "PostToolUse"
    | "Notification"
    | "Stop"
    | "SubagentStop"
    | "PreCompact"
    | "PostCompact";
  // On every event; parseHookEvent leaves them optional.
  transcript_path?: string;
  cwd?: string;
  tool_name?: string; // PreToolUse / PostToolUse
  tool_input?: ToolInput;
  tool_use_id?: string;
  agent_id?: string; // set when a subagent fired the hook (it logs under the parent's session_id)
  context_window?: { context_window_size?: number }; // tool, Stop and SubagentStop events
  model?: string; // the same events: the full id, "claude-opus-5-6"
  effort?: { level?: string }; // the same events
  notification_type?: "permission_prompt" | "idle_prompt";
  prompt?: string; // UserPromptSubmit
  prompt_id?: string; // UserPromptSubmit: one per turn
  logged_at?: number; // epoch seconds, stamped by event.sh when it logged the line (no hook payload carries a time)
}

// Files Claude Code writes and claude0 only reads, each through its one parser in
// `core/claude-formats.ts`. A parser checks only the fields every line carries, so every other field
// is optional, and only the fields claude0 reads are listed. Value types come from real files.

/**
 * A block of a transcript message's `content` as Claude Code writes it (claude0's own form is
 * `TranscriptBlock`). Other block types exist and are skipped. Every field is declared on every
 * block, with the block type that carries it today in a comment: readers don't check the type first,
 * so a field Claude Code moves to another block type is still read.
 */
export interface RecordBlock {
  type: "text" | "thinking" | "tool_use" | "tool_result" | "image" | "tool_reference" | (string & {});
  text?: string;
  thinking?: string;
  // tool_use blocks:
  id?: string;
  name?: string;
  input?: ToolInput;
  // tool_result blocks:
  tool_use_id?: string;
  content?: string | RecordBlock[];
  is_error?: boolean;
  // image blocks:
  source?: { type?: string; media_type?: string; data?: string };
}

export type RecordContent = string | RecordBlock[];

/** What a tool call returned, beside its `tool_result` block. */
export type ToolUseResult =
  | string
  | unknown[]
  | {
      gitOperation?: { pr?: { number?: number; url?: string; action?: string } };
      timeoutMs?: number; // Monitor
      workflowName?: string; // Workflow
    };

/**
 * One line of a session transcript (`~/.claude/projects/<dir>/<id>.jsonl`). Other types (mode,
 * ai-title, pr-link, …) exist. As in `RecordBlock`, every field is declared on every record, with
 * the types that carry it today in a comment.
 */
export interface TranscriptRecord {
  type: "user" | "assistant" | "system" | "attachment" | "queue-operation" | "last-prompt" | "api-request-blob" | (string & {});
  // Envelope: user, assistant, system and attachment records carry all of these but `isMeta`.
  uuid?: string;
  /** Null on a tree root (the first record, a compact boundary). */
  parentUuid?: string | null;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  isSidechain?: boolean;
  /** Claude's own injections (skill bodies, reminders), not a turn. */
  isMeta?: boolean;
  /** What started the session ("cli", "t3-code", …). */
  entrypoint?: string;
  /** user, assistant and api-request-blob records (Claude Code's copy of an API request: replays messages already logged, untimestamped); `usage` only on assistant. */
  message?: {
    role?: string;
    content?: RecordContent;
    usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
    stop_reason?: string | null;
  };
  // user records:
  /** The summary Claude writes after a compaction. */
  isCompactSummary?: boolean;
  turnPosition?: { turnIndex?: number };
  /** What started the turn this record opens ("human", "peer", "task_notification", "sdk"). */
  turnOrigin?: string;
  origin?: { kind?: string };
  /** The prompt a turn's records share (a hook event's `prompt_id`). */
  promptId?: string;
  /** When the sender sent it, on a message delivered from the input queue. */
  sentAtMs?: number;
  toolUseResult?: ToolUseResult;
  // assistant records:
  isApiErrorMessage?: boolean;
  /** On a record a fork copied from its parent: the session whose request produced it. */
  requestSessionId?: string;
  // system records:
  subtype?: string;
  /** Also on queue-operation records. */
  content?: string;
  /** On a `compact_boundary` (whose `parentUuid` is null): the pre-compaction tip. */
  logicalParentUuid?: string;
  compactMetadata?: { trigger?: string; preTokens?: number; postTokens?: number };
  /** attachment records; a queued prompt's may carry its own time and origin. */
  attachment?: {
    type?: string;
    prompt?: RecordContent;
    commandMode?: string;
    timestamp?: string;
    origin?: { kind?: string };
    /** A hook's output (`hook_success`): which event, the hook's command, and what it printed. */
    hookEvent?: string;
    command?: string;
    stdout?: string;
  };
  // queue-operation records:
  operation?: "enqueue" | "dequeue" | "remove" | "popAll";
  // last-prompt records:
  lastPrompt?: string;
}

/** `~/.claude/sessions/<pid>.json`, for a running Claude process. */
export interface NativeSessionFile {
  pid?: number;
  sessionId?: string;
  cwd?: string;
  /** "bg" is a parked job (`parkedJobSessions`). */
  kind?: "interactive" | "bg";
  status?: "busy" | "idle" | "waiting" | "shell" | (string & {});
  startedAt?: number;
  updatedAt?: number;
  name?: string;
  /** "sdk-cli" for a `claude -p` run. */
  entrypoint?: string;
  messagingSocketPath?: string;
  /** On a parked job: the id its parent's `parkedJobId` names. */
  jobId?: string;
  parkedJobId?: string;
}

/** `subagents/agent-<id>.meta.json` beside a session's transcript, written once at spawn. */
export interface SubagentMeta {
  agentType?: string;
  description?: string;
  spawnDepth?: number;
  workflowPhase?: string;
}

export interface InstalledPlugins {
  plugins?: Record<string, { installPath?: string }[]>;
}

/** A plugin's `.claude-plugin/plugin.json`. */
export interface PluginManifest {
  name?: string;
  skills?: string | string[];
}

/** `hooks.<event>[].hooks[]` in Claude Code's settings.json. */
export interface SettingsHook {
  type?: string;
  command?: string;
  timeout?: number;
}

/** `hooks.<event>[]` in Claude Code's settings.json. */
export interface SettingsHookEntry {
  matcher?: string;
  hooks?: SettingsHook[];
}

/** `~/.claude/settings.json` (and a project's `.claude/settings*.json`): `claude0 setup` rewrites it whole, keeping every other key. */
export interface ClaudeSettings {
  hooks?: Record<string, SettingsHookEntry[]>;
  enabledPlugins?: Record<string, boolean>;
  /** The context size autocompaction works within. */
  autoCompactWindow?: number;
  /** Copied as-is into a dev sandbox's settings, never read. */
  statusLine?: unknown;
}

/**
 * The fields of a tool call the phone's chips read. `slimToolUse` (core/slim-turns.ts) copies
 * exactly these (`TOOL_ARG_FIELDS`), and only when they hold a string.
 */
export type ToolArgs = {
  command?: string;
  description?: string;
  file_path?: string;
  notebook_path?: string;
  pattern?: string;
  skill?: string;
  args?: string;
  url?: string;
  query?: string;
  summary?: string;
  subagent_type?: string;
  to?: string;
};
export type ToolArgField = keyof ToolArgs;
/** With a SendMessage's `message` shipped whole. */
export type SlimToolInput = ToolArgs & { message?: string };
/**
 * A tool call's arguments as Claude Code logs them: any tool's shape, an MCP tool's included, so
 * check every field with `typeof` before use. Naming the `ToolArgs` keys keeps a raw turn from
 * passing as a `SlimTurn` (`_RAW_TURN_IS_NOT_SLIM`, core/slim-turns.ts).
 */
export type ToolInput = { [K in ToolArgField]?: unknown } & { [key: string]: unknown };

export type TranscriptBlock<Input = ToolInput> =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  // `result` stands in for the tool_result block, which the bridge drops: the full output is often
  // huge. `qa` is an answered AskUserQuestion's result, parsed.
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Input | undefined;
      result?: ToolResultSummary;
      qa?: QuestionAnswer[];
      answeredAt?: string;
    }
  | { type: "tool_result"; tool_use_id: string; content: RecordContent | undefined; is_error?: boolean }
  // The base64 bytes are dropped at parse time. `ref` ("<record uuid>/<block index>") is where they
  // sit in the JSONL, for the bridge's image route.
  | { type: "image"; ref?: string };

export interface QuestionAnswer {
  q: string;
  a: string; // picked, or typed for "Other"
}

export interface ToolResultSummary {
  ok: boolean;
  head: string; // first non-empty line, capped
  lines: number; // non-empty lines
}

/** Older transcripts have no `compactMetadata`, and an auto-compaction has no command. */
export interface CompactInfo {
  trigger?: "manual" | "auto";
  preTokens?: number;
  postTokens?: number;
  command?: string; // "/compact" or "/compact <instructions>"
}

/** A string-valued `message.content` becomes one text block. */
export interface TranscriptTurn<Input = ToolInput> {
  role: "user" | "assistant";
  content: TranscriptBlock<Input>[];
  /** The record's `timestamp` (ISO). */
  at?: string;
  /**
   * The post-compaction summary (`isCompactSummary`). Claude Code writes it as a `user` turn, though
   * nobody typed it: portkey draws a card, the desk preview a divider.
   */
  compactSummary?: boolean;
  /**
   * On the summary turn: the compaction it closes, plus the `/compact` that asked for it, which
   * Claude Code writes after the summary (and a queued one before it as well).
   */
  compact?: CompactInfo;
  /**
   * Consumed from Claude Code's input queue mid-turn (a `queued_command` attachment: it never
   * becomes a `user` record), or written by the queue as an `isMeta` user record. Claude's /rewind
   * picker doesn't list these, so rewind-count walks must skip them or every earlier prompt's
   * upCount shifts by one.
   */
  queued?: boolean;
  /** An executed slash command as typed ("/pr-triage args"). `content` is empty, so it is never a rewind checkpoint. */
  command?: string;
  /**
   * A `!` bash passthrough, with its output record folded in. `content` is empty, but unlike a slash
   * command it IS a rewind checkpoint, so prompt-counting walks must include it.
   */
  bash?: { command: string; stdout: string; stderr: string };
  /**
   * A message from another Claude session, one entry per `<teammate-message>` block, or a
   * `<cross-session-message>` (`id` is its `from-name`). `summary` is "" for a bare idle ping;
   * `color` is the harness's teammate color name, verbatim. `content` is empty. One delivered at
   * turn end starts a turn, so rewind-count walks treat it like a typed prompt; the queue-consumed
   * ones also set `queued` and are skipped.
   */
  teammate?: Array<{ id: string; color?: string; summary: string; body: string }>;
  /** The summary of a background task's notice that made Claude start a turn of its own. The notice's text is dropped; this marks where that turn begins. */
  taskNotice?: string;
  /**
   * The notice's `<status>` was `failed` (a non-zero exit, an agent that didn't finish) or `stopped`
   * (cut off when its session ended): the phone keeps it in view instead of folding it.
   */
  taskFailed?: true;
  /**
   * Claude Code's number for the turn this record starts (`turnPosition.turnIndex`): a typed prompt,
   * a background notice, a peer message or a compaction summary (which keeps the number of the turn
   * it continues). Several notices delivered together start one turn, so the parser copies the last
   * one's number onto the rest. Absent on older transcripts.
   */
  turnIndex?: number;
  /** The words Claude ended its turn with (`stop_reason` "end_turn"). A Stop hook can still send it on. */
  closing?: true;
}

type OptionalKeys<T> = {
  [K in keyof T]-?: string extends K ? never : number extends K ? never : Record<never, never> extends Pick<T, K> ? K : never;
}[keyof T];

/**
 * A shared file's value as its writer builds it: every optional key must still be written, as
 * `undefined` when absent (`JSON.stringify` drops it), so a writer that stops writing a key fails
 * the typecheck. Not `Required<T>`: its `-?` strips the `undefined`.
 */
export type Written<T> = T extends object
  ? { [K in Exclude<keyof T, OptionalKeys<T>>]: T[K] } & { [K in OptionalKeys<T>]: T[K] | undefined }
  : T;

/**
 * The `pending/<sessionId>.json` marker of a blocking PreToolUse hook. `pid` is the hook's own
 * process: readers probe it to tell a live hold from one a killed hook orphaned.
 */
export interface PendingHold {
  sessionId?: string;
  ts?: number;
  pid?: number;
  kind?: "approval" | "question";
  tool?: string;
  tool_use_id?: string;
  input?: ToolInput;
}

export interface PendingApproval {
  sessionId: string;
  ts: number;
  tool: string;
  tool_use_id: string;
  input: ToolInput | undefined;
}

export interface PendingQuestion {
  question: string;
  header: string;
  options: Array<{ label: string; description?: string; preview?: string }>;
  multiSelect: boolean;
  toolUseId: string;
}

export interface PendingToolCall {
  name: string;
  toolUseId: string;
  command?: string;
  description?: string;
  filePath?: string;
  pattern?: string;
  /** The first of `questions`. */
  question?: PendingQuestion;
  questions?: PendingQuestion[];
  /**
   * For a call in WAITS_ON_USER: when its PreToolUse was logged (epoch ms, hook-log calls only).
   * Portkey leaves the open wait out of the live timer from here.
   */
  waitingSince?: number;
}

/** A turn as the bridge ships it (`slimTurns`, core/slim-turns.ts). */
export type SlimTurn = TranscriptTurn<SlimToolInput>;

export interface SessionTranscript {
  turns: SlimTurn[];
  pendingTool?: PendingToolCall;
  /** The first of `openQuestions`. */
  openQuestion?: PendingQuestion;
  openQuestions?: PendingQuestion[];
  usage?: ContextUsage;
  /**
   * The newest record's `cwd`. Display only: chips show paths relative to it, tap targets keep the
   * absolute path.
   */
  cwd?: string;
  subagents?: SubagentSummary[];
  /**
   * `run_in_background` scripts whose `<task-notification>` hasn't arrived. The turn ends during such
   * a wait, so without this the session just reads "ready".
   */
  pendingScripts?: BackgroundTask[];
  /** Completed or stopped, newest first. */
  endedWorkflows?: BackgroundTask[];
  /** The images of the reports its replies link to, by report id: a figure has its height from the first frame. */
  reports?: Record<string, ReportImage[]>;
  /**
   * Sent while the session was mid-turn and not yet consumed. They are not turns yet, so without this
   * a second send in a row is invisible until Claude picks it up.
   */
  queuedPending?: string[];
  /** The newest typed prompt (ISO): the boundary between subagents shown as fresh reports and older, collapsed ones. */
  lastPromptAt?: string;
  /**
   * Opaque (`combinedRev`): changes on any JSONL write, a rewind's new branch included, when the
   * live process changes (a resume) and when a message is taken back.
   */
  rev?: string;
}

/** From the session's `subagents/agent-<agentId>.meta.json` and the agent's own jsonl. */
export interface SubagentSummary {
  agentId: string;
  agentType: string;
  description: string;
  /** `stopped`: interrupted, dead on an API error, or (phone-side only) its session's process is gone. */
  status: "done" | "running" | "stopped";
  spawnDepth?: number;
  /** When a done or stopped agent's jsonl last grew (mtime, ISO). */
  finishedAt?: string;
  /** A running agent's meta file mtime (ISO): it is written once, at spawn. */
  startedAt?: string;
}

export interface ContextUsage {
  tokens: number; // input + cache_creation + cache_read of the last assistant turn; a newer compaction's postTokens
}

/** Scraped from the Claude pane; the model and effort come from the hook log when it doesn't show them. */
export interface PaneStatusline {
  statusline?: string; // the user's custom statusline text (tokens • branch • model (effort))
  mode?: string; // e.g. "⏵⏵ auto mode on", "⏸ plan mode on"
  model?: string; // current model as an arg key (opus/sonnet/…), or an older Opus's full id
  effort?: string; // current reasoning effort (low/…/ultracode)
}

/** `cursor` is the selected option's index, -1 for none. `clipped`: its top is off the pane (a permission prompt taller than it). `switchTo`: the model it asks to switch to, set by the bridge for its card. */
export type PaneDialog = { text: string[]; options: string[]; cursor: number; clipped?: true; switchTo?: string };

export type BackgroundTaskKind = "script" | "agent" | "workflow";

type BackgroundTaskStatus = "pending" | "completed" | "killed";

export interface BackgroundTask {
  /** Harness task id (`b7cxqdaxr` for Bash, hex agentId for Agent); a Workflow launch without one isn't counted. */
  taskId?: string;
  /** The launching tool_use — or the task id for a user `!` command, which has none. */
  toolUseId: string;
  kind: BackgroundTaskKind;
  /** The Bash command or Agent description, capped. */
  label: string;
  status: BackgroundTaskStatus;
  launchedAt?: string;
  /** From the Bash launch confirmation: what the liveness probe checks. */
  outputPath?: string;
  /** It keeps running (a server, a tunnel) rather than being waited on: `isServiceScript`. */
  service?: true;
  /** A Monitor's expiry (epoch ms): it is live only before this, and is never runner-probed. */
  deadline?: number;
  /** A Monitor's latest event line. */
  lastEvent?: string;
  /** A workflow's run dir (`…/subagents/workflows/<runId>`), from its launch confirmation. */
  runDir?: string;
  /** Attached per read by `withWorkflowProgress`. */
  progress?: WorkflowProgress;
  /** When a workflow ended: its completion notice, or the `TaskStop` that killed it. */
  endedAt?: string;
  /** From a completed workflow's notice (`<usage>`). */
  outcome?: WorkflowOutcome;
}

interface WorkflowOutcome {
  done: number;
  failed: number;
}

export interface WorkflowProgress {
  /** Phase of the most recently started agent; absent for a script without phases. */
  phase?: string;
  done: number;
  /** Agents the script has asked for so far, read off Claude Code's screen (`screenTotal`); absent when the read fails. */
  total?: number;
}

/** The one background task that matters most, for a session's Home row. */
export interface BackgroundLead {
  kind: "workflow" | "wait" | "agents" | "service";
  label: string;
  /** Running agents, for `agents`. */
  count?: number;
  launchedAt?: string;
  progress?: WorkflowProgress;
}

export interface SessionGroup {
  id: string;
  color: string;
  label: string;
}

export type PendingHandoff = { id: string; task: string; repo: string; handback: boolean };

export type Section = "needs-you" | "running" | "parked" | "done";

export interface InboxRowMeta {
  group?: SessionGroup;
  handoff?: PendingHandoff;
  section: Section;
  /**
   * The age the row displays: effectiveSince, archivedAt for done rows, the park time for parked
   * rows, the script handover for script-waiting running rows. The sidebar ages by the same
   * anchors, so the two surfaces show the same number.
   */
  since: number;
  /** When it went to Running, its place there (`InboxSession.runFrom`); kept through a question or an approval. */
  runFrom?: number;
  /** Snoozed-and-not-yet-due rows only. */
  wakeAt?: number;
  /** What a snoozed session is sent when it wakes, if it set one: an Undo has to give it back. */
  wakePrompt?: string;
  /** Blocked rows only; may be empty. */
  note?: string;
  /** The ⏰ woke mark (`showsWokeMark`). */
  woken?: boolean;
}

// What the bridge sends portkey: both sides use these types, so a field renamed or dropped on one
// fails the typecheck on the other (docs/portkey.md § Typed bridge responses).

/** One row of `GET /sessions`. */
export interface SessionRow {
  id: string;
  repo: string;
  branch: string;
  status: Session["status"];
  name: string;
  label: string;
  /** Blocked on the user: an open question, an approval, or a dialog over the input box. */
  pending: "question" | "approval" | "dialog" | null;
  /** The monitor's ⚡: a turn end or block not yet seen on the Mac or the phone. */
  unread: boolean;
  /** ISO: when it became unread or held. An open question isn't in the transcript, so `lastTurn` misses it. */
  unreadAt?: string;
  /** A turn end whose ⚡ is held while the session waits on its own script. The bridge omits it when false; the phone sets false when it clears one. */
  held?: boolean;
  firstPrompt: string;
  /** ISO. */
  modified: string;
  /** ISO: the last conversational turn, else `modified`. */
  lastTurn: string;
  /** Live sessions only: the tmux pane, which outlives a /clear's new session id. */
  paneId?: string;
  /** Archived sessions only. */
  restorable?: RestoreState;
  /** How many background scripts it still waits on (live sessions only). */
  pendingScripts?: number;
  background?: BackgroundLead;
  /** Absent: the inbox store files it into no section, and it never renders on Home. */
  inbox?: InboxRowMeta;
  /** In the row and not a request of its own: words that came after the rows pushed the ones below down. */
  ask?: SessionAsk;
}

export type TierKey = "uncommitted" | "unpushed" | "pushed";

/** Where a matched word is in the text beside it, `to` excluded. */
export type HitSpan = [from: number, to: number];

/** Where a search result matched: what its row lights, and where its thread opens. */
export interface SearchMatch {
  /** Cut from the conversation, else from the first prompt. The first hit is the one to open on. */
  passage?: { text: string; hits: HitSpan[] };
  name?: HitSpan[];
  /** Only when a query word is in the branch and lights nowhere else on the row. */
  branch?: HitSpan[];
}

/** One row of `GET /history`, live sessions included. */
export interface HistoryRow {
  id: string;
  repo: string;
  branch: string;
  name: string;
  firstPrompt: string;
  lastAssistant?: string;
  /** ISO. */
  modified: string;
  /** Has a live pane to switch to. */
  isActive: boolean;
  /** Searches only. */
  match?: SearchMatch;
  /** Archived rows only. */
  restorable?: RestoreState;
}

export interface SessionsPayload {
  sessions: SessionRow[];
  /** The daemon's inbox snapshot is older than 10s or absent. */
  inboxStale: boolean;
}

/** `snooze` is the parsed wake of a `snooze-self` command. */
export type ApprovalCard = PendingApproval & { snooze?: { until: number; reason: string } };

/** `GET /sessions/:id/transcript` in full, and the stream's transcript snapshot. */
export interface TranscriptPayload extends SessionTranscript, PaneStatusline {
  approval: ApprovalCard | null;
  dialog: PaneDialog | null;
  /** Shipped only while a compaction runs; omitted means cleared. */
  compacting?: true;
  compactingSince?: string;
  /** Claude Code's `autoCompactWindow` setting (tokens). */
  autoCompactWindow?: number;
  /** In tokens; omitted when unknown. */
  contextWindow?: number;
  /** A `?tail=` cut: the newest turns only, and no `rev`. */
  partial?: true;
  /** What these turns are, for the client to send back when it asks again (`marksOf`, bridge/stream.ts). */
  marks?: string;
  bulk?: BulkHashes;
}

/**
 * The fields that are large on some sessions (160KB of agents, 9KB of report images) and seldom change, each
 * with a hash the client sends back. In an append or an `unchanged` answer, one the client holds as it is
 * comes as its hash alone. One with no hash is cleared.
 */
export type BulkField = "subagents" | "reports";
export type BulkHashes = Partial<Record<BulkField, string>>;

/** What can change without the transcript file changing. Every transcript answer carries it whole, and an omitted field means cleared. */
export type TranscriptLive = PaneStatusline &
  Pick<
    TranscriptPayload,
    | "pendingTool"
    | "openQuestion"
    | "openQuestions"
    | "pendingScripts"
    | "approval"
    | "dialog"
    | "compacting"
    | "compactingSince"
    | "autoCompactWindow"
    | "contextWindow"
  >;

/** A `?rev=` GET whose transcript hasn't changed: the live fields, to merge over the held copy. */
export type TranscriptUnchanged = { unchanged: true; rev: string; subagents?: SubagentSummary[]; bulk: BulkHashes } & TranscriptLive;

/** The turns from `fromIndex` on, over the revision `baseRev`, which the client holds. */
interface TranscriptAppendCut {
  baseRev: string;
  fromIndex: number;
  newTurns: SlimTurn[];
}

/** A `?rev=…&marks=…` GET that still fits: the payload with its turns as an append. */
export type TranscriptAppend = Omit<TranscriptPayload, "turns"> & { append: TranscriptAppendCut };

export type TranscriptResponse = TranscriptPayload | TranscriptUnchanged | TranscriptAppend;

export interface ReportImage {
  width: number;
  height: number;
  /** Media type. */
  type: string;
}

/** `GET /reports/:id?images`. */
export interface ReportImages {
  images: ReportImage[];
}

/** `GET /reports/:id`. `reply` carries the link and `prompt` is what it answers; both are absent once the transcript no longer holds them. */
export interface ReportResponse extends ReportImages {
  origin: string;
  prompt?: string;
  reply?: string;
}

/** `id` is the take's, null when it heard nothing. */
export interface DictateResponse {
  ok: true;
  id: string | null;
  text: string;
}

export type DictateRefusal = Refusal<DictateRefusalCode | AnyRouteRefusalCode>;

/** The stream's `transcript` frame. `baseRev` is null when the device holds no revision. */
export type TranscriptEvent =
  | { sessionId: string; kind: "snapshot"; payload: TranscriptPayload }
  | {
      sessionId: string;
      kind: "append";
      baseRev: string | null;
      fromIndex: number;
      newTurns: SlimTurn[];
      payload: Omit<TranscriptPayload, "turns">;
    };

/** What changed in the list since this connection's last `sessions` frame. `order` holds every id, and comes only when it isn't as it was. */
export interface SessionsChange {
  rows: SessionRow[];
  order?: string[];
  inboxStale: boolean;
}

/** One `data:` frame of the event stream: `seq` numbers the connection's frames, `computedAt` is when the body was computed. */
export type StreamFrame = { seq: number; computedAt: number } & (
  { type: "sessions"; payload: SessionsPayload } | ({ type: "sessions" } & SessionsChange) | ({ type: "transcript" } & TranscriptEvent)
);

/** The request guard's 403 (`bridge/request-guard.ts`). */
export type GuardRefusalCode = "bad-host" | "not-owner" | "cross-origin";

/**
 * What every protected route can answer besides its own codes. `bad-args`: a path or argument it
 * can't read. `bad-request`: a body that isn't a JSON object. `no-fixture`: the fixtures bridge
 * doesn't fake this route.
 */
type AnyRouteRefusalCode = GuardRefusalCode | "bad-args" | "bad-request" | "internal-error" | "no-fixture";

/** What the session verbs (`SendResult`) refuse with; the bridge sends them as they are. */
type SendRefusalCode =
  | "no-pane"
  | "no-question"
  | "stale-question"
  | "stale-approval"
  | "not-presented"
  | "no-prompt"
  | "no-session"
  | "rewind-unavailable"
  | "rewind-mismatch"
  | "rewind-mode"
  | "bad-selection"
  | "no-confirm"
  | "no-repo"
  | "no-transcript"
  | "resume-failed"
  | "shell-clear-failed"
  | "clear-failed"
  | "notification-clear-failed"
  | "agent-list-focused"
  | "draft-clear-failed"
  | "no-input-box"
  | "not-typed"
  | "no-dialog"
  | "stale-dialog"
  | "still-running";

export type AnswerRefusalCode = "no-question" | "stale-question" | "bad-selection" | "no-pane" | "not-presented";

export type ClarifyRefusalCode = "no-question" | "stale-question" | "no-pane" | "not-presented";

type DictateRefusalCode = "dictation-unavailable" | "no-audio" | "transcribe-failed";

type RouteRefusalCode =
  | "vapid-unavailable"
  | "busy"
  | "not-found"
  | "no-device"
  | "clean-failed"
  | "write-failed"
  | "no-repo"
  | "no-path"
  | "bad-decision"
  | "inbox-unavailable"
  | "bad-form"
  | "empty"
  | "bad-image"
  | "bad-text"
  | "bad-selection"
  | "archived"
  | "not-parked"
  | "not-archived"
  | "no-store"
  | "push-disabled";

export type RefusalCode = AnyRouteRefusalCode | SendRefusalCode | DictateRefusalCode | RouteRefusalCode;

/** `R` narrows the codes to one route's, so comparing `reason` against a code that route never sends fails the typecheck. */
export interface Refusal<R extends RefusalCode = RefusalCode> {
  ok: false;
  reason: R;
}

export type GuardRefusal = Refusal<GuardRefusalCode>;

/** A sentence portkey shows as it is, not a code (`decideHandoff`, core/handoff.ts). */
export type HandoffRefusalText =
  | "This handoff is no longer pending."
  | "The handoff or project changed. Request a fresh offer."
  | "The origin is no longer open. Request a fresh offer."
  | "No tmux session is available."
  | `Review Claude’s folder trust prompt in tmux pane ${string} to continue the handoff.`
  | "Window opened. Check the new pane before retrying. Claude hasn’t registered yet."
  | "Couldn’t confirm the handoff. Check tmux before requesting a new offer.";

/** Flat rather than a union per verb: portkey reads every verb's reply through one function (`send` in `request.js`). */
export interface ActionReply<R extends RefusalCode | HandoffRefusalText = RefusalCode | HandoffRefusalText> {
  ok: boolean;
  reason?: R;
  /** The session to open: `/sessions/new`, `/fork`, an approved `/handoff`. */
  sessionId?: string;
  /** `/message`: sent while Claude was busy and confirmed queued (`userEnqueueAfter`). */
  queued?: boolean;
  /** `/snooze`: the resolved wake. */
  wakeAt?: number;
  /** `/config`: Claude's verbatim confirmation line, and whether a dialog came up. */
  line?: string;
  dialog?: boolean;
  /** A 500 before the inbox store was written: nothing changed. */
  applied?: false;
}

/**
 * What Claude did with the turn an Escape stopped (docs/pane-input.md § Interrupts). `queued`: its
 * queue held messages, so the next one is running. `reverted`: the prompt went back into the input
 * box; its record stays in the transcript, named here by its text and timestamp.
 */
export type EscapeOutcome = { outcome: "queued" | "kept" } | { outcome: "reverted"; text: string; at: string };

export type InterruptReply = { ok: true; stopped: EscapeOutcome } | Refusal<"no-pane" | "still-running" | AnyRouteRefusalCode>;

/** `reason` is set only on failure, which can come after some keys went in (`no-confirm`). */
export type SendResult<R extends SendRefusalCode = SendRefusalCode> = Pick<ActionReply<R>, "ok" | "reason" | "sessionId" | "queued">;

export type AnswerReply = ActionReply<AnswerRefusalCode | AnyRouteRefusalCode>;

export type ClarifyReply = ActionReply<ClarifyRefusalCode | AnyRouteRefusalCode>;

/** One row of `GET /repos`. */
export interface RepoEntry {
  name: string;
  path: string;
  branch: string;
  isWorktree: boolean;
  /** Rank among recently used repos (0 = most used); absent for worktrees and unused repos. */
  recent?: number;
  head?: string;
  committedAt?: number;
}

/** `GET /history`: one page. */
export interface HistoryPayload {
  rows: HistoryRow[];
  /** Every session the query and repo match, beyond this page. */
  total: number;
  /** The next page's `offset`, or null on the last one. */
  next: number | null;
  /** Your repos the query still matches. */
  repos: { repo: string; count: number }[];
}

/**
 * `name` has no leading `/`: the UI adds it, plus a trailing space that closes Claude's own `/`
 * autocomplete, so the submit lands on the literal text.
 */
export interface SlashCommand {
  name: string;
  description: string;
  source: "builtin" | "plugin" | "user" | "project";
}

/** `GET /composer` (config `ui.composerSkills`). */
export interface ComposerConfig {
  skills: string[];
}

/** Whether the host has an OpenAI key set. */
export interface DictationAvailability {
  available: boolean;
}

/** `text` is the raw one when `guarded`: the cleanup dropped words. */
export interface DictationCleanup {
  ok: true;
  text: string;
  guarded: boolean;
}

/** `learned`: the mis-hearings found in the sent text, for the Undo. */
export interface DictationOutcome {
  ok: true;
  learned: { heard: string; meant: string }[];
}

export interface PushVapidKey {
  key: string;
}

export interface PushSubscribed {
  subscribed: boolean;
}

/** What a device has on its lock screen: from the worker right after a push for `session`, from a page (`""`) as it opens. */
export interface PushShown {
  session: string;
  /** Each notification's tag, `<session id>|<when shown>`. */
  shown: string[];
  error?: string;
}

/** Session id → when it was pushed to this device (ms). Reading it deletes it. */
export interface PushRecent {
  pushes: Record<string, number>;
}

/** `git diff --name-status` letters: A(dded), M(odified), D(eleted), R(enamed), T(ype), and git's rarer C, U, X, B. */
export type GitFileStatus = "A" | "M" | "D" | "R" | "T" | "C" | "U" | "X" | "B";

export interface FileDiff {
  branch: string;
  base: string; // what it is diffed against: the default branch, "HEAD" without one, "" with no commits, or one tier's own refs
  status?: GitFileStatus; // absent when empty
  orig?: string; // for a rename (R), the OLD path
  add: number;
  del: number;
  patch?: string;
  binary?: boolean;
  tooLarge?: boolean;
  empty?: boolean;
}

export interface ChangedFile {
  path: string; // for a rename, the NEW path
  status: GitFileStatus;
  orig?: string; // for a rename (R), the OLD path
  add: number;
  del: number;
  binary: boolean;
}

export interface ChangeTier {
  key: TierKey;
  /** Diff endpoints for this tier. `to: ""` means the working tree. */
  from: string;
  to: string;
  files: ChangedFile[];
  add: number;
  del: number;
}

/** `GET /sessions/:id/changes`. `tiers` is the same work split by how far it travelled. */
export interface BranchChanges {
  branch: string;
  base: string;
  files: ChangedFile[];
  tiers?: ChangeTier[];
}

export type PullRequestInfo =
  /** Nothing to link, or nothing known: detached HEAD, default branch, no/unsupported remote, or
   *  gh failed — `unknown` marks that last case, where a PR may exist. */
  | { state: "none"; unknown?: true }
  | { state: "local-only"; branch: string }
  /** `compareUrl` opens GitHub's "open a pull request" form. */
  | { state: "no-pr"; branch: string; compareUrl: string }
  | {
      state: "open" | "draft" | "merged" | "closed";
      branch: string;
      number: number;
      title: string;
      url: string;
      /** GitHub's, when it has one: APPROVED / CHANGES_REQUESTED / … */
      reviewDecision?: string;
      /** The merge-base diff GitHub shows, not the local worktree's. */
      add: number;
      del: number;
    };

export interface SessionPr {
  /** `owner/repo` */
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  changesRequested: boolean;
}

/** What a session's last reply wants: a question for the owner, finished, or neither. */
export interface SessionAsk {
  kind: "ask" | "done" | "note";
  text: string;
}

/** What became of a message the phone got no answer about (`GET /send`). */
export interface SendReceipt {
  /** `unknown`: this bridge never got it. `unsure`: it broke off while working on it. */
  state: "busy" | "sent" | "refused" | "unsure" | "unknown";
  reason?: string;
  /** How long the bridge has been up: an older message may have reached the one before it. */
  upMs: number;
}

/** `GET /pr-read?repo=&number=`: how big a pull request is, and whether it conflicts. */
export interface PrRead {
  repo: string;
  number: number;
  add: number;
  del: number;
  conflicts: boolean;
  /** ISO time */
  createdAt: string;
}

export interface SessionPrs {
  /** The measured checkout's branch state. */
  branch: PullRequestInfo;
  /** The measured checkout's PR first, then open/draft, then merged/closed, each newest first. */
  prs: SessionPr[];
  /** False when a lookup failed (gh offline, auth): an open PR may be missing, so "all merged" can't be said. */
  complete: boolean;
}

// What portkey sends the bridge: portkey builds each JSON body as its type and server.ts reads it as
// `Untrusted<X>`, narrowing each field before use (docs/portkey.md § Typed bridge requests).

type AllKeys<T> = T extends unknown ? keyof T : never;

/** The keys of `T` (of every member, for a union), each value unchecked network input until a guard narrows it. */
export type Untrusted<T> = { [K in AllKeys<T>]?: unknown };

/** `keys` as `PushSubscription.toJSON()` gives them. */
export interface PushSubscribeRequest {
  deviceId: string;
  subscription: { endpoint: string; keys?: { p256dh?: string; auth?: string } };
}

/** The phone mints `sessionId`, so a launch whose response was lost is still found by it. */
export interface NewSessionRequest {
  path: string;
  name: string;
  sessionId?: string;
}

/** The one session this device has open (`null` = none) and the transcript revision it holds. */
export interface StreamOpenRequest {
  sessionId: string | null;
  rev: string | null;
  marks?: string;
  bulk?: string;
}

/** How long ago, in ms, someone last touched, typed, scrolled or moved the mouse on this device. */
export interface DeviceUseRequest {
  ago: number;
  /** A phone goes where its owner does: an alert ignored elsewhere is passed on to it. */
  phone: boolean;
}

/** The phone's queued failures and timed waits (shared/net-trace.js) and opened search results, logged as they are; the bridge reads only `kind`. */
export type NetTraceRequest = Record<string, unknown>[];

/** The screen on top (`screenOnTop`, bridge/public/state.js). */
export type ClientScreen = "session" | "new-session" | "history" | "home";

/** Uncaught on the phone (bridge/public/crash.js). */
export interface ClientError {
  kind: "error" | "rejection";
  /** When it was thrown (ISO); the journal line's own time is when it reached the bridge. */
  at: string;
  /** `Name: message` for an Error, else the thrown value as text. */
  message: string;
  stack?: string;
  /** `path:line:col` from the window error event; absent for a rejection. */
  source?: string;
  /** The screen on top when it was thrown. */
  screen: ClientScreen;
  /** The shell build the page runs (ADR 38). */
  build: string;
}

/** Each is logged as one `client-error:` line (docs/portkey.md § Client errors). */
export interface ClientErrorRequest {
  errors: ClientError[];
}

export interface StreamPing {
  /** Whether the host's debug.log exists, so the phone sends its caught errors. */
  trace: boolean;
  /** What the bridge serves now (`shellBuild`), so a page left open learns of an update. */
  build: string;
}

/** An error one of portkey's own catches swallowed on purpose (docs/portkey.md § Caught errors). */
export interface CaughtError {
  /** When it was caught (ISO); the debug.log line's own time is when it reached the bridge. */
  at: string;
  /** The catch's `file:line fn`, then its caller's after ` ← `. */
  site: string;
  /** `Name: message` for an Error, else the caught value as text. */
  message: string;
  /** Catches at the same site with the same error name held back since the last entry. */
  repeats?: number;
}

export interface CaughtErrorRequest {
  errors: CaughtError[];
}

/** `raw` as heard, `final` as it ended up when the message was sent. */
export interface DictatedText {
  id?: string | null;
  raw: string;
  final: string;
}

export interface DictationOutcomeRequest {
  sessionId: string;
  dictations: DictatedText[];
  sent: string;
}

/** `id` is the take's, from `DictateResponse`. */
export interface DictationCleanRequest {
  id: string;
}

/** Learned mis-hearings to drop again (the Undo on the "Learned" notice). */
export interface DictationForgetRequest {
  pairs: DictationOutcome["learned"];
}

interface HandoffRequest {
  offerId: string;
  decision: "approve" | "decline";
}

/** `toolUseId`: the tool the card showed. */
interface DecisionRequest {
  decision: "allow" | "deny";
  reason?: string;
  toolUseId: string;
}

/** The option's `label` is the one the card rendered, so a changed dialog is refused; `dismiss` is Escape. */
export type DialogChoice = { option: number; label: string } | { dismiss: true };

/** `text`: the dialog lines the card showed, so the bridge can refuse a tap from a stale card. */
type DialogRequest = DialogChoice & { text?: string[] };

/** Rewind to before the message `upCount` prompts up, whose text must match `text`. `at`: its record's timestamp. */
export interface RewindRequest {
  upCount: number;
  at: string;
  text: string;
  mode: "conversation" | "both";
}

/** Without attachments: those go as multipart form data. */
interface MessageRequest {
  text: string;
  /** The page showed the session closed: resume it first. Without it a closed session refuses `no-pane`. */
  restore?: boolean;
}

/** One entry per question: an option index, or sorted indices for a multi-select. */
export interface AnswerRequest {
  selections: (number | number[])[];
  /** The question the card rendered: a stale card must never answer the one that replaced it. */
  toolUseId: string;
}

/** "Chat about this", pinned to the question the card showed. */
interface ClarifyRequest {
  toolUseId: string;
}

/** `WAKE_PRESETS` (core/inbox-model.ts) lists every one at runtime. */
export type WakePreset = "1h" | "4h" | "tomorrow" | "3d" | "7d";

/** The phone sends a `preset`, or on an Undo the `until` and `prompt` it had; an agent snoozing itself sends `until` (epoch ms or ISO) and the `prompt` it resumes with. */
interface SnoozeRequest {
  preset?: WakePreset;
  until?: number | string;
  prompt?: string;
}

interface BlockRequest {
  note: string;
}

/** `MODEL_ARGS` (core/model-effort.ts) lists every one at runtime. */
export type ModelArg = "opus[1m]" | "fable" | "sonnet" | "haiku";
/** `EFFORT_ARGS` (core/model-effort.ts) lists every one at runtime. */
export type EffortArg = "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";

export type ConfigRequest = { model: ModelArg } | { effort: EffortArg };

type NoArgs = Record<string, never>;

/**
 * Every `POST /sessions/:id/<verb>`, with its body. The bridge's `SESSION_ROUTES` and portkey's
 * `postVerb` are typed by it, so a verb missing or misspelled on either side fails the typecheck.
 * Two carry form data: `dictate` always, `message` when it has attachments.
 */
export interface SessionVerbBodies {
  message: MessageRequest;
  decision: DecisionRequest;
  handoff: HandoffRequest;
  dialog: DialogRequest;
  rewind: RewindRequest;
  answer: AnswerRequest;
  clarify: ClarifyRequest;
  snooze: SnoozeRequest;
  block: BlockRequest;
  config: ConfigRequest;
  dictate: FormData;
  archive: NoArgs;
  unpark: NoArgs;
  unarchive: NoArgs;
  fork: NoArgs;
  interrupt: NoArgs;
  read: NoArgs;
  /** `at`: the record's timestamp of the prompt the Stop returned. */
  "clear-input": { at: string };
}

export type SessionVerb = keyof SessionVerbBodies;

export type SessionVerbReply<V extends SessionVerb> = V extends "answer"
  ? AnswerReply
  : V extends "clarify"
    ? ClarifyReply
    : V extends "dictate"
      ? DictateResponse | DictateRefusal
      : V extends "interrupt"
        ? InterruptReply
        : ActionReply;

/** Every other POST sent through portkey's `post`: it and the bridge's `ROUTES` both take their paths from here. */
export interface BridgePosts {
  "/sessions/new": { body: NewSessionRequest; reply: ActionReply };
  "/stream/open": { body: StreamOpenRequest; reply: ActionReply };
  "/device/use": { body: DeviceUseRequest; reply: ActionReply };
  "/push/subscribe": { body: PushSubscribeRequest; reply: ActionReply };
  "/push/shown": { body: PushShown; reply: ActionReply };
  "/dictation/outcome": { body: DictationOutcomeRequest; reply: DictationOutcome | Refusal };
  "/dictation/forget": { body: DictationForgetRequest; reply: ActionReply };
  "/dictation/clean": { body: DictationCleanRequest; reply: DictationCleanup | Refusal };
}

/** What `GET /sessions/:id/<noun>` reads. */
export type SessionRead = "transcript" | "skills" | "changes" | "diff" | "pr";
