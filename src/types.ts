export interface TmuxPane {
  paneId: string;
  windowIndex: number;
  sessionName: string;
  windowName: string;
}

/** Where a session is in its life; `archived`: no terminal runs it. */
export type SessionStatus = "running" | "waiting" | "ready" | "idle" | "archived";

export interface Session {
  id: string;
  repo: string;
  repoPath: string;
  baseRepoPath: string;
  branch: string;
  status: SessionStatus;
  messageCount: number;
  summary: string;
  modified: Date;
  /**
   * Timestamp of the last user/assistant turn in the transcript — what both the TUI and
   * the phone display as the session's age. Absent when no transcript record carries a
   * timestamp; callers fall back to `modified` (the file mtime), which bookkeeping
   * writes and bulk resumes advance without any conversation happening.
   */
  lastTurnAt?: Date;
  firstPrompt: string;
  /** Most recent user prompt from JSONL `last-prompt` entries — reflects current convo direction after /rewind */
  lastPrompt: string;
  name: string;
  tmuxPane?: TmuxPane;
  /** Cached pane capture from status detection — reused by preview to avoid a duplicate tmux call */
  lastCapture?: string;
  /** Where `status` came from: Claude's native status file › event-sourced hook log › viewport scraper. */
  statusSource?: "event" | "scraper" | "native";
  /** Ready but still waiting on a live run_in_background script (⏳). Visibility only. */
  scriptWaiting?: boolean;
}

/**
 * Whether — and where — an archived session can be resumed from the phone.
 * "yes" = original dir intact; "relocated" = worktree gone, resumes in the base repo;
 * "no" = base repo or transcript gone (readable, not restorable). Never treat as a
 * boolean: "no" is truthy.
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

/** A pane and its tmux-resurrect coordinate, `session:window.pane` — the key `save-sessions` writes and `restore-sessions` matches. */
export interface PaneCoord {
  paneId: string;
  coord: string;
  cwd: string;
}

export interface ClaudeProcess {
  pid: number;
  tty: string;
  command: string;
  /** The session this process runs now, from Claude's own `<pid>.json`: it follows /clear and
   *  is a fork's real id. Undefined while Claude boots, and for a shell wrapper. */
  nativeId?: string;
  /** The session its command line names, stale after a /clear. Undefined for a fork launched
   *  without `--session-id`: its `--resume` names the parent. */
  launchId?: string;
  /** Launched with `--fork-session`: its SessionStart hook recorded the PARENT's id. */
  isFork: boolean;
}

// --- Notification system types ---

export interface NotificationConfig {
  /** Enable tmux status bar monitor (Tier 1) */
  statusMonitor: boolean;
  /** Enable window name ⚡ prefix (Tier 2) */
  windowPrefix: boolean;
  /** Enable macOS native notifications (Tier 3) */
  nativeNotification: boolean;
  /** Notification-click `-activate` bundle id; absent ⇒ Ghostty default, "" ⇒ no -activate */
  terminalBundleId?: string;
}

export interface SessionNotificationState {
  status: Session["status"];
  needsAttention: boolean;
  /** Classification of the transition that caused attention */
  attentionType?: "blocked" | "turnComplete";
  /**
   * A tier-4 push went out for THIS attention episode, so the per-tick retry in
   * `dispatchAttentionPushes` stops. Reset whenever attention clears, which re-arms the
   * next episode. Absent rather than false when unset.
   */
  phonePushed?: boolean;
  /** A turn-end alert held while the session waits on its own background script (`core/turn-hold.ts`). */
  held?: HeldAlert;
  tmuxSession?: string;
  tmuxWindow?: number;
  tmuxPane?: string;
  windowName?: string;
  lastTransition?: number;
}

/** A pane's held turn-end alert. */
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
  waiting: number;
  ready: number;
}

export interface TransitionEvent {
  sessionKey: string;
  previousStatus: string;
  currentStatus: string;
  classification: "blocked" | "turnComplete" | "none";
  session: Session;
}

// --- Web Push (Tier 4) types ---

/** Where the most recent input on a session came from — the push-routing decision. */
export type InputSource = { source: "tui" } | { source: "portkey"; deviceId?: string };

/** A device's push subscription as persisted in push-subscriptions.json. */
export interface StoredSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** What the service worker renders — non-sensitive label + state only. */
export interface PushPayload {
  title: string;
  body: string;
  sessionId: string;
}

/** Test seam for RFC 8291 encryption: the §5 vector fixes salt + sender keypair. */
export interface EncryptSeams {
  salt?: Uint8Array<ArrayBuffer>; // 16 bytes
  senderKeys?: CryptoKeyPair; // ECDH P-256 — the "ephemeral" application-server pair
}

// --- Repo discovery types ---

export interface WizardRepo {
  name: string; // base repo name (last path component; worktrees inherit their base's name)
  path: string; // absolute repo/worktree path
  currentBranch: string; // checked-out branch
  isWorktree?: boolean; // true = a linked worktree row nested under its base repo
  isLastWorktree?: boolean; // true = last worktree child of its base (tree connector)
  hasSession?: boolean; // true = base repo has an active/recent session (sorts to top)
  worktreeCount?: number; // linked worktrees under this base (from git worktree list); drives the collapsed-row badge
  head?: string; // worktree rows: checked-out commit sha
  committedAt?: number; // worktree rows: that commit's time (epoch ms)
}

/** The three configurable tmux bindings, resolved (defaults filled) by `tmuxKeys()`. */
export interface TmuxKeys {
  next: string;
  sidebarFocus: string;
  sidebarToggle: string;
}

/**
 * What a machine does in a claude0 deployment: "local" holds both roles on one
 * machine (the default), "host" owns tmux/sessions/daemon/bridge/inbox, "client"
 * is the human-facing terminal attaching to a remote host.
 */
export type DeploymentRole = "local" | "host" | "client";

