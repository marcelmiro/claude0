// `liveScripts` persists verdicts, which must land in the temp home, not the real ~/.config/claude0.
import "../../test/helpers/home";
import { CONFIG_DIR } from "../../test/helpers/home";
import { describe, expect, test, beforeEach, spyOn } from "bun:test";
import { appendFileSync, renameSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import {
  parseBackgroundTasks,
  pendingScriptsAt,
  liveScripts,
  isServiceScript,
  scanAgentScripts,
  withWorkflowProgress,
  endedWorkflows,
  backgroundLead,
  withScreenTotals,
} from "./background-tasks";
import * as reader from "./jsonl-reader";
import type { BackgroundTask } from "../types";

// Dead verdicts are terminal AND persisted, so they would otherwise leak between tests.
beforeEach(() => rmSync(join(CONFIG_DIR, "verdicts"), { recursive: true, force: true }));

const line = (o: unknown) => JSON.stringify(o);

function bashLaunch(id: string, taskId: string | null, cmd = "sleep 99", ts = "2026-07-21T00:00:00Z") {
  const use = line({
    type: "assistant",
    timestamp: ts,
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd, run_in_background: true } }] },
  });
  const resultText = taskId
    ? `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output.`
    : "Permission for this action was denied by the auto mode classifier.";
  const result = line({
    type: "user",
    timestamp: ts,
    message: { content: [{ type: "tool_result", tool_use_id: id, content: resultText }] },
  });
  return [use, result];
}

const notif = (taskId: string, toolUseId: string, status = "completed") =>
  `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>`;

// Shapes copied from real Claude Code 2.1.319 records.
function monitorLaunch(id: string, taskId: string | null, timeoutMs: number | null = 120000, ts = "2026-11-07T20:38:05.731Z") {
  const use = line({
    type: "assistant",
    timestamp: ts,
    message: {
      content: [
        {
          type: "tool_use",
          id,
          name: "Monitor",
          input: {
            description: "c1021 write run, one line per chunk",
            timeout_ms: 1800000,
            command: "tail -n +1 -F /tmp/w.log | grep --line-buffered chunk",
          },
        },
      ],
    },
  });
  const resultText = taskId
    ? `Monitor started (task ${taskId}, expires in 2m unless the source ends first; you get one notice at expiry — re-arm if you still need the watch).`
    : "Permission for this action was denied by the auto mode classifier.";
  const result = line({
    type: "user",
    timestamp: ts,
    message: { content: [{ type: "tool_result", tool_use_id: id, content: resultText }] },
    ...(taskId && timeoutMs !== null && { toolUseResult: { taskId, timeoutMs, persistent: false } }),
  });
  return [use, result];
}
const monitorEvent = (taskId: string, event: string) =>
  line({
    type: "user",
    message: {
      content: `<task-notification>\n<task-id>${taskId}</task-id>\n<summary>Monitor event: "c1021 write run"</summary>\n<event>${event}</event>\n</task-notification>`,
    },
  });
