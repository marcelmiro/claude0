/**
 * Deterministic fixture data for the bridge UI — enabled by CLAUDE0_BRIDGE_FIXTURES.
 *
 * When set, server.ts serves these canned payloads instead of querying `core/`, so the
 * web app renders stable, representative content (every status, a markdown turn, a tool
 * chip, an open question) without any live tmux sessions. Used by `scripts/shoot.ts` to
 * screenshot the UI and by anyone testing layout/CSS headlessly. Auth + static serving
 * stay real; ONLY the data is faked.
 */

import type {
  ActionReply,
  BranchChanges,
  ComposerConfig,
  DictationAvailability,
  DictationCleanup,
  DictationOutcome,
  DictateResponse,
  FileDiff,
  HistoryPayload,
  RepoEntry,
  SessionPr,
  SessionPrs,
  ShellRun,
  ShellRunReply,
  SessionRow,
  PaneDialog,
  PendingApproval,
  SessionsPayload,
  SlashCommand,
  ShellScrollback,
  TranscriptPayload,
  SlimTurn,
} from "../types";

// Relative timestamps so the list shows natural ages (2m, 40s, 3h…) whenever it runs.
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const agoMs = (ms: number) => Date.now() - ms;

// Projected session shape — mirrors projectSession() in server.ts, plus the `inbox`
// meta computeSessionsPayload attaches (rows arrive pre-ordered by section: needs-you →
// running → parked → done, untagged rows last). Covers every status tier and every
// inbox section, incl. a woken snooze and a blocked-with-note row.
const FIXTURE_SESSIONS: SessionRow[] = [
  {
    id: "fix-auth",
    repo: "claude0",
    branch: "eng-2687-cookie-auth",
    status: "waiting",
    name: "Cookie Auth",
    label: "ENG-2687 · Cookie Auth",
    pending: "question",
    unread: true,
    messageCount: 14,
    summary: "Switch the bridge token to an HttpOnly cookie",
    statusSource: "event",
    modified: ago(2 * 60_000),
    lastTurn: ago(2 * 60_000),
    inbox: { section: "needs-you", since: agoMs(2 * 60_000) },
  },
  {
    id: "fix-dialog",
    repo: "claude0",
    branch: "main",
    status: "waiting",
    name: "Blockquote Copy",
    label: "Blockquote Copy",
    pending: "dialog",
    unread: false,
    messageCount: 32,
    summary: "Tap a blockquote to copy it as markdown",
    statusSource: "event",
    modified: ago(4 * 60_000),
    lastTurn: ago(4 * 60_000),
    inbox: { section: "needs-you", since: agoMs(4 * 60_000) },
  },
  {
    id: "fix-approval",
    repo: "claude0",
    branch: "main",
    status: "waiting",
    name: "Backfill Script",
    label: "Backfill Script",
    pending: "approval",
    unread: false,
    messageCount: 21,
    summary: "Generate the backfill SQL in batches",
    statusSource: "event",
    modified: ago(5 * 60_000),
    lastTurn: ago(5 * 60_000),
    inbox: { section: "needs-you", since: agoMs(5 * 60_000) },
  },
  {
    id: "fix-wakeups",
    repo: "claude0",
    branch: "main",
    status: "ready",
    name: "Backfill Dry Run",
    label: "Backfill Dry Run",
    pending: null,
    unread: true,
    messageCount: 18,
    summary: "Dry-run the verdicts backfill and review it",
    statusSource: "event",
    modified: ago(3 * 60_000),
    lastTurn: ago(3 * 60_000),
    inbox: { section: "needs-you", since: agoMs(3 * 60_000) },
  },
  {
    id: "fix-wakeups-long",
    repo: "claude0",
    branch: "main",
    status: "ready",
    name: "Agent Fan-out",
    label: "Agent Fan-out",
    pending: null,
    unread: true,
    messageCount: 18,
    summary: "Dry-run the verdicts backfill and review it",
    statusSource: "event",
    modified: ago(3 * 60_000),
    lastTurn: ago(3 * 60_000),
    inbox: { section: "needs-you", since: agoMs(3 * 60_000) },
  },
  {
    id: "push-retry",
    repo: "claude0",
    branch: "push-retry-backoff",
    status: "ready",
    name: "Push Retry",
    label: "Push Retry",
    pending: null,
    unread: true,
    messageCount: 6,
    summary: "Retry Web Push sends with backoff",
    statusSource: "event",
    modified: ago(9 * 60_000),
    lastTurn: ago(9 * 60_000),
    // A snooze that came due: files under needs-you with the ⏰ woke mark. A dev server it
    // left running is a service: named on the sub-line, never the ⏳ wait mark.
    pendingScripts: 1,
    background: { kind: "service", label: "Run the ink dev server on port 3000" },
    inbox: { section: "needs-you", since: agoMs(9 * 60_000), woken: true },
  },
  {
    id: "api-refactor",
    repo: "claude0",
    branch: "refactor-session-api",
    status: "running",
    name: "Session API",
    label: "Session API",
    pending: null,
    unread: false,
    messageCount: 9,
    summary: "Extract session-api helpers from sessions.ts",
    statusSource: "event",
    modified: ago(40_000),
    lastTurn: ago(40_000),
    // Mid-turn with background agents out: the sub-line counts them and names the newest.
    background: { kind: "agents", label: "Trace the cookie exchange path", count: 3 },
    inbox: { section: "running", since: agoMs(40_000) },
  },
  {
    id: "docs-pass",
    repo: "claude0",
    branch: "main",
    status: "ready",
    name: "Docs Pass",
    label: "Docs Pass",
    pending: null,
    unread: false,
    messageCount: 4,
    summary: "Tighten the README wording",
    statusSource: "event",
    modified: ago(11 * 60_000),
    lastTurn: ago(11 * 60_000),
    // Reads ready but waits on a background script → inline ⏳ after the name,
    // counted into the header's 🔄 chip; the inbox files script-waits under running.
    pendingScripts: 2,
    // Its lead task names itself on the sub-line: its stalled workflow, which outranks the
    // newer healthy one, so Home matches the sheet.
    background: {
      kind: "workflow",
      label: "migrate-fixtures",
      launchedAt: ago(48 * 60_000),
      progress: { phase: "Migrate", done: 12, lastAt: Date.now() - 20 * 60_000 },
    },
    inbox: { section: "running", since: agoMs(11 * 60_000) },
  },
  {
    id: "stripe-keys",
    repo: "throxy",
    branch: "billing-stripe",
    status: "archived",
    name: "Stripe Billing",
    label: "Stripe Billing",
    pending: null,
    unread: false,
    messageCount: 22,
    summary: "Stripe billing integration",
    statusSource: "event",
    modified: ago(4 * 3_600_000),
    lastTurn: ago(4 * 3_600_000),
    restorable: "yes",
    inbox: { section: "parked", since: agoMs(4 * 3_600_000), wakeAt: agoMs(-4 * 3_600_000) },
  },
  {
    id: "blocked-deploy",
    repo: "throxy",
    branch: "deploy-pipeline",
    status: "archived",
    name: "Deploy Pipeline",
    label: "Deploy Pipeline",
    pending: null,
    unread: false,
    messageCount: 17,
    summary: "Deploy pipeline hardening",
    statusSource: "event",
    modified: ago(26 * 3_600_000),
    lastTurn: ago(26 * 3_600_000),
    restorable: "yes",
    inbox: { section: "parked", since: agoMs(26 * 3_600_000), note: "waiting on infra access" },
  },
  {
    id: "done-usage",
    repo: "claude0",
    branch: "usage-readout",
    status: "archived",
    name: "Usage Readout",
    label: "Usage Readout",
    pending: null,
    unread: false,
    messageCount: 11,
    summary: "Token-usage readout thresholds",
    statusSource: "event",
    modified: ago(2 * 3_600_000),
    lastTurn: ago(2 * 3_600_000),
    restorable: "yes",
    inbox: { section: "done", since: agoMs(2 * 3_600_000) },
  },
  {
    id: "ingest",
    repo: "throxy",
    branch: "main",
    status: "idle",
    name: "Ingest",
    label: "Ingest",
    pending: null,
    unread: false,
    messageCount: 2,
    summary: "Batch ingest pipeline",
    statusSource: "event",
    modified: ago(3 * 3_600_000),
    lastTurn: ago(3 * 3_600_000),
  },
  {
    id: "old-thing",
    repo: "throxy",
    branch: "spike-old",
    status: "archived",
    name: "Spike",
    label: "Spike",
    pending: null,
    unread: false,
    messageCount: 1,
    summary: "Old spike, parked",
    statusSource: "event",
    modified: ago(5 * 86_400_000),
    lastTurn: ago(5 * 86_400_000),
  },
];