export interface Config {
  $schema?: string;
  schemaVersion: 1;
  /** Absent ⇒ role inferred at point of use (resolveRole); set explicitly to pin it */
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
    /** Chord that pastes the Mac clipboard image into the remote Claude pane (client role); absent ⇒ "cmd+shift+v" */
    imagePasteKey?: string;
  };
  ui: {
    statusMonitor: boolean;
    windowPrefix: boolean;
    /** Repo-name → short display name on tmux windows/sidebar (e.g. {"claude0":"c0"}) */
    repoAbbreviations?: Record<string, string>;
    /** Skills pinned in portkey's composer-button menu, first = nearest the thumb; absent ⇒ DEFAULT_CONFIG's */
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

// --- Hook event log + transcript types ---

/**
 * Raw Claude Code hook payload, verbatim (snake_case). One JSON object per line
 * in `events/<session_id>.jsonl`, read through `parseHookEvent` (core/claude-formats.ts).
 * `event-status.test.ts` parses the committed fixtures (`hooks/*.json`) with it and
 * feeds them straight to `deriveStatus`, so this IS the on-disk shape — no normalization layer.
 * Re-exported from `core/event-status.ts` to satisfy the test import path.
 * Unknown keys are tolerated (forward-compat across claude versions).
 */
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
  // On every event Claude Code sends, but no reader needs them, so parseHookEvent doesn't require them.
  transcript_path?: string; // absolute path to the JSONL transcript
  cwd?: string;
  permission_mode?: string;
  effort?: { level: string };
  tool_name?: string; // PreToolUse / PostToolUse
  tool_input?: ToolInput; // PreToolUse (AskUserQuestion → { questions: [...] }); a reader names the tool's shape
  tool_use_id?: string;
  agent_id?: string; // set when a subagent fired the hook (it logs under the parent's session_id)
  context_window?: { context_window_size?: number }; // tool, Stop and SubagentStop events
  notification_type?: "permission_prompt" | "idle_prompt";
  message?: string; // Notification
  prompt?: string; // UserPromptSubmit — the submitted prompt text
  prompt_id?: string; // UserPromptSubmit — unique per-turn identity
  logged_at?: number; // epoch seconds, stamped by event.sh when it logged the line (no hook payload carries a time)
}

// --- What Claude Code writes -----------------------------------------------------------
// Files Claude Code writes and claude0 only reads. Each format is read through one parser in
// `core/claude-formats.ts` (`parseRecord(line)`), which checks only that the line is an object
// with the fields every line carries, so every other field is optional and only the fields
// claude0 reads are listed. Value types come from real transcripts (Claude Code 2.1.3xx).

/**
 * A block of a transcript message's `content`, as Claude Code writes it (claude0's own form is
 * `TranscriptBlock`). Other block types exist and are skipped. Each field is declared on every
 * block and its comment says which block type carries it today: readers read a field without
 * checking the block's type first, so a field Claude Code moves to another block type is still read.
 */
export interface RecordBlock {
  type: "text" | "thinking" | "tool_use" | "tool_result" | "image" | "tool_reference" | (string & {});
  /** text blocks. */
  text?: string;
  /** thinking blocks. */
  thinking?: string;
  /** tool_use blocks. */
  id?: string;
  /** tool_use blocks. */
  name?: string;
  /** tool_use blocks. */
  input?: ToolInput;
  /** tool_result blocks. */
  tool_use_id?: string;
  /** tool_result blocks. */
  content?: string | RecordBlock[];
  /** tool_result blocks. */
  is_error?: boolean;
  /** image blocks. */
  source?: { type?: string; media_type?: string; data?: string };
}

/** A message's `content`: plain text, or blocks. */
export type RecordContent = string | RecordBlock[];

/** What a tool call returned, beside its `tool_result` block: a string or list for some tools, an object for most. */
export type ToolUseResult =
  | string
  | unknown[]
  | {
      gitOperation?: { pr?: { number?: number; url?: string; action?: string } };
      timeoutMs?: number; // Monitor
      workflowName?: string; // Workflow
    };

/**
 * One line of a session transcript (`~/.claude/projects/<dir>/<id>.jsonl`). Other types
 * (mode, ai-title, pr-link, …) exist. Each field is declared on every record and its comment
 * says which record types carry it today: readers keep reading a field without checking the
 * record's type first, so a field Claude Code moves to another record type is still read.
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
  userType?: string;
  /** What started the session ("cli", "t3-code", …). */
  entrypoint?: string;
  /** user, assistant and api-request-blob records (Claude Code's copy of an API request: replays messages already logged, untimestamped); `usage` only on assistant. */
  message?: {
    role?: string;
    content?: RecordContent;
    usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  };
  /** user: the summary record Claude writes after a compaction. */
  isCompactSummary?: boolean;
  /** user. */
  turnPosition?: { turnIndex?: number; promptIndex?: number };
  /** user: what started the turn this record opens ("human", "peer", "task_notification", "sdk"). */
  turnOrigin?: string;
  /** user. */
  origin?: { kind?: string };
  /** user: the prompt a turn's records share (a hook event's `prompt_id`). */
  promptId?: string;
  /** user: when the sender sent it, on a message delivered from the input queue. */
  sentAtMs?: number;
  /** user. */
  toolUseResult?: ToolUseResult;
  /** assistant. */
  isApiErrorMessage?: boolean;
  /** assistant, on a record a fork copied from its parent: the session whose request produced it. */
  requestSessionId?: string;
  /** system. */
  subtype?: string;
  /** system and queue-operation. */
  content?: string;
  /** system, on a `compact_boundary` (whose `parentUuid` is null): the pre-compaction tip. */
  logicalParentUuid?: string;
  /** system, on a `compact_boundary`. */
  compactMetadata?: { trigger?: string; preTokens?: number; postTokens?: number };
  /** attachment; a queued prompt's may carry its own time and origin. */
  attachment?: {
    type?: string;
    prompt?: RecordContent;
    commandMode?: string;
    timestamp?: string;
    origin?: { kind?: string };
    /** A hook's output (`hook_success`): which event, and what it printed. */
    hookEvent?: string;
    stdout?: string;
    content?: string;
  };
  /** queue-operation. */
  operation?: "enqueue" | "dequeue" | "remove" | "popAll";
  /** last-prompt. */
  lastPrompt?: string;
}