const monitorEnded = (taskId: string, toolUseId: string) =>
  line({
    type: "user",
    message: {
      content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>/tmp/${taskId}.output</output-file>\n<status>completed</status>\n<summary>Monitor "c1021 write run" stream ended</summary>\n<event>ALL_DONE</event>\n</task-notification>`,
    },
  });
const taskStop = (id: string, taskId: string) => [
  line({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "TaskStop", input: { task_id: taskId } }] } }),
  line({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: JSON.stringify({
            message: `Successfully stopped task: ${taskId} (tail -F /tmp/w.log)`,
            task_id: taskId,
            task_type: "local_bash",
          }),
        },
      ],
    },
  }),
];

/** A tool call and its result, undated unless `ts` is given. */
const call = (id: string, name: string, input: object, content: string, ts?: string) => [
  line({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }),
  line({ type: "user", timestamp: ts, message: { content: [{ type: "tool_result", tool_use_id: id, content }] } }),
];
const typed = (content: string, ts?: string) => line({ type: "user", timestamp: ts, message: { content } });

const timeoutNotice = (taskId: string) =>
  `Command did not complete within its 120s timeout and was moved to the background (ID: ${taskId}). Output is being written to: /tmp/${taskId}.output. You will be notified when it completes.`;
const TS = "2026-07-21T00:02:00Z";
const timedOut = (taskId: string) =>
  call("toolu_1", "Bash", { command: "bun run replay.ts", description: "Replay the gap" }, timeoutNotice(taskId), TS);

// Shapes copied from a real Claude Code workflow launch and completion.
function workflowLaunch(id: string, taskId: string | null, runDir = "/p/sess/subagents/workflows/wf_1") {
  const use = line({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Workflow", input: { scriptPath: "/p/sess/workflows/scripts/judge-wf_1.js" } }] },
  });
  const resultText = taskId
    ? `Workflow launched in background. Task ID: ${taskId}\nSummary: Three judges rate every call\nTranscript dir: ${runDir}\nScript file: /p/sess/workflows/scripts/judge-wf_1.js\nRun ID: wf_1\n\nYou will be notified when it completes. Use /workflows to watch live progress.`
    : "Permission for this action was denied by the auto mode classifier.";
  const result = line({
    type: "user",
    timestamp: "2026-11-16T20:41:37.603Z",
    message: { content: [{ type: "tool_result", tool_use_id: id, content: resultText }] },
    ...(taskId && {
      toolUseResult: {
        status: "async_launched",
        taskId,
        taskType: "local_workflow",
        workflowName: "judge-vigil",
        runId: "wf_1",
        transcriptDir: runDir,
      },
    }),
  });
  return [use, result];
}

describe("parseBackgroundTasks", () => {
  const script = { kind: "script", status: "pending" } as const;
  test.each<[string, string[], BackgroundTask]>([
    [
      "a background Bash, labelled by its command",
      bashLaunch("toolu_1", "babc123"),
      {
        ...script,
        toolUseId: "toolu_1",
        label: "sleep 99",
        taskId: "babc123",
        outputPath: "/tmp/babc123.output",
        launchedAt: "2026-07-21T00:00:00Z",
      },
    ],
    [
      "one with a description, and a server's command: a service labelled by the description",
      call(
        "toolu_1",
        "Bash",
        { command: "PORT=8481 bun run bin/claude0.ts bridge", description: "Restart fixtures bridge", run_in_background: true },
        "Command running in background with ID: bsvc.",
      ),
      { ...script, toolUseId: "toolu_1", label: "Restart fixtures bridge", taskId: "bsvc", service: true },
    ],
    [
      "a foreground Bash that timed out into the background",
      timedOut("btime01"),
      { ...script, toolUseId: "toolu_1", label: "Replay the gap", taskId: "btime01", outputPath: "/tmp/btime01.output", launchedAt: TS },
    ],
    [
      "a user's ! command that printed output, then timed out",
      [
        typed("<bash-input> bun import.ts --push</bash-input>"),
        typed(
          `<bash-stdout>Retrying in 1,000 ms\n{"status":502}\n${timeoutNotice("bbang02")}</bash-stdout><bash-stderr></bash-stderr>`,
          TS,
        ),
      ],
      {
        ...script,
        toolUseId: "bbang02",
        label: "bun import.ts --push",
        taskId: "bbang02",
        outputPath: "/tmp/bbang02.output",
        launchedAt: TS,
      },
    ],
    [
      "one that printed nothing",
      [
        typed("<bash-input> bash replay.sh</bash-input>"),
        typed(`<bash-stdout>${timeoutNotice("bbang01")}</bash-stdout><bash-stderr></bash-stderr>`),
      ],
      { ...script, toolUseId: "bbang01", label: "bash replay.sh", taskId: "bbang01", outputPath: "/tmp/bbang01.output" },
    ],
    [
      "a Monitor, due timeoutMs after its launch",
      monitorLaunch("toolu_m", "bmon1"),
      {
        ...script,
        toolUseId: "toolu_m",
        label: "c1021 write run, one line per chunk",
        taskId: "bmon1",
        launchedAt: "2026-11-07T20:38:05.731Z",
        deadline: Date.parse("2026-11-07T20:40:05.731Z"),
      },
    ],
    [
      "a Monitor whose record lacks timeoutMs, due at the 30m cap",
      monitorLaunch("toolu_m", "bmon1", null),
      {
        ...script,
        toolUseId: "toolu_m",
        label: "c1021 write run, one line per chunk",
        taskId: "bmon1",
        launchedAt: "2026-11-07T20:38:05.731Z",
        deadline: Date.parse("2026-11-07T21:08:05.731Z"),
      },
    ],
    [
      "a Workflow, labelled by its name, with its run dir",
      workflowLaunch("toolu_w", "wz3osit4v"),
      {
        toolUseId: "toolu_w",
        kind: "workflow",
        label: "judge-vigil",
        status: "pending",
        taskId: "wz3osit4v",
        launchedAt: "2026-11-16T20:41:37.603Z",
        runDir: "/p/sess/subagents/workflows/wf_1",
      },
    ],
    // `run_in_background` is often absent: an Agent runs in the background by default.
    [
      "an Agent",
      call(
        "toolu_1",
        "Agent",
        { description: "Research X", prompt: "…" },
        "Async agent launched successfully.\nagentId: a1b2c3d4e5f6a7b8c (internal)",
      ),
      { toolUseId: "toolu_1", kind: "agent", label: "Research X", status: "pending", taskId: "a1b2c3d4e5f6a7b8c" },
    ],
  ])("launched: %s", (_name, records, task) => {
    expect(parseBackgroundTasks(records)).toEqual([task]);
  });

  test.each<[string, string[]]>([
    ["a denied Bash", bashLaunch("toolu_1", null)],
    ["a denied Monitor", monitorLaunch("toolu_m", null)],
    ["a denied Workflow", workflowLaunch("toolu_w", null)],
    [
      "output that quotes a launch",
      call("toolu_1", "Bash", { command: "grep bg *.jsonl" }, "Command running in background with ID: bzzz."),
    ],
    ["output that quotes the timeout notice", call("toolu_1", "Bash", { command: "grep" }, `session.jsonl:${timeoutNotice("bzzz")}`)],
    ["a ! command's output that quotes it", [typed(`<bash-stdout>session.jsonl:${timeoutNotice("bzzz")}</bash-stdout>`)]],
    ["an Agent that ran in the foreground", call("toolu_1", "Agent", { description: "Blind plan review" }, "Here is my review: fine.")],
    ["a notice for a nested agent's task, or one launched before a /clear", [typed(notif("astray1", "toolu_gone"))]],
    ["a torn line", ['{"type":"assistant","message":{"content":[{"type":"tool_use","run_in_background']],
  ])("no task: %s", (_name, records) => {
    expect(parseBackgroundTasks(records)).toEqual([]);
  });

  const stopResult = '{"message":"Successfully stopped task: bmon1 (tail -F /tmp/w.log)"}';
  test.each<[string, string[], Partial<BackgroundTask>]>([
    ["a notice in a user message", [...bashLaunch("t", "b1"), typed(notif("b1", "t"))], { status: "completed" }],
    [
      "a notice queued mid-turn",
      [...bashLaunch("t", "b1"), line({ type: "queue-operation", operation: "enqueue", content: notif("b1", "t") })],
      { status: "completed" },
    ],
    [
      "a notice attached mid-turn, of a kill",
      [...bashLaunch("t", "b1"), line({ type: "attachment", attachment: { type: "queued_command", prompt: notif("b1", "t", "killed") } })],
      { status: "killed" },
    ],
    [
      "a replayed copy of the launch neither relaunches nor reopens it",
      [
        ...timedOut("b1"),
        typed(notif("b1", "toolu_1")),
        line({
          type: "api-request-blob",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: timeoutNotice("b1") }] },
        }),
      ],
      { status: "completed", launchedAt: TS },
    ],
    [
      "a Monitor's events leave it pending, with the newest line as its progress",
      [...monitorLaunch("t", "bmon1"), monitorEvent("bmon1", "BUILDING"), monitorEvent("bmon1", "DEPLOYING 1/3\nDEPLOYING 2/3\n")],
      { status: "pending", lastEvent: "DEPLOYING 2/3" },
    ],
    ["a Monitor whose stream ended", [...monitorLaunch("t", "bmon1"), monitorEnded("bmon1", "t")], { status: "completed" }],
    [
      "a Monitor that expired",
      [
        ...monitorLaunch("t", "bmon1"),
        monitorEvent("bmon1", "[Monitor expired after 45s with no events delivered. Re-arm it if you still need the watch.]"),
      ],
      { status: "completed" },
    ],
    // A stopped Monitor gets no notification.
    ["a TaskStop", [...monitorLaunch("t", "bmon1"), ...taskStop("toolu_s", "bmon1")], { status: "killed" }],
    [
      "output that is a TaskStop's result kills nothing",
      [...monitorLaunch("t", "bmon1"), ...call("toolu_c", "Bash", { command: "cat /tmp/stop.json" }, stopResult)],
      { status: "pending" },
    ],
  ])("after its launch: %s", (_name, records, task) => {
    expect(parseBackgroundTasks(records)).toMatchObject([task]);
  });

  test("a restart's notice listing several unfinished tasks ends every one of them", () => {
    const orphans = `<task-notification>\n<task-id>bone</task-id>\n<task-id>btwo</task-id>\n<status>failed</status>\n<summary>2 background tasks didn't finish before the previous session ended</summary>\n</task-notification>`;
    const records = [
      ...bashLaunch("toolu_1", "bone"),
      ...bashLaunch("toolu_2", "btwo"),
      ...bashLaunch("toolu_3", "bthree"),
      typed(orphans),
    ];
    expect(parseBackgroundTasks(records).map((t) => t.status)).toEqual(["completed", "completed", "pending"]);
  });

  test("a finished workflow carries its outcome from <usage>, dated by the first copy of its notice; a stopped one only its end", () => {
    const usage =
      "<usage><agent_count>495</agent_count><agents_done>487</agents_done><agents_error>8</agents_error><agents_skipped>0</agents_skipped><duration_ms>5362144</duration_ms></usage>";
    const notice = notif("wdone", "toolu_w").replace("</task-notification>", `${usage}\n</task-notification>`);
    const [done] = parseBackgroundTasks([
      ...workflowLaunch("toolu_w", "wdone"),
      line({ type: "queue-operation", operation: "enqueue", timestamp: "2026-11-16T22:10:59.811Z", content: notice }),
      typed(notice, "2026-11-16T22:11:30.000Z"),
    ]);
    expect(done).toMatchObject({ status: "completed", endedAt: "2026-11-16T22:10:59.811Z", outcome: { done: 487, failed: 8 } });

    const [use, result] = taskStop("toolu_s", "wstop");
    const [stopped] = parseBackgroundTasks([
      ...workflowLaunch("toolu_w", "wstop"),
      use!,
      result!.replace('"type":"user"', '"type":"user","timestamp":"2026-11-14T20:07:00.000Z"'),
    ]);
    expect(stopped).toMatchObject({ status: "killed", endedAt: "2026-11-14T20:07:00.000Z" });
    expect(stopped!.outcome).toBeUndefined();
  });

  test("endedWorkflows lists ended workflows newest first, never pending ones or scripts", () => {
    const tasks = parseBackgroundTasks([
      ...workflowLaunch("toolu_a", "wa"),
      typed(notif("wa", "toolu_a"), "2026-11-16T10:00:00Z"),
      ...workflowLaunch("toolu_b", "wb"),
      typed(notif("wb", "toolu_b"), "2026-11-16T12:00:00Z"),
      ...workflowLaunch("toolu_c", "wc"),
      ...bashLaunch("toolu_d", "bd"),
      typed(notif("bd", "toolu_d")),
    ]);
    expect(endedWorkflows(tasks).map((t) => t.taskId)).toEqual(["wb", "wa"]);
  });
});