// Transcript shape — mirrors getTranscript() plus the approval/statusline spread the
// /transcript route adds. One of every thread block: compaction card, user + markdown
// assistant bubbles, an autocompaction mid-turn, every chip variant (edit / command / Agent / WebFetch, one of them
// failed), a run of tool-only records under one note (its step's calls), slash command,
// `!` bash turn, ⊘ interrupt line, teammate report + idle ping, image marker, a queued
// turn, and an open AskUserQuestion (question card + tags). Timestamps step back from
// now so the 5-minute time-gap labels render.
const m = 60_000;
const FIXTURE_TRANSCRIPT: TranscriptPayload = {
  turns: [
    // Filler history padding the thread past the `?tail=` cutoff (40), so the design
    // loop exercises the partial first paint (loader row, then the full fill-in). The
    // crafted showcase turns below stay inside the tail slice.
    ...Array.from({ length: 30 }, (_, i): SlimTurn[] => [
      { role: "user", content: [{ type: "text", text: `earlier question #${i + 1} about the auth flow` }] },
      {
        role: "assistant",
        content: [{ type: "text", text: `Earlier answer #${i + 1} — superseded by the work below.` }],
      },
    ]).flat(),
    {
      role: "user",
      at: ago(95 * m),
      compactSummary: true,
      compact: {
        trigger: "manual",
        preTokens: 312_000,
        postTokens: 21_000,
        command: "/compact keep the auth decisions and the open TODOs",
      },
      content: [
        {
          type: "text",
          // Claude Code's wrapper around the summary, which portkey strips (compactSummaryBody),
          // and a body long enough that the open panel scrolls under its pinned divider.
          text: [
            "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.",
            "",
            "<system-reminder>\n<tools-used-before-summary>Bash, Edit, Read</tools-used-before-summary>\n</system-reminder>",
            "Summary:",
            "1. Primary Request and Intent:",
            "   The session moved bridge auth from a bearer header to a cookie.",
            "",
            "2. Files and Code Sections:",
            ...Array.from({ length: 24 }, (_, i) => `   - \`src/auth/step-${i + 1}.ts\`: moved one check from the header to the cookie.`),
            "",
            "3. Pending Tasks:",
            "   - Gate the SSE route.",
            "   - Update the README.",
            "",
            "If you need specific details from before compaction (like exact code snippets), read the full transcript at: /tmp/fixture.jsonl",
            "Continue the conversation from where it left off without asking the user any further questions.",
            "",
            "The messages after this summary are the most recent messages from before compaction, kept verbatim.",
          ].join("\n"),
        },
      ],
    },
    {
      role: "user",
      at: ago(94 * m),
      content: [{ type: "text", text: "Can you switch the bridge token to an HttpOnly cookie?" }],
    },
    {
      role: "assistant",
      at: ago(93 * m),
      content: [
        {
          type: "text",
          text: [
            "Here's the plan:",
            "",
            "1. Exchange the token **once** via `POST /auth`",
            "2. Set an `HttpOnly` cookie so JS never touches it",
            "3. Gate every other route on the cookie",
            "",
            // Two markdown tables: one fits as a sized grid, one too wide becomes records.
            "| Route | Today | After |",
            "|---|---|---|",
            "| `GET /sessions` | bearer header | cookie |",
            "| `GET /stream` | `?token=` query param, logged by the proxy | cookie, nothing in the URL |",
            "",
            "| Storage | Who can read it | Survives reload | Verdict |",
            "|---|---|---|---|",
            "| HttpOnly cookie | the server only; JavaScript can't see it | yes | safest for a bearer token, and the browser sends it on every request |",
            "| localStorage | any script on the page, including an XSS payload | yes | trivial to use, but it leaks on the first injection |",
            "",
            "```ts",
            'res.headers.set("set-cookie", `claude0=${tok}; HttpOnly; SameSite=Strict`);',
            "```",
            "",
            "Wiring it up now. Draft for the team channel:",
            "",
            "> **Heads up:** the bridge token moves to an `HttpOnly` cookie today.",
            "> - re-login once on each phone",
            "> - nothing else changes",
          ].join("\n"),
        },
        {
          type: "tool_use",
          id: "t1",
          name: "Edit",
          input: { file_path: "/Users/throxy/dev/claude0/.claude/worktrees/eng-2687/src/bridge/server.ts" },
          result: { ok: true, head: "The file src/bridge/server.ts has been updated.", lines: 1 },
        },
      ],
    },
    // A run of tool-only records after the note above: they join its step in the Worked
    // row, one call failed.
    {
      role: "assistant",
      at: ago(92 * m),
      content: [
        {
          type: "tool_use",
          id: "t2",
          name: "Bash",
          input: { command: "bun test src/bridge 2>&1 | tail -4", description: "Run the bridge tests" },
          result: { ok: true, head: "12 pass", lines: 4 },
        },
      ],
    },
    // An autocompaction mid-turn, between two of Claude's calls: its turn number keeps it
    // inside the exchange.
    {
      role: "user",
      at: ago(91.5 * m),
      turnIndex: 7,
      compactSummary: true,
      compact: { trigger: "auto", preTokens: 467_000, postTokens: 23_000 },
      content: [
        {
          type: "text",
          text: [
            "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.",
            "",
            "Summary:",
            "1. Primary Request and Intent:",
            "   Switch the bridge token to an HttpOnly cookie.",
            "",
            "2. Current Work:",
            "   Edited src/bridge/server.ts to set the cookie; the bridge tests pass.",
            "",
            "3. Optional Next Step:",
            "   Grep for the remaining `cookieToken` readers and move each route off the bearer header, starting with `/stream`.",
            "",
            "Continue the conversation from where it left off without asking the user any further questions.",
          ].join("\n"),
        },
      ],
    },
    {
      role: "assistant",
      at: ago(91 * m),
      content: [
        {
          type: "tool_use",
          id: "t3",
          name: "Grep",
          input: { pattern: "cookieToken" },
          result: { ok: true, head: "src/bridge/server.ts:212:function cookieToken(req: Request)", lines: 3 },
        },
      ],
    },
    {
      role: "assistant",
      at: ago(90 * m),
      content: [
        {
          type: "tool_use",
          id: "t4",
          name: "Bash",
          input: { command: "bun run typecheck", description: "Type-check the bridge" },
          result: { ok: false, head: "src/bridge/server.ts(214,9): error TS2339: Property 'cookie' does not exist", lines: 2 },
        },
      ],
    },
    {
      role: "assistant",
      at: ago(89 * m),
      content: [
        {
          type: "tool_use",
          id: "t5",
          name: "Edit",
          input: { file_path: "/Users/throxy/dev/claude0/.claude/worktrees/eng-2687/src/bridge/server.ts" },
          result: { ok: true, head: "The file src/bridge/server.ts has been updated.", lines: 1 },
        },
      ],
    },
    {
      role: "assistant",
      at: ago(88 * m),
      content: [
        {
          type: "tool_use",
          id: "t6",
          name: "Agent",
          // Same description as subagent afix1 below → the chip taps into that agent.
          input: { description: "Trace the cookie exchange path", subagent_type: "Explore" },
        },
        {
          type: "tool_use",
          id: "t7",
          name: "WebFetch",
          input: { url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Set-Cookie" },
          result: { ok: true, head: "Set-Cookie: <cookie-name>=<cookie-value>; HttpOnly; SameSite=Strict", lines: 40 },
        },
      ],
    },
    // 27 minutes of silence → a time-gap label before this prompt.
    { role: "user", at: ago(60 * m), content: [{ type: "text", text: "looks good — ship it" }] },
    // Executed slash commands, with and without args: both a normal user bubble with
    // the /name as inline mono text.
    { role: "user", at: ago(59 * m), content: [], command: "/pr-triage" },
    {
      role: "user",
      at: ago(59 * m),
      content: [],
      command: "/loop keep polishing the session thread until every block type reads well on a phone",
    },
    {
      role: "assistant",
      at: ago(58 * m),
      content: [{ type: "text", text: "Shipping — wiring the cookie into the auth route now." }],
    },
    // A `!` bash passthrough (input + output records folded into one turn by the parser) →
    // peach command bubble + rail output; long stdout exercises the "+N lines" expander,
    // stderr renders as a red rail block after it. A rewind checkpoint (the assistant
    // reply below follows it), unlike the slash-command turn above.
    {
      role: "user",
      at: ago(45 * m),
      content: [],
      bash: {
        command: "git status -sb && bun test 2>&1 | tail -8",
        stdout: [
          "## eng-2687-cookie-auth...origin/eng-2687-cookie-auth",
          " M src/bridge/server.ts",
          " M src/bridge/public/app.js",
          "?? src/core/cookie-auth.ts",
          "",
          "bun test v1.3.14",
          " 12 pass",
          " 0 fail",
          " 31 expect() calls",
          "Ran 12 tests across 3 files. [412ms]",
        ].join("\n"),
        stderr: "warn: cookie secret unset — using dev fallback",
      },
    },
    {
      role: "assistant",
      at: ago(44 * m),
      content: [{ type: "text", text: "Clean tree and green tests — the deploy can go out." }],
    },
    // An answered AskUserQuestion → the qa pairs render as a question line + answer
    // bubble exchange (never an opaque chip, never swallowed into a burst).
    {
      role: "assistant",
      at: ago(42 * m),
      content: [
        {
          type: "tool_use",
          id: "t-ask1",
          name: "AskUserQuestion",
          input: { description: "Which storage should the session token use?" },
          result: { ok: true, head: "Your questions have been answered: …", lines: 1 },
          qa: [
            { q: "Which storage should the session token use?", a: "HttpOnly cookie" },
            { q: "Keep the legacy token endpoint during rollout?", a: "No — remove it now" },
          ],
        },
      ],
    },
    // Interrupt marker → dim ⊘ system line, not a bubble.
    {
      role: "user",
      at: ago(40 * m),
      content: [{ type: "text", text: "[Request interrupted by user for tool use]" }],
    },
    // Teams mailbox delivery: a report (bylined, expandable) + a bare idle ping.
    {
      role: "user",
      at: ago(35 * m),
      content: [],
      teammate: [
        {
          id: "reviewer",
          color: "green",
          summary: "Auth diff reviewed — 1 finding",
          body: "## Finding\n\n`cookieToken()` trusts the first `claude0=` pair; a second cookie of the same name would win on some proxies.",
        },
        { id: "docs", color: "blue", summary: "", body: '{"type":"idle_notification","from":"docs"}' },
      ],
    },
    // Image attachment + caption → 🖼 marker and the caption bubble.
    {
      role: "user",
      at: ago(31 * m),
      content: [{ type: "text", text: "[Image #1] this is what the login page looks like now" }, { type: "image" }],
    },
    {
      role: "assistant",
      at: ago(30 * m),
      content: [{ type: "text", text: "Looks right — the token field is gone and the cookie is set on connect." }],
    },
    // A message consumed from the input queue MID-turn (queued_command attachment, never a
    // `user` record) — renders as a normal user bubble, excluded from rewind checkpoints.
    {
      role: "user",
      at: ago(20 * m),
      queued: true,
      content: [{ type: "text", text: "also double-check the cookie's SameSite setting" }],
    },
  ],
  // Still sitting in the input queue (sent mid-turn, unconsumed) → dim "queued" bubble.
  queuedPending: ["and update the README auth section once that lands"],
  usage: { tokens: 438_000 },
  contextWindow: 1_000_000,
  // Mode + statusline exactly as the pane renders them (marker, percent, full four
  // segments) — the client does the shortening, so the fixture must carry the raw shape.
  mode: "⏵⏵ auto mode on",
  autoCompactWindow: 500_000,
  statusline: "438k/1M (44%) • marcelmiro/eng-2687-cookie-auth-session-rotation • Opus 5.5 (medium)",
  // Background work: one script wait + agents on both sides of lastPromptAt, so the
  // pill (🤖 1 ⏳ 1) and the sheet's waiting/running/fresh/earlier grouping all render.
  pendingScripts: [
    {
      toolUseId: "toolu_fixture1",
      kind: "script",
      label: "Background wait for Codex review to post",
      status: "pending",
      taskId: "bfixture1",
      launchedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    },
    // A Monitor: its latest event is its progress.
    {
      toolUseId: "toolu_fixture_mon",
      kind: "script",
      label: "Deploy of e5c1cfb to Railway",
      status: "pending",
      taskId: "bfixturemon",
      launchedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
      deadline: Date.now() + 24 * 60_000,
      lastEvent: "DEPLOYING (build 2/3)",
    },
    // A workflow mid-run: one row with its progress, never its agents.
    {
      toolUseId: "toolu_fixture_wf",
      kind: "workflow",
      label: "review-auth-changes",
      status: "pending",
      taskId: "wfixture1",
      launchedAt: new Date(Date.now() - 21 * 60_000).toISOString(),
      runDir: "/fixture/subagents/workflows/wf_fixture",
      progress: {
        phase: "Verify",
        done: 91,
        total: 165,
        get lastAt() {
          return Date.now() - 20_000;
        },
      },
    },
    // A stalled workflow: no agent finished past the stall threshold.
    {
      toolUseId: "toolu_fixture_wf_stall",
      kind: "workflow",
      label: "migrate-fixtures",
      status: "pending",
      taskId: "wfixture4",
      launchedAt: new Date(Date.now() - 48 * 60_000).toISOString(),
      runDir: "/fixture/subagents/workflows/wf_fixture_stall",
      progress: { phase: "Migrate", done: 12, lastAt: Date.now() - 20 * 60_000 },
    },
  ],
  // Ended workflows: one finished since the last prompt with failed agents, one stopped earlier.
  endedWorkflows: [
    {
      toolUseId: "toolu_fixture_wf_done",
      kind: "workflow",
      label: "judge-cookie-variants",
      status: "completed",
      taskId: "wfixture2",
      launchedAt: new Date(Date.now() - 100 * 60_000).toISOString(),
      endedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
      outcome: { done: 162, failed: 3, durationMs: 89 * 60_000 },
    },
    {
      toolUseId: "toolu_fixture_wf_stop",
      kind: "workflow",
      label: "survey-token-storage",
      status: "killed",
      taskId: "wfixture3",
      launchedAt: new Date(Date.now() - 5 * 60 * 60_000).toISOString(),
      endedAt: new Date(Date.now() - 4.5 * 60 * 60_000).toISOString(),
    },
  ],
  // Worktree cwd: chips strip this prefix so paths render repo-relative.
  cwd: "/Users/throxy/dev/claude0/.claude/worktrees/eng-2687",
  lastPromptAt: ago(31 * m), // the image prompt above — everything after it is "since your prompt"
  subagents: [
    {
      agentId: "afix1",
      agentType: "Explore",
      description: "Trace the cookie exchange path",
      status: "running",
      startedAt: new Date(Date.now() - 7 * 60_000).toISOString(),
    },
    {
      agentId: "afix2",
      agentType: "code-reviewer",
      description: "Review the auth diff",
      status: "done",
      finishedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    },
    {
      agentId: "afix3",
      agentType: "general-purpose",
      description: "Survey token storage options",
      status: "done",
      finishedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
    },
    {
      agentId: "afix4",
      agentType: "Explore",
      description: "Map current auth routes",
      status: "done",
      finishedAt: new Date(Date.now() - 4 * 60 * 60_000).toISOString(),
    },
  ],
  openQuestion: {
    question: "Which storage should the token use?",
    header: "Token storage",
    multiSelect: false,
    toolUseId: "toolu_fixture_question",
    options: [
      { label: "HttpOnly cookie", description: "Server-set; JavaScript can't read it — safest for a bearer token." },
      { label: "localStorage", description: "Trivial to use but readable by any XSS on the page." },
      {
        label: "In-memory only",
        description: "Cleared on every reload; forces re-auth each visit.",
        preview: "store.set(token)\n// gone on refresh ↻",
      },
    ],
  },
  approval: null,
  dialog: null,
  macDraft: null,
};

// The model-switch confirm Claude Code shows on a warm conversation (lab capture, 2.1.284).
const FIXTURE_DIALOG: PaneDialog = {
  text: [
    "Switch model?",
    "Your next response will be slower and use more tokens",
    "This conversation is cached for the current model. Switching to Opus 5.5 (default) means the full history gets re-read on your next message.",
  ],
  options: ["Yes, switch to Opus 5.5 (default)", "No, go back"],
  cursor: 0,
};

// A Bash approval whose command (a heredoc script) is taller than a phone screen.
const FIXTURE_APPROVAL_COMMAND = [
  "mkdir -p /tmp/backfill/sql; cat > /tmp/backfill/gen.ts <<'EOF'",
  'import { readFileSync, writeFileSync } from "node:fs";',
  "const [dir, idsFile, outDir, perFile] = process.argv.slice(2);",
  'const ids = readFileSync(idsFile, "utf8").split("\\n").filter(Boolean);',
  "const rows: unknown[] = [];",
  "let refused = 0;",
  "for (const id of ids) {",
  '  const envelope = JSON.parse(readFileSync(`${dir}/${id}.json`, "utf8"));',
  "  if (!envelope.segments) { refused++; continue; }",
  "  rows.push({ call_id: id, chars: envelope.chars, segments: envelope.segments.length });",
  "}",
  ...Array.from({ length: 30 }, (_, i) => `// batch step ${i + 1}: write part-${String(i + 1).padStart(2, "0")}.sql`),
  "console.log(`rows=${rows.length} refused=${refused}`);",
  "EOF",
  "cd /tmp/backfill && bun gen.ts transcripts ids.txt sql 5000 | tail -3; ls -la sql | tail -6",
].join("\n");
const FIXTURE_APPROVAL: PendingApproval = {
  sessionId: "fix-approval",
  ts: 0,
  tool: "Bash",
  tool_use_id: "toolu_fixture_approval",
  input: { command: FIXTURE_APPROVAL_COMMAND, description: "Generate the backfill SQL in batches" },
};

const FIXTURE_REPOS: RepoEntry[] = [
  { name: "throxy", path: "/Users/throxy/dev/throxy", branch: "main", isWorktree: false, recent: 0 },
  {
    name: "throxy",
    path: "/Users/throxy/dev/throxy/.claude/worktrees/add-tomba-as-enrichment-provider",
    branch: "marcelmiro/tf-1498-add-tomba-as-enrichment-provider",
    isWorktree: true,
    head: "3f9a1c0e5b7d2a41c8e0f6b19d2a7c4e5f3b8a10",
    committedAt: agoMs(2 * 3600_000),
  },
  {
    name: "throxy",
    path: "/Users/throxy/dev/throxy/.claude/worktrees/second-ask",
    branch: "detached",
    isWorktree: true,
    head: "9b2e4d1a7c3f5e8b0a6d2c4f1e3b5a7d9c0e2f4b",
    committedAt: agoMs(26 * 3600_000),
  },
  {
    name: "throxy",
    path: "/Users/throxy/dev/throxy/.claude/worktrees/workspace-cleanup",
    branch: "feature/workspace-context-cleanup",
    isWorktree: true,
    head: "c4e5f3b8a103f9a1c0e5b7d2a41c8e0f6b19d2a7",
    committedAt: agoMs(5 * 86400_000),
  },
  { name: "chat", path: "/Users/throxy/dev/chat", branch: "main", isWorktree: false, recent: 3 },
  { name: "claude0", path: "/Users/throxy/dev/claude0", branch: "main", isWorktree: false, recent: 1 },
  { name: "customeros", path: "/Users/throxy/dev/customeros", branch: "main", isWorktree: false, recent: 2 },
  {
    name: "customeros",
    path: "/Users/throxy/dev/customeros/.claude/worktrees/ticket-output-piping",
    branch: "ticket-output-piping",
    isWorktree: true,
    head: "e0f6b19d2a7c4e5f3b8a103f9a1c0e5b7d2a41c8",
    committedAt: agoMs(3 * 86400_000),
  },
  { name: "falcon", path: "/Users/throxy/dev/falcon", branch: "feat/client-channel-drafts", isWorktree: false },
  { name: "ink", path: "/Users/throxy/dev/ink", branch: "main", isWorktree: false, recent: 4 },
  { name: "maestro", path: "/Users/throxy/dev/maestro", branch: "main", isWorktree: false, recent: 5 },
  { name: "wiki", path: "/Users/throxy/dev/wiki", branch: "main", isWorktree: false },
];

// A session's PRs (core/session-prs.ts): the measured branch's own PR, one in another repo
// with failing checks, and a merged one — which the thread card hides while any is open.
const fxPr = (
  repo: string,
  number: number,
  state: "open" | "merged",
  title: string,
  extra: { failing?: boolean; here?: boolean } = {},
): SessionPr => ({
  repo,
  number,
  title,
  state,
  url: `https://github.com/${repo}/pull/${number}`,
  failing: extra.failing ?? false,
  changesRequested: false,
  here: extra.here ?? false,
});
const FIXTURE_PRS: SessionPrs = {
  repo: "throxy/claude0",
  branch: {
    state: "open",
    branch: "eng-2687-cookie-auth",
    number: 412,
    title: "",
    url: "https://github.com/throxy/claude0/pull/412",
    add: 387,
    del: 15,
    failing: false,
  },
  prs: [
    fxPr("throxy/claude0", 412, "open", "feat(bridge): the cookie replaces the token on connect", { here: true }),
    fxPr("throxy/dotfiles", 88, "open", "fix(zsh): source the claude0 fragments before plugins", { failing: true }),
    fxPr("throxy/claude0", 405, "merged", "refactor(session-api): helpers move out of sessions.ts"),
  ],
  complete: true,
};

// Branch-vs-base changed files for the changed-files card/list demo (latest-modified first).
const FIXTURE_CHANGES: BranchChanges = {
  root: "/Users/throxy/dev/claude0",
  branch: "eng-2687-cookie-auth",
  base: "main",
  files: [
    { path: "src/bridge/server.ts", status: "M", add: 34, del: 6, binary: false },
    { path: "src/bridge/diff-view.ts", status: "R", orig: "src/bridge/file-view.ts", add: 12, del: 3, binary: false },
    { path: "src/bridge/public/app.js", status: "M", add: 88, del: 2, binary: false },
    { path: "src/core/session-api.ts", status: "M", add: 41, del: 0, binary: false },
    { path: "src/bridge/public/index.html", status: "M", add: 22, del: 4, binary: false },
    { path: "src/core/repo-files.ts", status: "A", add: 190, del: 0, binary: false },
    { path: "public/icons/badge.png", status: "A", add: 0, del: 0, binary: true },
  ],
};

// Single-file diff for the diff-view demo — mirrors FileDiff (status letter + a small
// unified patch the client colors). Served for any /diff path so tapping any changed-files
// row renders a representative diff (with the A/M/D status badge in the header).
const FIXTURE_DIFF: FileDiff = {
  branch: "eng-2687-cookie-auth",
  base: "main",
  status: "M",
  add: 34,
  del: 6,
  patch: [
    "diff --git a/src/bridge/server.ts b/src/bridge/server.ts",
    "index 1111111..2222222 100644",
    "--- a/src/bridge/server.ts",
    "+++ b/src/bridge/server.ts",
    "@@ -40,7 +40,9 @@ export function serve() {",
    '   const token = req.headers.get("authorization");',
    "-  if (!token) return unauthorized();",
    '+  const cookie = parseCookie(req.headers.get("cookie"));',
    "+  if (!cookie?.claude0) return unauthorized();",
    "+  // token now lives in an HttpOnly cookie, never in JS",
    "   return handler(req);",
    "@@ -80,3 +82,4 @@ function routes() {",
    '   res.set("cache-control", "no-cache");',
    '+  res.set("set-cookie", `claude0=${tok}; HttpOnly; SameSite=Strict`);',
    " }",
  ].join("\n"),
};

// History browse page: several days, several repos, one still-live row, and all three
// restore states (yes / relocated / no) so the row + drill-in treatments are exercised.
const FIXTURE_HISTORY: HistoryPayload = {
  rows: [
    {
      id: "api-refactor",
      repo: "claude0",
      branch: "refactor-session-api",
      name: "Session API",
      summary: "Extract session-api helpers from sessions.ts",
      firstPrompt: "extract the pane helpers out of sessions.ts",
      lastAssistant: "Moved the pane helpers into session-api.ts and updated the imports.",
      modified: ago(40_000),
      isActive: true,
    },
    {
      id: "hist-restore-fix",
      repo: "claude0",
      branch: "restore-sessions",
      name: "resurrect-fix",
      summary: "Never overwrite a real cwd with $HOME in pickSavedCwd",
      firstPrompt: "restore-sessions resumes in the home dir after a crash",
      lastAssistant: "pickSavedCwd now keeps the recorded repo path when a restored pane still reports $HOME.",
      modified: ago(3 * 3_600_000),
      isActive: false,
      restorable: "yes",
    },
    {
      id: "hist-diff-view",
      repo: "claude0",
      branch: "portkey-diff-view",
      name: "diff-view",
      summary: "Changed-files strip styling for the thread",
      firstPrompt: "make the changed-files glance readable on a phone",
      lastAssistant: "The strip is full-bleed with hairline rules now — no more assistant-bubble look.",
      modified: ago(7 * 3_600_000),
      isActive: false,
      restorable: "yes",
    },
    {
      id: "hist-tomba",
      repo: "throxy",
      branch: "cursor/add-tomba-provider",
      name: "tomba-provider",
      summary: "Add Tomba as an enrichment provider",
      firstPrompt: "add tomba as an enrichment provider behind the existing interface",
      lastAssistant: "Tomba is wired behind the provider interface with retries matching the others.",
      modified: ago(26 * 3_600_000),
      isActive: false,
      restorable: "relocated", // worktree deleted → resumes in the base repo
    },
    {
      id: "hist-icp",
      repo: "cortex",
      branch: "main",
      name: "icp-notes",
      summary: "Summarize ICP interview notes",
      firstPrompt: "summarize the ICP interview notes into a one-pager",
      lastAssistant: "One-pager written to notes/icp-summary.md.",
      modified: ago(30 * 3_600_000),
      isActive: false,
      restorable: "no", // repo folder gone — readable only
    },
    {
      id: "hist-usage",
      repo: "claude0",
      branch: "main",
      name: "Usage Readout",
      summary: "Token-usage readout thresholds",
      firstPrompt: "mirror the statusline usage colors on the phone",
      lastAssistant: "Usage now colors at the same 50/75% thresholds as the Mac statusline.",
      modified: ago(3 * 86_400_000),
      isActive: false,
      restorable: "yes",
    },
  ],
  before: null,
  // cortex lives outside configured repository roots in this fixture → no chip (rows still list).
  repos: [
    { repo: "claude0", count: 4 },
    { repo: "throxy", count: 1 },
  ],
};

// Search page for the same surface: flat, relevance-ranked, with match provenance —
// the snippet carries the query word so the .hl highlight renders.
const FIXTURE_HISTORY_SEARCH: HistoryPayload = {
  rows: [
    {
      ...FIXTURE_HISTORY.rows[1]!,
      matchField: "summary",
      matchSnippet: "…the resurrect map kept $HOME after a crash-restore…",
    },
    {
      ...FIXTURE_HISTORY.rows[5]!,
      matchField: "content",
      matchSnippet: "…tested resurrect end-to-end after the threshold change…",
    },
  ],
  before: null,
  repos: [{ repo: "claude0", count: 2 }],
};

// The failing run: also what a fixture `POST /shell` answers.
const FIXTURE_FAILED_RUN: ShellRun = {
  command: "git -C ~/dev/claude0 stauts",
  exit: 1,
  stdout: "",
  stderr: "git: 'stauts' is not a git command. See 'git --help'.\n",
  ms: 12,
  truncated: false,
  at: Date.now() - 30_000,
};
// Shell-sheet scrollback: a successful account switch and a failing command.
const FIXTURE_SHELL_RUNS: ShellRun[] = [
  {
    command:
      'd=$CLAUDE_CONFIG_DIR; [ -n "$d" ] || d=$HOME/.claude; f=$d/.credentials.json; n=\'{"claudeAiOauth":{"accessToken":"sk-ant-…"}}\'; echo \'switched to vibes.claudio5@throxy.us\'',
    exit: 0,
    stdout: "switched to vibes.claudio5@throxy.us\n",
    stderr: "",
    ms: 41,
    truncated: false,
    at: Date.now() - 90_000,
  },
  FIXTURE_FAILED_RUN,
];

/** The canned `GET /sessions` body, also the stream's sessions snapshot in fixtures mode. */
export function fixtureSessions(): SessionsPayload {
  return { sessions: FIXTURE_SESSIONS, inboxStale: false };
}

// One exchange woken three times after its first reply (a background dry-run, a peer
// session's review, the dry-run again): the turns before the newest reply fold into one row.
const call = (id: string, name: string, input: Record<string, unknown>, head: string) => ({
  type: "tool_use" as const,
  id,
  name,
  input,
  result: { ok: true, head, lines: 1 },
});
const say = (at: number, text: string): TranscriptPayload["turns"][number] => ({
  role: "assistant",
  at: ago(at * m),
  content: [{ type: "text", text }],
});
const FIXTURE_WAKEUPS: TranscriptPayload = {
  turns: [
    { role: "user", at: ago(70 * m), turnIndex: 1, content: [{ type: "text", text: "how many verdict files are stale?" }] },
    {
      role: "assistant",
      at: ago(69.5 * m),
      content: [call("w0", "Bash", { command: "ls ~/.config/claude0/verdicts | wc -l", description: "Count verdict files" }, "412")],
    },
    say(69, "**412 verdict files, 37 stale** (no live pane). They're 9 KB in total, so nothing urgent.\n\nDone: close me."),
    {
      role: "user",
      at: ago(60 * m),
      turnIndex: 2,
      content: [
        {
          type: "text",
          text: "write a backfill that drops the stale ones, dry-run it in the background, and get the reviewer session to look at the script",
        },
      ],
    },
    {
      role: "assistant",
      at: ago(59 * m),
      content: [call("w1", "Write", { file_path: "/home/u/dev/claude0/scripts/prune-verdicts.ts" }, "File created")],
    },
    {
      role: "assistant",
      at: ago(58.5 * m),
      content: [
        call(
          "w2",
          "Bash",
          {
            command: "bun scripts/prune-verdicts.ts --dry-run",
            description: "Dry-run the prune in the background",
            run_in_background: true,
          },
          "Command running in background with ID: b7",
        ),
      ],
    },
    { role: "assistant", at: ago(58 * m), content: [call("w3", "SendMessage", { to: "reviewer" }, "Message sent")] },
    say(
      57.5,
      "Wrote `scripts/prune-verdicts.ts`: it deletes a verdict file only when no pane in `panes/` points at its session.\n\nThe dry-run is running in the background and the reviewer session has the script.\n\nRunning: dry-run, armed: background task notification",
    ),
    { role: "user", at: ago(41 * m), turnIndex: 3, content: [], taskNotice: "Dry-run the prune in the background" },
    { role: "assistant", at: ago(40.5 * m), content: [call("w4", "Read", { file_path: "/tmp/prune-dry-run.log" }, "37 would delete")] },
    say(
      40,
      "**Dry-run: 37 files would go, all stale.** None belongs to a live pane.\n\n| Group | Files |\n|---|---:|\n| No pane file | 31 |\n| Pane file, dead pane | 6 |\n| Live pane | 0 |\n\nWaiting on the reviewer before running it for real.\n\nRunning: reviewer, armed: peer message",
    ),
    {
      role: "user",
      at: ago(22 * m),
      turnIndex: 4,
      content: [],
      teammate: [
        {
          id: "reviewer",
          color: "green",
          summary: "prune-verdicts reviewed: 1 finding",
          body: "The script reads `panes/` once at start; a pane created mid-run could lose its verdict. Re-read before each delete.",
        },
      ],
    },
    {
      role: "assistant",
      at: ago(21 * m),
      content: [call("w5", "Edit", { file_path: "/home/u/dev/claude0/scripts/prune-verdicts.ts" }, "updated")],
    },
    {
      role: "assistant",
      at: ago(20.5 * m),
      content: [
        call(
          "w6",
          "Bash",
          { command: "bun scripts/prune-verdicts.ts --dry-run", description: "Re-run the dry-run after the fix", run_in_background: true },
          "Command running in background with ID: b8",
        ),
      ],
    },
    say(
      20,
      "Fixed the reviewer's finding: the script now re-reads `panes/` before each delete. Re-running the dry-run to confirm the count holds.\n\nRunning: dry-run, armed: background task notification",
    ),
    { role: "user", at: ago(4 * m), turnIndex: 5, content: [], taskNotice: "Re-run the dry-run after the fix" },
    { role: "assistant", at: ago(3.5 * m), content: [call("w7", "Read", { file_path: "/tmp/prune-dry-run.log" }, "37 would delete")] },
    say(
      3,
      "**Still 37 files, same list.** The re-read changed nothing on this run, as expected with no new panes.\n\nThe real run deletes 37 files under `~/.config/claude0/verdicts/` and can't be undone, though the monitor rebuilds any verdict it needs on its next tick.\n\n```sh\nbun scripts/prune-verdicts.ts --delete --older-than 7d --log /tmp/prune-verdicts.log\n```\n\nHow a verdict file is judged stale:\n\n```\n┌──────────────┐     ┌──────────────┐     ┌──────────────┐\n│ verdict file │ ──▶ │ pane in use? │ ──▶ │ no: deleted  │\n└──────────────┘     └──────────────┘     └──────────────┘\n```\n\nNeeds you: run the prune for real? (I recommend yes)",
    ),
  ],
  usage: { tokens: 64_000 },
  approval: null,
  dialog: null,
  macDraft: null,
};

// Eight replies in one exchange: agents reporting in one by one, one older reply still
// asking a question nobody answered (it folds too; the newest reply restates it).
const fanTurns: TranscriptPayload["turns"] = [
  {
    role: "user",
    at: ago(200 * m),
    turnIndex: 1,
    content: [{ type: "text", text: "fan out one agent per repo to bump bun to 1.5, report as each lands" }],
  },
  { role: "assistant", at: ago(199 * m), content: [call("x0", "Agent", { description: "Bump bun in claude0" }, "launched")] },
  say(198, "Launched 6 agents, one per repo. I'll report each as it lands.\n\nRunning: 6 agents, armed: task notifications"),
];
const repos = ["claude0", "cortex", "ink", "vigil", "waypoint", "maestro"];
repos.forEach((r, n) => {
  const at = 190 - n * 22;
  fanTurns.push({ role: "user", at: ago(at * m), turnIndex: 2 + n, content: [], taskNotice: `Bump bun in ${r}` });
  fanTurns.push({
    role: "assistant",
    at: ago((at - 0.5) * m),
    content: [call(`x${n + 1}`, "Bash", { command: "gh pr view", description: `Check the ${r} PR` }, "open")],
  });
  const tail =
    n === 5
      ? "Needs you: merge all six PRs? (I recommend yes)"
      : `Running: ${5 - n} agent${5 - n === 1 ? "" : "s"}, armed: task notifications`;
  const body =
    n === 2
      ? `**${r}: blocked.** The lockfile pins a native module that has no 1.5 build.\n\nNeeds you: pin ${r} to 1.4 for now, or wait for the module? (I recommend pin)`
      : `**${r}: PR open, CI green.** ${n + 1} of 6 done.\n\n${tail}`;
  fanTurns.push(say(at - 1, body));
});
fanTurns.push({
  role: "user",
  at: ago(50 * m),
  turnIndex: 9,
  content: [],
  teammate: [
    {
      id: "reviewer",
      color: "green",
      summary: "six bun PRs reviewed: all fine",
      body: "All six diffs are lockfile and engines bumps only.",
    },
  ],
});
fanTurns.push(
  say(
    49,
    "**The reviewer passed all six PRs.** Nothing else changed.\n\nNeeds you: merge all six? ink is still waiting on your pin-or-wait answer above. (I recommend merge, and pin ink)",
  ),
);
const FIXTURE_FANOUT: TranscriptPayload = { ...FIXTURE_WAKEUPS, turns: fanTurns };

/** The canned transcript for a session id, also its stream snapshot in fixtures mode. */
export function fixtureTranscript(id: string): TranscriptPayload {
  // The open question blocks only the session whose list row says "question" — on the
  // others the composer (and, on a running session, the working indicator) stays visible.
  // Only a working session has a queue: Claude Code submits a prompt sent to an idle one
  // at once, so the canned queued prompt stays on the running fixture alone.
  const tx =
    FIXTURE_SESSIONS.find((s) => s.id === id)?.status === "running"
      ? FIXTURE_TRANSCRIPT
      : { ...FIXTURE_TRANSCRIPT, queuedPending: undefined };
  if (id === "fix-wakeups") return FIXTURE_WAKEUPS;
  if (id === "fix-wakeups-long") return FIXTURE_FANOUT;
  if (id === "fix-dialog") return { ...tx, openQuestion: undefined, dialog: FIXTURE_DIALOG };
  if (id === "fix-approval") return { ...tx, openQuestion: undefined, approval: FIXTURE_APPROVAL };
  // A typed draft, a stash-only box (shows nothing), a shell-mode command and a draft holding
  // a paste ("Mac only") at the Mac — the composer's MacDraftRow.
  if (id === "push-retry") {
    return {
      ...tx,
      openQuestion: undefined,
      macDraft: {
        text: "skip #1. how would you do #2? and keep the retry budget per device, not global",
        stashed: false,
        shell: false,
        macOnly: false,
      },
    };
  }
  if (id === "ingest") {
    return {
      ...tx,
      openQuestion: undefined,
      macDraft: { text: "here's the trace [Pasted text #1 +48 lines] what's failing?", stashed: false, shell: false, macOnly: true },
    };
  }
  if (id === "docs-pass") return { ...tx, openQuestion: undefined, macDraft: { text: "", stashed: true, shell: false, macOnly: false } };
  if (id === "api-refactor")
    return {
      ...tx,
      openQuestion: undefined,
      macDraft: { text: "git push --force-with-lease", stashed: false, shell: true, macOnly: false },
    };
  return id === "fix-auth" ? tx : { ...tx, openQuestion: undefined };
}

type FixtureBody =
  | SessionsPayload
  | RepoEntry[]
  | HistoryPayload
  | PendingApproval[]
  | BranchChanges
  | SessionPrs
  | FileDiff
  | ShellScrollback
  | ShellRunReply
  | ActionReply
  | DictationAvailability
  | DictateResponse
  | DictationCleanup
  | DictationOutcome
  | ComposerConfig
  | SlashCommand[];

export function fixtureData(method: string, path: string, params?: URLSearchParams): FixtureBody | undefined {
  if (method === "GET" && path === "/composer") return { skills: ["/compact"] };
  if (method === "GET" && /^\/sessions\/[^/]+\/skills$/.test(path))
    return [{ name: "compact", source: "builtin", description: "Summarize the conversation to free up context" }];
  if (method === "GET" && path === "/sessions") return fixtureSessions();
  if (method === "GET" && path === "/repos") return FIXTURE_REPOS;
  if (method === "GET" && path === "/history") {
    const id = params?.get("id");
    if (id) return { ...FIXTURE_HISTORY, rows: FIXTURE_HISTORY.rows.filter((row) => row.id === id) };
    return params?.get("q") ? FIXTURE_HISTORY_SEARCH : FIXTURE_HISTORY;
  }
  if (method === "GET" && path === "/pending") return [];
  if (method === "GET" && /^\/sessions\/[^/]+\/changes$/.test(path)) return FIXTURE_CHANGES;
  if (method === "GET" && /^\/sessions\/[^/]+\/pr$/.test(path)) return FIXTURE_PRS;
  if (method === "GET" && /^\/sessions\/[^/]+\/diff$/.test(path)) return FIXTURE_DIFF;
  // Stub the mutating actions so the UI's optimistic flows resolve cleanly in a demo.
  if (method === "GET" && path === "/shell") return { runs: FIXTURE_SHELL_RUNS } satisfies ShellScrollback;
  if (method === "POST" && path === "/shell") return { ok: true, run: FIXTURE_FAILED_RUN } satisfies ShellRunReply;
  if (method === "POST" && path === "/sessions/new") return { ok: true, sessionId: FIXTURE_SESSIONS[0]!.id } satisfies ActionReply;
  // Dictation: a raw transcript with a mis-heard term, then the cleanup that fixes it.
  if (method === "GET" && path === "/dictation") return { available: true } satisfies DictationAvailability;
  if (method === "POST" && /^\/sessions\/[^/]+\/dictate$/.test(path))
    return {
      ok: true,
      id: "fx-dictation",
      text: "Run the PR triage skill on this branch, then do a clean up of the work tree.",
    } satisfies DictateResponse;
  if (method === "POST" && path === "/dictation/fx-dictation/clean")
    return {
      ok: true,
      text: "Run the pr-triage skill on this branch, then do a cleanup of the worktree.",
      guarded: false,
    } satisfies DictationCleanup;
  if (method === "POST" && path === "/dictation/outcome")
    return { ok: true, learned: [{ heard: "PR triage", meant: "pr-triage" }] } satisfies DictationOutcome;
  if (method === "POST" && path === "/dictation/forget") return { ok: true };
  if (
    method === "POST" &&
    // `archive` included: its real handler now writes the inbox store even for pane-less
    // ids (fixtures mode never populates discovery), which would pollute the real inbox.db.
    /^\/sessions\/[^/]+\/(decision|dialog|message|answer|read|rewind|snooze|block|unpark|unarchive|archive)$/.test(path)
  ) {
    return { ok: true };
  }
  return undefined;
}