/** `~/.claude/sessions/<pid>.json`: a running Claude process's session, status and messaging address. */
export interface NativeSessionFile {
  pid?: number;
  sessionId?: string;
  cwd?: string;
  /** "bg" is a parked job (`parkedJobSessions`). */
  kind?: "interactive" | "bg";
  /** Read by `mapStatus`. */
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

/** `subagents/agent-<id>.meta.json` beside a session's transcript (and a workflow run's agents), written once at spawn. */
export interface SubagentMeta {
  agentType?: string;
  description?: string;
  spawnDepth?: number;
  workflowPhase?: string;
}

/** `~/.claude/plugins/installed_plugins.json`: plugin id → its installs. */
export interface InstalledPlugins {
  plugins?: Record<string, { installPath?: string }[]>;
}

/** A plugin's `.claude-plugin/plugin.json`. */
export interface PluginManifest {
  name?: string;
  skills?: string | string[];
}

/** A hook command in Claude Code's settings.json, `hooks.<event>[].hooks[]`. */
export interface SettingsHook {
  type?: string;
  command?: string;
  timeout?: number;
}

/** One `hooks.<event>[]` entry in Claude Code's settings.json. */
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
 * The fields of a tool call the phone's chips read, as the bridge ships them: `slimToolUse`
 * (core/session-api.ts) copies exactly these (`TOOL_ARG_FIELDS`), and only when they hold a string.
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
/** A slimmed tool_use's input: its `ToolArgs`, plus a SendMessage's `message` shipped whole. */
export type SlimToolInput = ToolArgs & { message?: string };
/**
 * A tool call's arguments as Claude Code logs them (a transcript `tool_use` before slimming, a
 * hook's `tool_input`, the approval card's input): any tool's shape, an MCP tool's included, so
 * every field is checked with `typeof` before use. Naming the `ToolArgs` keys keeps a raw turn
 * from passing as a `SlimTurn` (`_RAW_TURN_IS_NOT_SLIM`, core/session-api.ts).
 */
export type ToolInput = { [K in ToolArgField]?: unknown } & { [key: string]: unknown };

/**
 * A single block inside a transcript turn's `message.content[]`. Re-exported from
 * `core/transcript.ts` (the test imports it from "./transcript").
 */
export type TranscriptBlock<Input = ToolInput> =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  // `result` is attached by the bridge's payload slimming (the tool_result block itself is
  // dropped): outcome + a capped first line + line count, so a chip can say ✓/✗ and show
  // what came back without shipping the (often huge) full output. `qa` is the slimming's
  // parse of an answered AskUserQuestion's result — question/answer pairs the thread
  // renders as a conversation exchange instead of an opaque chip.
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
  // Byte-free marker: the source's base64 image data is dropped at parse time so it never
  // bloats the transcript payload. `ref` ("<record uuid>/<block index>") is where the bytes
  // sit in the JSONL — the bridge's image route reads them back on demand.
  | { type: "image"; ref?: string };

export interface QuestionAnswer {
  q: string; // the question asked (capped)
  a: string; // the answer the user picked (or typed, for "Other")
}

export interface ToolResultSummary {
  ok: boolean; // !is_error
  head: string; // first non-empty line of the result text, capped
  lines: number; // total non-empty lines in the result text
}

/**
 * One conversational turn. Field is `content` (NOT `blocks`) — the contract test
 * requires `t.content`. A string-valued `message.content` becomes one text block.
 */
/** A compaction as the summary turn carries it. Every field is optional: older transcripts
 *  have no `compactMetadata`, and an auto-compaction has no command. */
export interface CompactInfo {
  trigger?: "manual" | "auto";
  preTokens?: number;
  postTokens?: number;
  command?: string; // "/compact" or "/compact <instructions>"
}

export interface TranscriptTurn<Input = ToolInput> {
  role: "user" | "assistant";
  content: TranscriptBlock<Input>[];
  // The record's `timestamp` (ISO), when the JSONL carries one. Drives the thread's time
  // gap labels and the elapsed timer on the running tool.
  at?: string;
  // Set on the post-compaction summary record (`isCompactSummary` in the JSONL). Claude
  // Code writes the summary as a `user` turn whose content is the whole summary; this flag
  // lets the UI render it as a "continued from compacted summary" divider instead of a giant
  // user bubble, making it clear the branch originated from a compact.
  compactSummary?: boolean;
  // On the summary turn: the compaction it closes, from the boundary record's
  // `compactMetadata`, plus the `/compact` that asked for it (folded into this turn —
  // Claude Code writes it after the summary, and a queued one before it as well).
  compact?: CompactInfo;
  // Set on a message consumed from Claude Code's input queue MID-turn (a `queued_command`
  // attachment record — it never becomes a `user` record), and on a delivery the queue
  // wrote as an `isMeta` user record. It ran like any prompt, but Claude's /rewind picker
  // does not list it as a checkpoint, so rewind-count walks must skip queued turns or
  // every earlier prompt's upCount shifts by one.
  queued?: boolean;
  // Set on an executed slash command (`<command-name>` runner record): the typed command
  // ("/pr-triage args"), shown as a normal user message — the terminal echoes commands as
  // your prompt line. `content` is empty, so it is never a rewind checkpoint.
  command?: string;
  // Set on a `!` bash passthrough (`<bash-input>` record), with the adjacent output
  // record's stdout/stderr folded in by the parser. `content` is empty. Unlike slash
  // command turns, bash turns ARE rewind checkpoints — Claude's own /rewind picker
  // lists them (verified live), so prompt-counting walks must include them.
  bash?: { command: string; stdout: string; stderr: string };
  // Set on a Claude-teams mailbox delivery: the harness injects a teammate session's
  // message into this transcript as a `user` record ("Another Claude session sent a
  // message:" + one or more `<teammate-message>` blocks), or another top-level session's
  // `<cross-session-message>` (`id` is its `from-name`). Not typed by the user — the
  // UI renders teammate rows, not a user bubble. One entry per block; `summary` is the
  // tag's summary attribute, else the payload JSON's `summary` field, else "" (a bare
  // idle ping); `color` is the harness-assigned teammate color name, verbatim.
  // `content` is empty. A turn-end delivery (non-meta `user` record) is a real user-role
  // API message that starts a turn, so rewind-count walks treat it like a typed prompt;
  // the queue-consumed carriers also set `queued` and are skipped.
  teammate?: Array<{ id: string; color?: string; summary: string; body: string }>;
  // A background task finished at turn end and Claude started a turn of its own: the
  // notification's summary. Its text stays dropped; the marker is where that turn begins.
  taskNotice?: string;
  // On a `taskNotice`: the notification's `<status>` was `failed` (a command's non-zero exit,
  // an agent that didn't finish) or `stopped` (a command cut off when its session ended), so
  // the phone keeps it in view instead of folding it.
  taskFailed?: true;
  // Claude Code's number for the turn this record starts (`turnPosition.turnIndex`), on
  // the records that start one: a typed prompt, a background notice, a peer message, a
  // compaction summary (which keeps the turn it continues). Several notices delivered
  // together start one turn; the parser copies the label from the batch's last record onto
  // the rest. Absent on transcripts older than the field.
  turnIndex?: number;
}

type OptionalKeys<T> = {
  [K in keyof T]-?: string extends K ? never : number extends K ? never : Record<never, never> extends Pick<T, K> ? K : never;
}[keyof T];

/**
 * A shared file's value as its writer builds it: every optional key must still be written,
 * as `undefined` when absent (`JSON.stringify` drops it), so a writer that stops writing a key
 * fails the typecheck. Readers keep `T`. Not `Required<T>`: its `-?` strips the `undefined`.
 */
export type Written<T> = T extends object
  ? { [K in Exclude<keyof T, OptionalKeys<T>>]: T[K] } & { [K in OptionalKeys<T>]: T[K] | undefined }
  : T;

/**
 * The on-disk `pending/<sessionId>.json` marker, as written by a blocking PreToolUse hook
 * (`pretooluse.sh` for an approval, `claude0 question-hook` for a held AskUserQuestion) and
 * parsed by every reader that has to decide which answer channel to use.
 *
 * `pid` is the holding hook's own process id — readers probe it to tell a live hold from
 * one orphaned by a killed hook. It is optional because a marker written by a hook
 * installed before the pid stamp carries no liveness info and must stay trusted.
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

/** A tool awaiting approval, surfaced from the blocking PreToolUse hook. */
export interface PendingApproval {
  sessionId: string;
  ts: number;
  tool: string;
  tool_use_id: string;
  input: ToolInput | undefined;
  /** Absent ⇒ approval (back-compat with in-flight files). "question" records are a
   * held AskUserQuestion intercept and are filtered out of the approvals list. */
  kind?: "approval" | "question";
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
  /** Bash: the command string */
  command?: string;
  /** Bash: intent description */
  description?: string;
  /** file path (Read/Edit/Write/etc.) */
  filePath?: string;
  /** Edit: text being replaced */
  oldString?: string;
  /** Edit: replacement text */
  newString?: string;
  /** Write: file content (truncated to 500 chars) */
  content?: string;
  /** Glob/Grep: search pattern */
  pattern?: string;
  /** AskUserQuestion: the first question (display consumers — preview, status bar). */
  question?: PendingQuestion;
  /** AskUserQuestion: every question in the prompt (a prompt may carry several). */
  questions?: PendingQuestion[];
  /**
   * A call in WAITS_ON_USER: when its PreToolUse was logged, epoch ms (hook-log sourced
   * calls only). Portkey leaves the open wait out of the live timer from here.
   */
  waitingSince?: number;
}

/** A turn as the bridge ships it (`slimTurns`, core/session-api.ts): tool inputs slimmed to strings. */
export type SlimTurn = TranscriptTurn<SlimToolInput>;

export interface SessionTranscript {
  turns: SlimTurn[];
  lastAssistant?: string;
  pendingTool?: PendingToolCall;
  /** First question of an open AskUserQuestion (single-question display path). */
  openQuestion?: PendingQuestion;
  /** Every question of an open AskUserQuestion (drives the multi-question answer UI). */
  openQuestions?: PendingQuestion[];
  usage?: ContextUsage;
  /**
   * The session's working directory (newest record's `cwd`). Display-only on the phone:
   * chips strip it so an absolute worktree path reads as the repo-relative one the
   * terminal shows. Tap targets keep the absolute path.
   */
  cwd?: string;
  /** Subagents this session fanned out to (sourced from the `subagents/` dir); omitted when none. */
  subagents?: SubagentSummary[];
  /**
   * Background scripts the session launched and is still waiting on (`run_in_background`
   * Bash whose `<task-notification>` hasn't arrived). The turn genuinely ends during such
   * a wait, so without this the session just reads "ready" while e.g. a pr-triage Codex
   * wait runs for tens of minutes. Omitted when none.
   */
  pendingScripts?: BackgroundTask[];
  /** Workflows that ended (completed or stopped), newest first, with their outcome. Omitted when none. */
  endedWorkflows?: BackgroundTask[];
  /**
   * Messages sitting in Claude Code's input queue — sent while the session was mid-turn
   * and not yet consumed. The phone renders these as dim "queued" bubbles: they are not
   * turns yet (no transcript record beyond the queue op), but without them a second
   * consecutive send is simply invisible until Claude picks it up. Omitted when empty.
   */
  queuedPending?: string[];
  /**
   * ISO instant of the newest real typed prompt — the phone's boundary between subagents
   * that finished "since you last asked" (fresh reports, shown) and older ones (collapsed).
   */
  lastPromptAt?: string;
  /**
   * Opaque revision of the transcript (`combinedRev`) — bumps on ANY JSONL write (append OR
   * rewind's new branch) and when the live process changes (a resume). The phone snapshots it at rewind time and clears its
   * optimistic (truncated + prefilled) view once `rev` changes, i.e. once the resend lands.
   */
  rev?: string;
}

/**
 * One `Agent`/`Task` subagent the phone can drill into. Sourced from the session's
 * `subagents/agent-<agentId>.meta.json` + the agent's own jsonl. `spawnDepth` is present
 * on only ~43% of agents (a cheap indent when we have it) — hence optional.
 */
export interface SubagentSummary {
  agentId: string;
  agentType: string;
  description: string;
  /** `stopped`: the user interrupted it, or (phone-side only) its session's process is gone. */
  status: "done" | "running" | "stopped";
  spawnDepth?: number;
  /** When a done or stopped agent's jsonl last grew (its end, as mtime ISO). */
  finishedAt?: string;
  /** When a running agent started: its meta file is written once, at spawn (mtime ISO). */
  startedAt?: string;
}

/** Tokens in context, for the dock readout and a compaction in flight (over `contextWindow`). */
export interface ContextUsage {
  tokens: number; // input + cache_creation + cache_read of the last assistant turn; a newer compaction's postTokens
}

/** The Claude pane's rendered statusline + permission-mode line, scraped from capture. */
export interface PaneStatusline {
  statusline?: string; // the user's custom statusline text (tokens • branch • model (effort))
  mode?: string; // e.g. "⏵⏵ auto mode on", "⏸ plan mode on"
  model?: string; // current model as an arg key (opus/sonnet/…), parsed from the statusline
  effort?: string; // current reasoning effort (low/…/ultracode), when the statusline renders it
}

/**
 * What the pane's input box holds for the phone to see: a draft's text ("" for none), Claude's
 * stash, whether the text sits on a shell-mode prompt (portkey's "use" puts it in bash mode),
 * and whether it is `macOnly` — the phone can't send it and have prepareInput cut it.
 */
export type MacDraft = { text: string; stashed: boolean; shell: boolean; macOnly: boolean };

/** A Claude Code dialog scraped off the pane: prose above its options, the options, and the cursor's option index (-1 when no option is selected). `clipped`: its top is off the pane (a permission prompt taller than it). */
export type PaneDialog = { text: string[]; options: string[]; cursor: number; hint?: string; clipped?: true };

export type BackgroundTaskKind = "script" | "agent" | "workflow";

export type BackgroundTaskStatus = "pending" | "completed" | "killed";

export interface BackgroundTask {
  /** Harness task id (`b7cxqdaxr` for Bash, hex agentId for Agent); a Workflow launch without one isn't counted. */
  taskId?: string;
  /** The launching tool_use — or the task id for a user `!` command, which has none. */
  toolUseId: string;
  kind: BackgroundTaskKind;
  /** Bash command / Agent description, capped for display. */
  label: string;
  status: BackgroundTaskStatus;
  launchedAt?: string;
  /** The task's output file (from the Bash launch confirmation) — the liveness probe target. */
  outputPath?: string;
  /** A script that keeps running (a server, a tunnel) rather than one Claude waits on — `isServiceScript`. */
  service?: true;
  /** A Monitor's expiry (epoch ms): it is live only before this, and is never runner-probed. */
  deadline?: number;
  /** A Monitor's latest event line: the one progress signal a watch has. */
  lastEvent?: string;
  /** A workflow's run dir (`…/subagents/workflows/<runId>`), from its launch confirmation. */
  runDir?: string;
  /** A workflow's agent counts, attached per read by `withWorkflowProgress`. */
  progress?: WorkflowProgress;
  /** When a workflow ended: its completion notice, or the `TaskStop` that killed it. */
  endedAt?: string;
  /** A completed workflow's totals, from its notice's `<usage>` block. */
  outcome?: WorkflowOutcome;
}

export interface WorkflowOutcome {
  done: number;
  failed: number;
  durationMs: number;
}

export interface WorkflowProgress {
  /** Phase of the most recently started agent; absent for a script without phases. */
  phase?: string;
  /** Agents that finished. */
  done: number;
  /** When an agent last finished (epoch ms), or the run's launch while none has. */
  lastAt: number;
  /** Agents the script has asked for so far, read off Claude Code's screen (`screenTotal`); absent when the read fails. */
  total?: number;
}

/** What a session's Home row says about its background work: the one task that matters most. */
export interface BackgroundLead {
  kind: "workflow" | "wait" | "agents" | "service";
  label: string;
  /** How many agents are running, for `agents`. */
  count?: number;
  launchedAt?: string;
  progress?: WorkflowProgress;
}

export interface SessionGroup {
  id: string;
  color: string;
  label: string;
}

/** A handoff offer still open on a session's row (`pendingHandoff`). */
export type PendingHandoff = { id: string; task: string; repo: string; handback: boolean };

export type Section = "needs-you" | "running" | "parked" | "done";

export interface InboxRowMeta {
  group?: SessionGroup;
  handoff?: PendingHandoff;
  section: Section;
  /**
   * The age the row displays: effectiveSince, archivedAt for done rows, the
   * park time for parked rows, and the script handover for script-waiting
   * running rows — the anchors the sidebar ages and sorts those rows by, so the
   * two surfaces show the same number.
   */
  since: number;
  /** Wake timestamp — snoozed-and-not-yet-due rows only. */
  wakeAt?: number;
  /** Block note — blocked rows only (may be empty). */
  note?: string;
  /** The ⏰ woke mark (`showsWokeMark`). */
  woken?: boolean;
}

// --- What the bridge sends portkey -----------------------------------------------------
// server.ts builds its responses as these types and portkey's JS reads them through JSDoc
// (docs/portkey.md § Typed bridge responses), so a field renamed or dropped on one side
// fails the typecheck on the other.

/** One row of `GET /sessions` and of the stream's `sessions` push. */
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
  /** A turn end whose ⚡ the monitor holds while the session waits on its own script. The bridge omits it when false; the phone sets false when it clears one. */
  held?: boolean;
  messageCount: number;
  summary: string;
  /** `inbox-snapshot`: a store-known row outside discovery's window, carrying only enough to open it. */
  statusSource?: Session["statusSource"] | "inbox-snapshot";
  /** ISO. */
  modified: string;
  /** ISO: the last conversational turn, else `modified`. */
  lastTurn: string;
  /** Live sessions only: the tmux pane, which outlives a /clear or /compact's new session id. */
  paneId?: string;
  /** Archived sessions only. */
  restorable?: RestoreState;
  /** Background scripts still awaited (live sessions only); omitted when none. */
  pendingScripts?: number;
  background?: BackgroundLead;
  /** Present on rows the inbox store files into a section; absent rows never render on Home. */
  inbox?: InboxRowMeta;
}