test("liveScripts probes every runner in one batch, and never again for a dead one", async () => {
  const now = Date.now();
  const at = (ms: number) => new Date(ms).toISOString();
  const tasks = parseBackgroundTasks([
    ...bashLaunch("toolu_1", "bdone"),
    typed(notif("bdone", "toolu_1")),
    ...bashLaunch("toolu_2", "bdead"), // orphaned by a resume: no notice will come
    ...bashLaunch("toolu_3", "blive"),
    // These four have no output file to probe.
    ...call("toolu_4", "Bash", { command: "x", run_in_background: true }, "Command running in background with ID: bnopath."),
    ...monitorLaunch("toolu_5", "bfresh", 1800000, at(now - 60_000)),
    ...monitorLaunch("toolu_6", "bexpired", 1800000, at(now - 31 * 60_000)),
    ...workflowLaunch("toolu_7", "wlive"),
    ...call("toolu_8", "Agent", { description: "bg" }, "Async agent launched successfully. agentId: abc123abc123abc12"),
  ]);
  const batches: string[][] = [];
  const probe = async (paths: string[]) => (batches.push(paths.toSorted()), new Map(paths.map((p) => [p, p.includes("blive")])));
  for (let i = 0; i < 2; i++)
    expect((await liveScripts(tasks, probe)).map((t) => t.taskId)).toEqual(["blive", "bnopath", "bfresh", "wlive"]);
  expect(batches).toEqual([["/tmp/bdead.output", "/tmp/blive.output"]]);
});

// Real labels and commands, from transcripts on disk.
test.each([
  ["Run the ink dev server on port 3000", ""],
  ["Open the SSM port-forward to the Libretto QA API", ""],
  ["Open the Maestro RDS tunnel in the background", ""],
  ["Open Maestro Postgres and ClickHouse tunnels", ""],
  ["Run local production server on :3002 (background)", ""],
  ["Restart embedded Postgres for the test re-run", ""],
  ["Start the preview of main e7146a0 on port 8796", "node boot.mjs"],
  // It seeds, then idles, with no port in its command.
  [
    "Boot a local in-memory Pulse seeded for the SAY NOW click-test",
    "node --experimental-strip-types /tmp/saynow-local/boot.ts > /tmp/saynow-local/boot.log 2>&1",
  ],
  ["", "CLAUDE0_BRIDGE_FIXTURES=1 CLAUDE0_BRIDGE_HOST=127.0.0.2 CLAUDE0_BRIDGE_PORT=8481 bun run bin/claude0.ts bridge"],
  ["", "S=/tmp/lab; CLAUDE0_BRIDGE_PORT=8482 exec bun run bin/claude0.ts bridge > $S/labbridge.log 2>&1"],
  ["", "cd apps/dashboard && bun run dev --port 3001"],
  ["", "bun run --filter @maestro/api dev"],
  ["", "bun run -F api --watch dev"],
  ["", "pnpm --filter web run dev"],
  ["", "aws ssm start-session --target i-0abc --document-name AWS-StartPortForwardingSession"],
  ["", "ssh -N -L 5432:db.internal:5432 bastion"],
  ["", "bunx vite --host"],
  ["", "npx vite --config sim/emulator/stage/vite.config.js --strictPort > /tmp/stage.log 2>&1"],
  ["", "npx vite build && npx vite preview &> /tmp/stage.log"],
  ["", "bun run convex:dev"],
  ["", "ngrok http 3000"],
  ["", "PORT=3000 bun app.ts"],
  ["", "cd site && npx -y serve dist"],
  ["", "tailscale serve 3000"],
])("isServiceScript: %s %s keeps running, so nothing waits on it", (label, command) => {
  expect(isServiceScript(label, command)).toBe(true);
});