/** A changed-files tier: the work not yet committed, committed but not pushed, or pushed on the branch. */
export type TierKey = "uncommitted" | "unpushed" | "pushed";

/** Which field a query matched, for the "why did this row show up" line in both UIs. */
export type MatchField = "summary" | "firstPrompt" | "name" | "branch" | "repo" | "content";

/** One row of `GET /history`: a session from the windowless archive, live or not. */
export interface HistoryRow {
  id: string;
  repo: string;
  branch: string;
  name: string;
  summary: string;
  firstPrompt: string;
  lastAssistant?: string;
  /** ISO. */
  modified: string;
  /** Has a live pane to switch to. */
  isActive: boolean;
  /** Searches only: which field the query matched, and the text around the hit. */
  matchField?: MatchField;
  matchSnippet?: string;
  /** Archived rows only. */
  restorable?: RestoreState;
}

export interface SessionsPayload {
  sessions: SessionRow[];
  /** The daemon's inbox snapshot is older than 10s or absent. */
  inboxStale: boolean;
}

/** The approval card: a pending approval, plus the parsed wake of a `snooze-self` command. */
export type ApprovalCard = PendingApproval & { snooze?: { until: number; reason: string } };

/** `GET /sessions/:id/transcript` in full, and the stream's transcript snapshot. */
export interface TranscriptPayload extends SessionTranscript, PaneStatusline {
  approval: ApprovalCard | null;
  dialog: PaneDialog | null;
  macDraft: MacDraft | null;
  /** Shipped only while a compaction runs; omitted means cleared. */
  compacting?: true;
  compactingSince?: string;
  /** Claude Code's `autoCompactWindow` setting (tokens), ticked on a compaction's context bar. */
  autoCompactWindow?: number;
  /** The session's context window (tokens) — the dock's and the compaction card's denominator; omitted when unknown. */
  contextWindow?: number;
  /** A `?tail=` cut: the newest turns only, and no `rev`. */
  partial?: true;
}

/**
 * What moves without the transcript file changing: the pane's screen, the hook state, the
 * background scripts and Claude Code's settings. Both transcript answers carry it whole, and an
 * omitted field means cleared.
 */
export type TranscriptLive = PaneStatusline &
  Pick<
    TranscriptPayload,
    | "pendingTool"
    | "openQuestion"
    | "openQuestions"
    | "pendingScripts"
    | "approval"
    | "dialog"
    | "macDraft"
    | "compacting"
    | "compactingSince"
    | "autoCompactWindow"
    | "contextWindow"
  >;

/** A `?rev=` GET whose transcript hasn't changed: only the live fields, merged over the held copy. */
export type TranscriptUnchanged = { unchanged: true; rev: string; subagents: SubagentSummary[] } & TranscriptLive;

/** The turns after `fromIndex` of the revision `baseRev`, which the client holds. */
export interface TranscriptAppendCut {
  baseRev: string;
  fromIndex: number;
  newTurns: SlimTurn[];
}

/** A `?rev=…&delta=1` GET whose rev the bridge still remembers: the payload with its turns as an append. */
export type TranscriptAppend = Omit<TranscriptPayload, "turns"> & { append: TranscriptAppendCut };

/** Every body `GET /sessions/:id/transcript` can return. */
export type TranscriptResponse = TranscriptPayload | TranscriptUnchanged | TranscriptAppend;