test.each([
  ["sleep 99", ""],
  // Waits, even when they name a service.
  ["Wait for the Trigger.dev preview deploy to finish", ""],
  ["Wait for the dev server to answer", "until curl -sf localhost:3000; do sleep 2; done"],
  ["Background-wait for the dev server", ""],
  ["Poll the tunnel until it is up", ""],
  ["Watch the dev server restart", ""],
  ["Monitor the proxy rollout", ""],
  ["Wait for live's boot to write #113's track delivery", "until grep -q delivered /tmp/live.log; do sleep 5; done"],
  // A run routed through a server.
  ["Play call 185845 through the real server at the call's own pace", "node run.mjs"],
  ["Replay one recorded call through the real server on its SAY NOW copy", "node run3.mjs"],
  // An infra preview, a build, a word that only looks like `dev`.
  ["Preview the prod stack read-only to confirm the new schedule", "pulumi preview --stack prod"],
  ["Preview the dev stack", "pulumi up --dry-run --stack dev"],
  ["Run typecheck, the full test suite and the build", "npm run typecheck; npm test; npx vite build"],
  ["Build, then seed the dev database", "bun run build && bun run dev-seed"],
  ["Typecheck the stage", "tsc -p sim/emulator/stage/vite.config.ts --noEmit"],
  // A client's port flag or setting, an org named like a tool, a hyphenated noun.
  ["Create tf738_parity DB and restore local schema", "createdb -h 127.0.0.1 -p 54322 -U postgres tf738_parity"],
  ["Repair dispositions", "CLICKHOUSE_HOST=127.0.0.1 CLICKHOUSE_PORT=8124 MAESTRO_ENV=canary bun apps/aws/scripts/repair-dispositions.ts"],
  ["Push the Evos, Ngrok Core and Minitap lists", "awk -F'\\t' '$1 ~ /^(evos-7ed6|ngrok-61ef|minitap-e3b4)$/' all_apollo_lists.tsv"],
  ["Verify server-ledger fix on device", 'bash "$S/diagnose-insession.sh" 2>&1'],
  ["Run a marker command through the live route", "T=$(systemctl --user show -p EnvironmentFiles --value claude0-bridge | cut -d' ' -f1)"],
  // Looking at a tailnet proxy, and a server inside a file the script writes.
  ["Rerun three agent sessions with the new skill text", "python3 drive.py v2; tailscale serve status --json | jq -c '.Web|keys'"],
  [
    "Run three agent sessions",
    "cat > provider.ts <<'EOF'\nBun.serve({ port: 9391 });\n// PORT=9391\nEOF\nbun provider.ts & python3 drive.py; kill %1",
  ],
  // A screenshot job that builds, previews in its own background, shoots and exits.
  [
    "Screenshot every brief-screen scene on the base commit (twice) and on this branch",
    [
      "run() {",
      '  npx vite build --config sim/emulator/stage/vite.config.js --outDir "$2" --emptyOutDir >/dev/null 2>&1',
      '  (npx vite preview --config sim/emulator/stage/vite.config.js --outDir "$2" --port "$3" --strictPort >/tmp/preview-$3.log 2>&1 &)',
      '  STAGE_URL="http://127.0.0.1:$3" npx playwright test --config sim/emulator/stage/playwright.config.ts 2>&1 | tail -4',
      "}",
      'run "$BASE" /tmp/stage-base 8803 base1',
    ].join("\n"),
  ],
])("isServiceScript: %s finishes, so the session waits on it", (label, command) => {
  expect(isServiceScript(label, command)).toBe(false);
});