/** A saved report image, as `c0 image` decoded it. */
export interface ReportImage {
  width: number;
  height: number;
  /** Its media type, served as the image's Content-Type. */
  type: string;
}

/** `GET /reports/:id?images`: the saved images alone. */
export interface ReportImages {
  images: ReportImage[];
}

/** `GET /reports/:id`: the images, and the prompt and reply that carry the link while the transcript still holds them. */
export interface ReportResponse extends ReportImages {
  origin: string;
  prompt?: string;
  reply?: string;
}

/** `POST /sessions/:id/dictate` when it succeeds: the transcript, and the take's id (null when it heard nothing). */
export interface DictateResponse {
  ok: true;
  id: string | null;
  text: string;
}

/** `POST /sessions/:id/dictate` when it refuses or fails. */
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

/** One `data:` frame of the event stream as `sendEnvelope` (`bridge/stream.ts`) writes it: its type, the connection's frame number and when the body was computed, then the body. */
export type StreamFrame = { seq: number; computedAt: number } & (
  { type: "sessions"; payload: SessionsPayload } | ({ type: "transcript" } & TranscriptEvent)
);

/** The request guard's 403 (`bridge/request-guard.ts`). */
export type GuardRefusalCode = "bad-host" | "not-owner" | "cross-origin";

/**
 * What every protected route can answer besides its own codes: the guard's 403, the 400 for a
 * path or argument it can't read (`bad-args`) or a body that isn't a JSON object
 * (`bad-request`), an unhandled throw's 500, and the fixtures bridge's 404 for a route it
 * doesn't fake.
 */
export type AnyRouteRefusalCode = GuardRefusalCode | "bad-args" | "bad-request" | "internal-error" | "no-fixture";

/** What `core/session-api.ts`'s session verbs refuse with (`SendResult`); the bridge sends them as they are. */
export type SendRefusalCode =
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
  | "draft-stash-failed"
  | "clear-failed"
  | "notification-clear-failed"
  | "agent-list-focused"
  | "draft-present"
  | "draft-clear-failed"
  | "stash-cut-failed"
  | "no-input-box"
  | "no-dialog"
  | "stale-dialog"
  | "stash-occupied"
  | "still-running";

/** `answerSessionQuestion`'s codes: what `POST /sessions/:id/answer` refuses with. */
export type AnswerRefusalCode = "no-question" | "stale-question" | "bad-selection" | "no-pane" | "not-presented";

/** `clarifySessionQuestion`'s codes: what `POST /sessions/:id/clarify` refuses with. */
export type ClarifyRefusalCode = "no-question" | "stale-question" | "no-pane" | "not-presented";

/** `POST /sessions/:id/dictate`'s own codes. */
export type DictateRefusalCode = "dictation-unavailable" | "no-audio" | "transcribe-failed";

/** The codes `bridge/server.ts`'s routes answer themselves, an unmatched path's `not-found` among them. */
export type RouteRefusalCode =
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

/** Every code a bridge refusal carries, so a misspelled code fails where it is sent. */
export type RefusalCode = AnyRouteRefusalCode | SendRefusalCode | DictateRefusalCode | RouteRefusalCode;

/**
 * What a route answers when it refuses. `R` narrows the codes to one route's: a reader that
 * compares `reason` takes its route's type (`ShellRefusal`, `AnswerReply`, …), so comparing
 * against a code that route never sends fails.
 */
export interface Refusal<R extends RefusalCode = RefusalCode> {
  ok: false;
  reason: R;
}

/** The request guard's 403, on any protected route. */
export type GuardRefusal = Refusal<GuardRefusalCode>;

/** `POST /shell` when it refuses. */
export type ShellRefusal = Refusal<"busy" | AnyRouteRefusalCode>;

/** `core/handoff.ts`'s `decideHandoff` refusals: a sentence portkey shows as it is, not a code. */
export type HandoffRefusalText =
  | "This handoff is no longer pending."
  | "The handoff or project changed. Request a fresh offer."
  | "The origin is no longer open. Request a fresh offer."
  | "No tmux session is available."
  | `Review Claude’s folder trust prompt in tmux pane ${string} to continue the handoff.`
  | "Window opened. Check the new pane before retrying. Claude hasn’t registered yet."
  | "Couldn’t confirm the handoff. Check tmux before requesting a new offer.";

/**
 * What a session verb answers (`POST /sessions/new` and `POST /sessions/:id/<verb>`): `ok`,
 * a `reason` when it failed, and the fields only some verbs set. Flat rather than a union per
 * verb: portkey's `action()` posts every verb through one reader. `R` narrows `reason` for a
 * reader that compares it (`AnswerReply`, `ClarifyReply`).
 */
export interface ActionReply<R extends RefusalCode | HandoffRefusalText = RefusalCode | HandoffRefusalText> {
  ok: boolean;
  reason?: R;
  /** The session to open: `/sessions/new`, `/fork`, `/restore`, an approved `/handoff`. */
  sessionId?: string;
  /** `/message`: sent while Claude was busy and confirmed queued (`userEnqueueAfter`). */
  queued?: boolean;
  /** A held stash popped back into the box after the submit and couldn't be stashed again. */
  restashFailed?: boolean;
  /** `/snooze`: the resolved wake, so the phone toasts it without re-deriving it. */
  wakeAt?: number;
  /** `/config`: Claude's verbatim confirmation line, and whether a dialog came up for the switch. */
  line?: string;
  dialog?: boolean;
  /** A 500 before the inbox store was written: nothing changed. */
  applied?: false;
}

/**
 * What Claude did with the turn an Escape stopped (docs/pane-input.md § Interrupts). `queued`:
 * its queue held messages, so the next one is running. `kept`: the turn stays in the
 * conversation. `reverted`: nothing had been answered, so the prompt went back into the input
 * box; its record stays in the transcript, named here by its text and timestamp.
 */
export type EscapeOutcome = { outcome: "queued" | "kept" } | { outcome: "reverted"; text: string; at: string };

/** `POST /sessions/:id/interrupt`'s reply. */
export type InterruptReply = { ok: true; stopped: EscapeOutcome } | Refusal<"no-pane" | "still-running" | AnyRouteRefusalCode>;

/** `POST /sessions/:id/answer`'s reply. */
export type AnswerReply = ActionReply<AnswerRefusalCode | AnyRouteRefusalCode>;

/** `POST /sessions/:id/clarify`'s reply. */
export type ClarifyReply = ActionReply<ClarifyRefusalCode | AnyRouteRefusalCode>;

/** One row of `GET /repos`: the new-session picker and History's repo chips. */
export interface RepoEntry {
  name: string;
  path: string;
  branch: string;
  isWorktree: boolean;
  /** Rank among recently used repos (0 = newest); absent for worktrees and unused repos. */
  recent?: number;
  head?: string;
  committedAt?: number;
}