test("isServiceScript: a command with many flags after `run` classifies in linear time", () => {
  const flags = Array.from({ length: 30 }, (_, i) => `--env A${i}=1`).join(" ");
  const t0 = performance.now();
  expect(isServiceScript("Dry-run the deploy", `deploy --dry-run ${flags} --final`)).toBe(false);
  expect(isServiceScript("Start it", `bun run ${flags} dev`)).toBe(true);
  expect(performance.now() - t0).toBeLessThan(50);
});

describe("scanAgentScripts", () => {
  const PROJECTS = join(CONFIG_DIR, "agent-scan");
  const SESSION = join(PROJECTS, "repo", "sess.jsonl");
  const agentFile = (name: string, lines: string[], mtimeS: number, proj = "repo") => {
    const subs = join(PROJECTS, proj, "sess", "subagents");
    mkdirSync(subs, { recursive: true });
    writeFileSync(join(subs, name), lines.join("\n"));
    utimesSync(join(subs, name), mtimeS, mtimeS);
  };
  const ids = (scan: Awaited<ReturnType<typeof scanAgentScripts>>) =>
    scan?.pending.map((t) => `${t.src.replace("/sess/subagents/", ":")}:${t.taskId}`).sort();
  beforeEach(() => rmSync(PROJECTS, { recursive: true, force: true }));

  test("collects each agent's pending scripts: no finished one, workflow, or file that isn't an agent's", async () => {
    expect(await scanAgentScripts(SESSION)).toBeUndefined();
    // With no runner probe, a workflow whose notice went to the parent would stay pending forever.
    agentFile("agent-a1.jsonl", [...bashLaunch("toolu_1", "bwait"), ...workflowLaunch("toolu_w", "wagent")], 1000);
    agentFile("agent-a2.jsonl", [...bashLaunch("toolu_2", "bdone"), typed(notif("bdone", "toolu_2"))], 1000);
    agentFile("aside_question-x.jsonl", bashLaunch("toolu_3", "baside"), 1000);
    expect(ids(await scanAgentScripts(SESSION))).toEqual(["repo:agent-a1.jsonl:bwait"]);
  });

  test("unchanged files return the previous scan itself; only a modified file is re-parsed", async () => {
    agentFile("agent-a1.jsonl", bashLaunch("toolu_1", "bone"), 1000);
    agentFile("agent-a2.jsonl", bashLaunch("toolu_2", "btwo"), 1000);
    const first = await scanAgentScripts(SESSION);
    expect(await scanAgentScripts(SESSION, first)).toBe(first);

    // a1 is rewritten without its mtime moving past the scan, so it must not be re-read.
    agentFile("agent-a1.jsonl", bashLaunch("toolu_1", "bstale"), 1000);
    agentFile("agent-a2.jsonl", bashLaunch("toolu_2", "bnew"), 2000);
    const second = await scanAgentScripts(SESSION, first);
    expect(ids(second)).toEqual(["repo:agent-a1.jsonl:bone", "repo:agent-a2.jsonl:bnew"]);
    expect(second!.newest).toBe(2_000_000);
  });

  test("finds agent transcripts under another project dir than the session's transcript", async () => {
    // The session moved into a worktree.
    agentFile("agent-a1.jsonl", bashLaunch("toolu_1", "bworktree"), 1000, "repo--worktrees-x");
    agentFile("agent-a2.jsonl", bashLaunch("toolu_2", "bother"), 1000, "repo");
    writeFileSync(join(PROJECTS, "repo", "other.jsonl"), ""); // another session's dir is not swept in
    mkdirSync(join(PROJECTS, "repo", "other", "subagents"), { recursive: true });
    writeFileSync(join(PROJECTS, "repo", "other", "subagents", "agent-a3.jsonl"), bashLaunch("toolu_3", "bforeign").join("\n"));
    expect(ids(await scanAgentScripts(SESSION))).toEqual(["repo--worktrees-x:agent-a1.jsonl:bworktree", "repo:agent-a2.jsonl:bother"]);
  });

  test("a deleted agent transcript takes its scripts with it", async () => {
    agentFile("agent-a1.jsonl", bashLaunch("toolu_1", "bone"), 1000);
    const first = await scanAgentScripts(SESSION);
    rmSync(join(PROJECTS, "repo", "sess", "subagents", "agent-a1.jsonl"));
    expect(ids(await scanAgentScripts(SESSION, first))).toEqual([]);
  });
});

describe("Portkey Home task cache", () => {
  const dir = join(CONFIG_DIR, "home-tasks", "project");
  const path = join(dir, "session.jsonl");
  const [use, result] = workflowLaunch("toolu_w", "wone");
  const launch = `${use}\n${result}\n`;
  const done = line({ type: "user", message: { content: notif("wone", "toolu_w") } });
  beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  });

  test("only new bytes are parsed, even when a launch spans refreshes", async () => {
    const first = `{"note":"⚡"}\n${use}\n`;
    writeFileSync(path, first);
    expect(await pendingScriptsAt(path)).toEqual([]);
    const reads = spyOn(reader, "jsonlLines");
    try {
      appendFileSync(path, result + "\n");
      const [held, concurrent] = await Promise.all([pendingScriptsAt(path), pendingScriptsAt(path)]);
      expect(held[0]?.taskId).toBe("wone");
      expect(concurrent).toEqual(held);
      expect(reads.mock.calls.map(([, start]) => start)).toEqual([Buffer.byteLength(first)]);
      appendFileSync(path, done + "\n");
      expect(await pendingScriptsAt(path)).toEqual([]);
      expect(held[0]?.status).toBe("pending");
    } finally {
      reads.mockRestore();
    }
  });

  test("an unterminated record is visible when valid and reparsed after a split UTF-8 write", async () => {
    const bytes = Buffer.from(launch.replace("judge-vigil", "judge-⚡").trimEnd());
    const split = bytes.indexOf("⚡") + 1;
    writeFileSync(path, bytes.subarray(0, split));
    expect(await pendingScriptsAt(path)).toEqual([]);
    appendFileSync(path, bytes.subarray(split));
    expect((await pendingScriptsAt(path))[0]?.label).toBe("judge-⚡");
    appendFileSync(path, "\n" + done);
    expect(await pendingScriptsAt(path)).toEqual([]);
  });

  test("replacement, truncation and regrowth discard old launches", async () => {
    writeFileSync(path, launch);
    utimesSync(path, 1000, 1000);
    expect((await pendingScriptsAt(path))[0]?.taskId).toBe("wone");
    writeFileSync(path + ".new", launch.replaceAll("wone", "wtwo"));
    utimesSync(path + ".new", 1000, 1000);
    renameSync(path + ".new", path);
    expect((await pendingScriptsAt(path))[0]?.taskId).toBe("wtwo");
    writeFileSync(path, "{}\n".repeat(launch.length));
    expect(await pendingScriptsAt(path)).toEqual([]);
    writeFileSync(path, launch);
    expect((await pendingScriptsAt(path))[0]?.taskId).toBe("wone");
  });

  test("a failed append cannot leave a partly applied completion in the cache", async () => {
    writeFileSync(path, launch);
    expect((await pendingScriptsAt(path))[0]?.taskId).toBe("wone");
    appendFileSync(path, "{}\n");
    const reads = spyOn(reader, "jsonlLines").mockImplementationOnce(async function* () {
      yield done;
      throw new Error("interrupted read");
    });
    try {
      expect(await pendingScriptsAt(path)).toEqual([]);
      expect((await pendingScriptsAt(path))[0]?.taskId).toBe("wone");
    } finally {
      reads.mockRestore();
    }
  });
});

describe("workflowProgress", () => {
  const RUN = join(CONFIG_DIR, "wf-run");
  const fresh = () => {
    rmSync(RUN, { recursive: true, force: true });
    mkdirSync(RUN, { recursive: true });
  };
  const agent = (id: string, phase: string | null, done: boolean, startedAt: number) => {
    writeFileSync(
      join(RUN, `agent-${id}.meta.json`),
      JSON.stringify({ agentType: "workflow-subagent", ...(phase && { workflowPhase: phase }) }),
    );
    utimesSync(join(RUN, `agent-${id}.meta.json`), startedAt / 1000, startedAt / 1000);
    const records = [
      line({ type: "assistant", message: { content: [{ type: "tool_use", id: `so-${id}`, name: "StructuredOutput", input: {} }] } }),
    ];
    if (done)
      records.push(
        line({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: `so-${id}`, content: "Structured output provided successfully" }] },
        }),
      );
    writeFileSync(join(RUN, `agent-${id}.jsonl`), records.join("\n") + "\n");
  };

  const progressOf = async () => {
    const tasks = parseBackgroundTasks(workflowLaunch("toolu_w", "wx", RUN));
    const cached = structuredClone(tasks);
    const [task] = await withWorkflowProgress(tasks);
    expect(tasks).toEqual(cached);
    return task!.progress;
  };

  test("counts finished agents, names the newest agent's phase, and dates the last finish", async () => {
    fresh();
    agent("a1", "Review", true, 1_000_000);
    agent("a2", "Review", false, 2_000_000);
    agent("a3", "Verify", false, 3_000_000);
    utimesSync(join(RUN, "agent-a1.jsonl"), 1_500, 1_500);
    expect(await progressOf()).toEqual({ phase: "Verify", done: 1, lastAt: 1_500_000 });
  });

  test("until an agent finishes, quiet is measured from the launch; a phaseless run has no phase", async () => {
    fresh();
    agent("a1", null, false, 1_000_000);
    expect(await progressOf()).toEqual({ done: 0, lastAt: Date.parse("2026-11-16T20:41:37.603Z") });
  });

  test("a missing run dir leaves the task bare", async () => {
    rmSync(RUN, { recursive: true, force: true });
    expect(await progressOf()).toBeUndefined();
  });
});