/** `GET /history`: one page of the archive, browsed or searched. */
export interface HistoryPayload {
  rows: HistoryRow[];
  /** The next page's cursor (ms): only while browsing, and only when this page filled. */
  before: number | null;
  /** The repo chips: your repos the query still matches, with their counts. */
  repos: { repo: string; count: number }[];
}

/**
 * A slash-command the bridge composer can suggest (`GET /sessions/:id/skills`). `name` is
 * stored WITHOUT the leading `/` (the UI prepends it). Sending `/${name} ` to a pane runs it;
 * the trailing space the UI adds closes Claude's own native `/` autocomplete so the submit
 * lands on the literal buffer.
 */
export interface SlashCommand {
  name: string;
  description: string;
  source: "builtin" | "plugin" | "user" | "project";
}

/** `GET /composer`: the composer button's pinned skills (config `ui.composerSkills`). */
export interface ComposerConfig {
  skills: string[];
}

/** `GET /dictation`: whether the host can transcribe (an OpenAI key is set). */
export interface DictationAvailability {
  available: boolean;
}

/** `POST /dictation/clean`: the cleaned text, or the raw one when `guarded` (the cleanup dropped words). */
export interface DictationCleanup {
  ok: true;
  text: string;
  guarded: boolean;
}

/** `POST /dictation/outcome`: the mis-hearings it learned from the sent text, for the Undo. */
export interface DictationOutcome {
  ok: true;
  learned: { heard: string; meant: string }[];
}

/** `GET /push/vapid-key`. */
export interface PushVapidKey {
  key: string;
}

/** `GET /push/subscribed`: whether the bridge still holds this device's subscription. */
export interface PushSubscribed {
  subscribed: boolean;
}

/** `GET /push/recent`: session id → when the bridge pushed it to this device (ms), delete-on-read. */
export interface PushRecent {
  pushes: Record<string, number>;
}

/** One run in the shell sheet's scrollback. */
export interface ShellRun {
  command: string;
  exit: number | null; // null = killed (timeout or output cap)
  stdout: string;
  stderr: string;
  ms: number;
  truncated: boolean;
  at: number; // ms timestamp the run finished
}

/** `GET /shell`: the scrollback, oldest first. */
export interface ShellScrollback {
  runs: ShellRun[];
}

/** `POST /shell`: the run it just finished. */
export interface ShellRunReply {
  ok: true;
  run: ShellRun;
}

/** A file's `git diff --name-status` letter vs base: A(dded) / M(odified) / D(eleted) / R(enamed) / T(ype), and git's rarer C, U, X, B. */
export type GitFileStatus = "A" | "M" | "D" | "R" | "T" | "C" | "U" | "X" | "B";