describe("backgroundLead", () => {
  const script = (label: string, service?: true) => ({
    toolUseId: label,
    kind: "script" as const,
    label,
    status: "pending" as const,
    ...(service && { service }),
  });

  test("a workflow leads, then a wait, then a service", async () => {
    const wf = { ...parseBackgroundTasks(workflowLaunch("toolu_w", "wlead", "/nonexistent/run"))[0]! };
    expect(await backgroundLead([script("dev server", true), script("Wait for CI"), wf])).toEqual({
      kind: "workflow",
      label: "judge-vigil",
      launchedAt: "2026-11-16T20:41:37.603Z",
    });
    expect(await backgroundLead([script("dev server", true), script("Wait for CI")])).toEqual({ kind: "wait", label: "Wait for CI" });
    expect(await backgroundLead([script("dev server", true)])).toEqual({ kind: "service", label: "dev server" });
    const agent = (label: string) => ({ toolUseId: label, kind: "agent" as const, label, status: "pending" as const });
    expect(await backgroundLead([script("Wait for CI"), agent("Review auth")])).toMatchObject({ kind: "wait" });
    expect(await backgroundLead([script("dev server", true), agent("Review auth"), agent("Trace cookies")])).toEqual({
      kind: "agents",
      label: "Trace cookies",
      count: 2,
    });
    expect(await backgroundLead([])).toBeUndefined();
  });
  test("a stalled workflow leads over a newer healthy one", async () => {
    const run = join(CONFIG_DIR, "wf-lead-stalled");
    rmSync(run, { recursive: true, force: true });
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "agent-a1.meta.json"), "{}");
    writeFileSync(join(run, "agent-a1.jsonl"), line({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } }) + "\n");
    const hourAgo = (Date.now() - 60 * 60_000) / 1000;
    utimesSync(join(run, "agent-a1.jsonl"), hourAgo, hourAgo);
    const stalled = { ...parseBackgroundTasks(workflowLaunch("toolu_s", "wstall", run))[0]!, label: "stalled-run" };
    const healthy = { ...parseBackgroundTasks(workflowLaunch("toolu_h", "whealthy", "/nonexistent/run"))[0]!, label: "healthy-run" };
    expect(await backgroundLead([stalled, healthy])).toMatchObject({ kind: "workflow", label: "stalled-run", progress: { done: 1 } });
  });
});

describe("screenTotal", () => {
  // Claude Code's footer row for a running workflow, in its widest layout.
  const footer = (name: string, done: number, total: number) =>
    `  ◯ ${name}  \x1b[32m▰▰▰▰▱▱▱▱\x1b[0m  ${done}/${total} · 12m03s · ↓ 1.2M tokens`;
  const screen = (...rows: string[]) => ["❯ ", "────────", ...rows, ""].join("\n");

  test.each<[string, string[], string, number, number | undefined]>([
    ["the named workflow's row", [footer("review-auth", 3, 12), footer("judge-vigil", 91, 165)], "review-auth", 3, 12],
    ["a truncated name, by its prefix", [footer("judge-vi…", 91, 165)], "judge-vigil", 91, 165],
    // Same-named runs can't be told apart.
    ["same-named rows that agree", [footer("judge-vigil", 91, 165), footer("judge-vigil", 4, 165)], "judge-vigil", 91, 165],
    ["same-named rows that disagree", [footer("judge-vigil", 91, 165), footer("judge-vigil", 4, 150)], "judge-vigil", 91, undefined],
    ["no row", [], "judge-vigil", 91, undefined],
    ["another workflow's row", [footer("other-run", 91, 165)], "judge-vigil", 91, undefined],
    ["a narrow row with no total", ["  ◯ judge-vigil  ▰▰▰▱  12m03s · ↓ 1.2M tokens"], "judge-vigil", 91, undefined],
    ["a total below what is done", [footer("judge-vigil", 91, 165)], "judge-vigil", 200, undefined],
  ])("%s", (_name, rows, label, done, total) => {
    const wf = { toolUseId: "t", kind: "workflow", label, status: "pending", progress: { done, lastAt: 1 } } as const;
    expect(withScreenTotals([wf], screen(...rows))).toEqual([{ ...wf, progress: { done, lastAt: 1, ...(total && { total }) } }]);
    expect(wf.progress).toEqual({ done, lastAt: 1 }); // a copy: tasks are cached
  });
});