export interface FileDiff {
  branch: string;
  base: string; // default-branch name diffed against ("" when falling back to HEAD/empty)
  status?: GitFileStatus; // A / M / D / R vs base. Absent when empty.
  orig?: string; // for a rename (status R), the OLD path — the view says "renamed from …"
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
  orig?: string; // for a rename (status R), the OLD path — lets the diff view render the true rename
  add: number;
  del: number;
  binary: boolean;
  untracked?: true; // not in git at all: on the default branch the phone card counts these apart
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

/** `GET /sessions/:id/changes`: what the branch changed vs its base, and the same work split by how far it travelled. */
export interface BranchChanges {
  root: string;
  branch: string;
  base: string;
  files: ChangedFile[];
  tiers?: ChangeTier[];
  pushed?: boolean;
  unpushedCount?: number;
}

export type PullRequestInfo =
  /** Nothing to link, or nothing known: detached HEAD, default branch, no/unsupported remote, or
   *  gh failed — `unknown` marks that last case, where a PR may exist. */
  | { state: "none"; unknown?: true }
  /** Branch exists only locally — there is no remote ref to open a PR against yet. */
  | { state: "local-only"; branch: string }
  /** Pushed, but no PR yet — `compareUrl` opens GitHub's "open a pull request" form. */
  | { state: "no-pr"; branch: string; compareUrl: string }
  | {
      state: "open" | "draft" | "merged" | "closed";
      branch: string;
      number: number;
      title: string;
      url: string;
      /** GitHub's review decision, when it has one: APPROVED / CHANGES_REQUESTED / … */
      reviewDecision?: string;
      /** A check on the head commit failed (a cancelled run doesn't count — superseded runs cancel). */
      failing: boolean;
      /** The PR's own LOC delta — the merge-base diff GitHub shows, not the local worktree's. */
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
  failing: boolean;
  changesRequested: boolean;
  /** The PR of the checkout the changes card measures. */
  here: boolean;
}

/** `GET /sessions/:id/pr`. */
export interface SessionPrs {
  /** The session's own repo (`owner/repo`), "" when unknown — the client names other repos. */
  repo: string;
  /** The measured checkout's branch state: carries `no-pr` / `local-only` for the files list. */
  branch: PullRequestInfo;
  /** The measured checkout's PR first, then open/draft, then merged/closed, each newest first. */
  prs: SessionPr[];
  /** False when a lookup failed (gh offline, auth): an open PR may be missing, so "all merged" can't be said. */
  complete: boolean;
}

// --- What portkey sends the bridge -----------------------------------------------------
// Every JSON body the phone POSTs. Portkey builds each as its type and server.ts reads it as
// `Untrusted<X>`, narrowing each field with a runtime check before use (docs/portkey.md
// § Typed bridge requests), so a field renamed on one side fails the typecheck on the other.

type AllKeys<T> = T extends unknown ? keyof T : never;

/**
 * A request body as the bridge parses it: the keys of `T` (of every member, for a union),
 * each value unchecked network input until a `typeof` or guard narrows it.
 */
export type Untrusted<T> = { [K in AllKeys<T>]?: unknown };

/** `POST /push/subscribe`: this device's Web Push subscription, `keys` as `PushSubscription.toJSON()` gives them. */
export interface PushSubscribeRequest {
  deviceId: string;
  subscription: { endpoint: string; keys?: { p256dh?: string; auth?: string } };
}

/** `POST /shell`: one command line to run on the host. */
export interface ShellRequest {
  command: string;
}

/** `POST /sessions/new`: the repo to launch Claude in. The phone mints `sessionId` so a launch whose response was lost is still found by it. */
export interface NewSessionRequest {
  path: string;
  name: string;
  sessionId?: string;
}

/** `POST /stream/open`: the one session this device has open (`null` = none), the transcript revision it holds, and whether the user opened it (`handover`). */
export interface StreamOpenRequest {
  sessionId: string | null;
  rev: string | null;
  handover?: true;
}

/** `POST /net/trace`: the phone's queued failures and timed waits (shared/net-trace.js), logged as they are; the bridge reads only `kind`. */
export type NetTraceRequest = Record<string, unknown>[];

/** The screen portkey shows on top (`screenOnTop` in bridge/public/state.js, which App renders). */
export type ClientScreen = "session" | "shell" | "new-session" | "history" | "home";

/** One uncaught error (`error`) or unhandled promise rejection (`rejection`) on the phone (bridge/public/crash.js). */
export interface ClientError {
  kind: "error" | "rejection";
  /** When it was thrown (ISO); the journal line's own time is when it reached the bridge. */
  at: string;
  /** `Name: message` for an Error, else the thrown value as text. */
  message: string;
  stack?: string;
  /** `path:line:col` from the window error event; absent for a rejection. */
  source?: string;
  /** The screen on top when it was thrown (App's precedence). */
  screen: ClientScreen;
  /** The shell build the page runs (ADR 38). */
  build: string;
}

/** `POST /client/errors`: the errors the phone queued, each logged as one `client-error:` line (docs/portkey.md § Client errors). */
export interface ClientErrorRequest {
  errors: ClientError[];
}

/** The stream's 15 s `ping` frame: whether the host's debug.log exists, so the phone sends its caught errors (§ Caught errors). */
export interface StreamPing {
  trace: boolean;
}

/** An error one of portkey's own catches swallowed on purpose (bridge/public/trace.js, docs/portkey.md § Caught errors). */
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

/** `POST /client/caught`: caught errors, each written to debug.log while it exists. */
export interface CaughtErrorRequest {
  errors: CaughtError[];
}

/** A dictation inserted into a draft: as heard, and as it ended up when the message was sent. */
export interface DictatedText {
  id?: string | null;
  raw: string;
  final: string;
}

/** `POST /dictation/outcome`: what dictation inserted vs the message finally sent. */
export interface DictationOutcomeRequest {
  sessionId: string;
  dictations: DictatedText[];
  sent: string;
}

/** `POST /dictation/clean`: the take to clean up, by the id `dictate` returned. */
export interface DictationCleanRequest {
  id: string;
}

/** `POST /dictation/forget`: learned mis-hearings to drop again (the Undo on the "Learned" notice). */
export interface DictationForgetRequest {
  pairs: DictationOutcome["learned"];
}

/** `POST /sessions/:id/handoff`: approve or decline a linked-handoff offer. */
export interface HandoffRequest {
  offerId: string;
  decision: "approve" | "decline";
}

/** `POST /sessions/:id/decision`: answer the approval card, pinned to the tool it showed. */
export interface DecisionRequest {
  decision: "allow" | "deny";
  reason?: string;
  toolUseId: string;
}

/** The dialog card's tap: an option it rendered (label-pinned), or Escape. */
export type DialogChoice = { option: number; label: string } | { dismiss: true };

/** `POST /sessions/:id/dialog`: the tap, plus the dialog lines the card showed (the bridge refuses a tap from a stale card). */
export type DialogRequest = DialogChoice & { text?: string[] };

/** `POST /sessions/:id/rewind`: rewind to before the message `upCount` prompts up, whose text must match. */
export interface RewindRequest {
  upCount: number;
  text: string;
  mode: "conversation" | "both";
}

/** `POST /sessions/:id/message` without attachments (those go as multipart form data). */
export interface MessageRequest {
  text: string;
  usedDraft?: string;
}

/** `POST /sessions/:id/answer`: one entry per question, an option index or (multi-select) sorted indices. */
export interface AnswerRequest {
  selections: (number | number[])[];
  /** The question the card rendered: a stale card must never answer the one that replaced it. */
  toolUseId: string;
}

/** `POST /sessions/:id/clarify` ("Chat about this"), pinned to the question the card showed. */
export interface ClarifyRequest {
  toolUseId: string;
}

/** A snooze preset the phone offers; core/inbox-model.ts's `WAKE_PRESETS` lists every one at runtime. */
export type WakePreset = "1h" | "4h" | "tomorrow" | "3d" | "7d";

/** `POST /sessions/:id/snooze`: the phone sends a `preset`; an agent snoozing itself sends `until` (epoch ms or ISO) and the `prompt` it resumes with. */
export interface SnoozeRequest {
  preset?: WakePreset;
  until?: number | string;
  prompt?: string;
}

/** `POST /sessions/:id/block`: the note the session is blocked on. */
export interface BlockRequest {
  note: string;
}

/** A `/model` arg the switcher offers; core/session-api.ts's `MODEL_ARGS` lists every one at runtime. */
export type ModelArg = "default" | "opus[1m]" | "fable" | "sonnet" | "haiku";
/** An `/effort` arg the switcher offers; core/session-api.ts's `EFFORT_ARGS` lists every one at runtime. */
export type EffortArg = "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";

/** `POST /sessions/:id/config`: exactly one of a model or an effort to switch to. */
export type ConfigRequest = { model: ModelArg } | { effort: EffortArg };

/** A verb with no arguments. */
type NoArgs = Record<string, never>;

/**
 * Every `POST /sessions/:id/<verb>`, with its body. The bridge's route table has exactly these
 * verbs (`SESSION_ROUTES`), each reading its own body, and portkey's `postVerb` sends the body
 * its verb names, so a verb missing or misspelled on either side fails the typecheck. The two
 * that carry files take form data: `dictate` always, `message` when it has attachments.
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
  restore: NoArgs;
  fork: NoArgs;
  interrupt: NoArgs;
  read: NoArgs;
  "clear-input": NoArgs;
}

export type SessionVerb = keyof SessionVerbBodies;

/** What a session verb answers. */
export type SessionVerbReply<V extends SessionVerb> = V extends "answer"
  ? AnswerReply
  : V extends "clarify"
    ? ClarifyReply
    : V extends "dictate"
      ? DictateResponse | DictateRefusal
      : V extends "interrupt"
        ? InterruptReply
        : ActionReply;

/**
 * Every other POST portkey waits on, with its body and its reply: portkey's `post` and the
 * bridge's `ROUTES` both take their paths from here.
 */
export interface BridgePosts {
  "/sessions/new": { body: NewSessionRequest; reply: ActionReply };
  "/stream/open": { body: StreamOpenRequest; reply: ActionReply };
  "/push/subscribe": { body: PushSubscribeRequest; reply: ActionReply };
  "/shell": { body: ShellRequest; reply: ShellRunReply | ShellRefusal };
  "/dictation/outcome": { body: DictationOutcomeRequest; reply: DictationOutcome | Refusal };
  "/dictation/forget": { body: DictationForgetRequest; reply: ActionReply };
  "/dictation/clean": { body: DictationCleanRequest; reply: DictationCleanup | Refusal };
}

/** What `GET /sessions/:id/<noun>` reads. */
export type SessionRead = "transcript" | "skills" | "changes" | "diff" | "pr";
