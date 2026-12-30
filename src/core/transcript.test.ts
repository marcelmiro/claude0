import { describe, test, expect } from "bun:test";
import { parseTranscript, parseActiveBranch, recordProse } from "./transcript";
import type { RecordBlock, RecordContent, TranscriptBlock, TranscriptRecord, TranscriptTurn } from "../types";
import { fixture } from "../../test/helpers/fixture";

type Extra = Partial<TranscriptRecord>;
const user = (content: RecordContent, extra: Extra = {}): TranscriptRecord => ({
  type: "user",
  message: { role: "user", content },
  ...extra,
});
const reply = (content: string | RecordBlock[], extra: Extra = {}): TranscriptRecord => ({
  type: "assistant",
  message: { role: "assistant", content: typeof content === "string" ? [{ type: "text", text: content }] : content },
  ...extra,
});
const queued = (prompt: RecordContent, extra: Extra = {}, commandMode = "prompt"): TranscriptRecord => ({
  type: "attachment",
  attachment: { type: "queued_command", prompt, commandMode },
  ...extra,
});
const jsonl = (records: TranscriptRecord[]) => records.map((r) => JSON.stringify(r));

const text = (words: string): TranscriptBlock => ({ type: "text", text: words });
const texts = (turns: TranscriptTurn[]) => turns.flatMap((t) => t.content.flatMap((b) => (b.type === "text" ? [b.text] : [])));

test("a real log, its last line half-written: every turn in order, a result under its call's id", () => {
  const turns = parseTranscript(fixture("transcripts/approved-tool.jsonl") + '\n{"type":"assistant","message":{"role":"assista');
  const id = "toolu_01LqXQE97KmTJoTDuPPqkBLA";
  expect(turns.map((t) => [t.role, ...t.content])).toEqual([
    ["user", text("Run the bash command: touch /tmp/spike-perm-test.txt")],
    ["assistant", text("I'll run that command.")],
    [
      "assistant",
      { type: "tool_use", id, name: "Bash", input: { command: "touch /tmp/spike-perm-test.txt", description: "Create empty test file" } },
    ],
    ["user", { type: "tool_result", tool_use_id: id, content: "(Bash completed with no output)", is_error: false }],
    ["assistant", text("Done. Created `/tmp/spike-perm-test.txt`.")],
  ]);
  expect(turns[0]!.at).toBe("2026-06-25T16:46:53.945Z");
});

const delivery = (block: string) =>
  `Another Claude session sent a message:\n${block}\n\nThis came from another Claude session — not typed by your user.`;
const peer = (name: string, body: string) =>
  `<cross-session-message from="uds:/run/user/1001/cc-socks/749591.sock" hop-chain="9d6f" from-name="${name}" from-mode="prompting">\n${body}\n</cross-session-message>`;
const notice = (status: string, summary: string) =>
  `<task-notification>\n<status>${status}</status>\n${summary && `<summary>${summary}</summary>\n`}</task-notification>`;
const image: RecordBlock = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
const said = (words: string): TranscriptTurn => ({ role: "user", content: [text(words)] });
const sent = (...teammate: NonNullable<TranscriptTurn["teammate"]>): TranscriptTurn => ({ role: "user", content: [], teammate });

test.each<[string, TranscriptRecord[], TranscriptTurn[]]>([
  [
    "an image's bytes stay in the file; the block says where, when the record can be found again",
    [user([{ type: "text", text: "[Image #1] look" }, image], { uuid: "u-1" }), user([image])],
    [
      { role: "user", content: [text("[Image #1] look"), { type: "image", ref: "u-1/1" }] },
      { role: "user", content: [{ type: "image" }] },
    ],
  ],
  [
    "the words Claude ends a turn with close it; what it says before a tool doesn't",
    [
      { type: "assistant", message: { content: [{ type: "text", text: "Looking." }], stop_reason: "tool_use" } },
      { type: "assistant", message: { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
    ],
    [
      { role: "assistant", content: [text("Looking.")] },
      { role: "assistant", content: [text("Done.")], closing: true },
    ],
  ],
  [
    "a refused tool's result is an error",
    [user([{ type: "tool_result", tool_use_id: "x", is_error: true, content: "rejected" }])],
    [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: "rejected" }] }],
  ],
  [
    "a slash command is one turn; its caveat, its output and a skill's body are none",
    [
      user("<local-command-caveat>Caveat: ...</local-command-caveat>", { isMeta: true }),
      user("<command-name>/compact</command-name>\n  <command-message>compact</command-message>\n  <command-args></command-args>"),
      user("<local-command-stdout>Compacted</local-command-stdout>"),
      user(
        "<command-message>x:retro</command-message>\n<command-name>/x:retro</command-name>\n<command-args>fix the review</command-args>",
      ),
      user("Base directory for this skill: /x\n\n# Skill", { isMeta: true }),
    ],
    [
      { role: "user", content: [], command: "/compact" },
      { role: "user", content: [], command: "/x:retro fix the review" },
    ],
  ],
  [
    // As Claude Code first writes a queued one.
    "a bare slash command is a command; a prompt that opens with a path is not",
    [user("/compact"), user("/loop 10m /pr-triage"), user("/tmp/x is broken")],
    [
      { role: "user", content: [], command: "/compact" },
      { role: "user", content: [], command: "/loop 10m /pr-triage" },
      said("/tmp/x is broken"),
    ],
  ],
  [
    "prose that quotes a tag stays prose",
    [
      reply("It was recorded as `<command-name>/x:retro</command-name>`."),
      user("why is `<command-name>/x:retro</command-name>` here?"),
      user('look at this: <teammate-message teammate_id="x">hi</teammate-message>'),
      user(`parse these correctly:\n${peer("x", "hi")}\n\nthey show as my messages`),
    ],
    [
      { role: "assistant", content: [text("It was recorded as `<command-name>/x:retro</command-name>`.")] },
      said("why is `<command-name>/x:retro</command-name>` here?"),
      said('look at this: <teammate-message teammate_id="x">hi</teammate-message>'),
      said(`parse these correctly:\n${peer("x", "hi")}\n\nthey show as my messages`),
    ],
  ],
  [
    // As Claude Code 2.1.330 records a long paste, which every long send from the phone is.
    "a pasted prompt is its text",
    [
      user('\n\n<pasted_content id="07a9">\nline one\n\nline two\n</pasted_content id="07a9">\n'),
      user([{ type: "text", text: 'see this:\n\n<pasted_content id="ab12">\npasted\n</pasted_content id="ab12">\n' }]),
    ],
    [said("line one\n\nline two"), said("see this:\n\npasted")],
  ],
  [
    // Claude Code writes it itself on resume, and the model says it too.
    "'No response requested.' is hidden",
    [reply("No response requested."), reply("A real reply.")],
    [{ role: "assistant", content: [text("A real reply.")] }],
  ],
  [
    "a ! command and its output are one turn, whichever tags it has; an output without its command is none",
    [
      user("<bash-stdout>orphan</bash-stdout><bash-stderr></bash-stderr>"),
      user("<bash-input>git status</bash-input>"),
      user("<bash-stdout>On branch main\nnothing to commit</bash-stdout><bash-stderr></bash-stderr>"),
      user("<bash-stdout>a stray second output</bash-stdout>"),
      user("<bash-input> ls </bash-input>"),
      user("<bash-stderr>boom</bash-stderr>"),
      user("<bash-input>killed</bash-input>"),
    ],
    [
      { role: "user", content: [], bash: { command: "git status", stdout: "On branch main\nnothing to commit", stderr: "" } },
      { role: "user", content: [], bash: { command: "ls", stdout: "", stderr: "boom" } },
      { role: "user", content: [], bash: { command: "killed", stdout: "", stderr: "" } },
    ],
  ],
  [
    "a teams delivery is one entry per message, its summary from the tag or the JSON body",
    [
      user(
        delivery(
          '<teammate-message teammate_id="std" color="green">\n{"type":"idle_notification","summary":"[to main] 2 findings"}\n</teammate-message>\n\n' +
            '<teammate-message teammate_id="p0" color="blue" summary="no P0 findings">\nplain text report\n</teammate-message>',
        ),
      ),
    ],
    [
      sent(
        {
          id: "std",
          color: "green",
          summary: "[to main] 2 findings",
          body: '{"type":"idle_notification","summary":"[to main] 2 findings"}',
        },
        { id: "p0", color: "blue", summary: "no P0 findings", body: "plain text report" },
      ),
    ],
  ],
  [
    "an agent's message, with the usual line above it or bare",
    [
      user(delivery('<agent-message from="converter">\nWhat will it look like?\nMore detail.\n</agent-message>')),
      user('<agent-message from="client-inventory">\n# Report\n\nfindings…\n</agent-message>'),
    ],
    [
      sent({ id: "converter", summary: "", body: "What will it look like?\nMore detail." }),
      sent({ id: "client-inventory", summary: "", body: "# Report\n\nfindings…" }),
    ],
  ],
  [
    "a subagent's hand-back is only its report, un-indented",
    [
      user(
        delivery(
          '<agent-message from="a252">\n[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n' +
            "  I surveyed the wiki.\n  \n  - **Stack:** Next.js\n    - nested\n</agent-message>",
        ),
      ),
    ],
    [sent({ id: "a252", summary: "", body: "I surveyed the wiki.\n\n- **Stack:** Next.js\n  - nested" })],
  ],
  [
    // `queued`: Claude's /rewind picker lists neither an isMeta record nor an attachment.
    "a delivery taken from the queue is no rewind point; a peer session goes by its name, not its socket",
    [
      user(delivery(peer("throxy-8a", "Ack.\n\n- one")), { isMeta: true, origin: { kind: "peer" } }),
      user([{ type: "text", text: delivery(peer("throxy-8a", "Ack.")) }], { isMeta: true }),
      queued(peer("pulse-3b", "Nothing collides.")),
      queued(delivery('<teammate-message teammate_id="std" color="green" summary="done">report</teammate-message>')),
    ],
    [
      { ...sent({ id: "throxy-8a", summary: "", body: "Ack.\n\n- one" }), queued: true },
      { ...sent({ id: "throxy-8a", summary: "", body: "Ack." }), queued: true },
      { ...sent({ id: "pulse-3b", summary: "", body: "Nothing collides." }), queued: true },
      { ...sent({ id: "std", color: "green", summary: "done", body: "report" }), queued: true },
    ],
  ],
  [
    "a background task's end is its summary, failed by its status and never by its words",
    [
      user(notice("completed", 'Agent "bench &amp; score" finished')),
      user(notice("completed", "")),
      user(notice("failed", "Agent x finished")),
      user(notice("stopped", "Background shell command didn't finish")),
      user(notice("completed", "the failed-tests job finished")),
    ],
    [
      { role: "user", content: [], taskNotice: 'Agent "bench & score" finished' },
      { role: "user", content: [], taskNotice: "Background task finished" },
      { role: "user", content: [], taskNotice: "Agent x finished", taskFailed: true },
      { role: "user", content: [], taskNotice: "Background shell command didn't finish", taskFailed: true },
      { role: "user", content: [], taskNotice: "the failed-tests job finished" },
    ],
  ],
  [
    "a compaction's summary is marked and keeps its text",
    [user("This session is being continued…\n\nSummary: did X.", { isCompactSummary: true })],
    [{ ...said("This session is being continued…\n\nSummary: did X."), compactSummary: true }],
  ],
  [
    "a message queued mid-turn is a user turn, its image included; a task notification there is none",
    [
      queued("queued msg"),
      queued([{ type: "text", text: "[Image #3] working shows gaps" }, image], { uuid: "q" }),
      queued("<task-notification>\n<task-id>b1</task-id>", {}, "task-notification"),
    ],
    [
      { ...said("queued msg"), queued: true },
      { role: "user", content: [text("[Image #3] working shows gaps"), { type: "image", ref: "q/1" }], queued: true },
    ],
  ],
])("parseTranscript: %s", (_, records, turns) => {
  expect(parseTranscript(jsonl(records))).toEqual(turns);
});

test("Claude Code's turn number goes to the deliveries that started the turn with it, not to a notice long before", () => {
  // As in real transcripts: a batch is dequeued within 24ms and only its last record is numbered, and
  // a subagent's completion notice can land just after the turn its hand-back started has ended.
  const at = (time: string) => ({ timestamp: `2026-12-20T${time}Z` });
  const done = delivery('<teammate-message teammate_id="a" summary="done">done</teammate-message>');
  const records = [
    user("go", { ...at("16:10:00.000"), turnPosition: { turnIndex: 20 } }),
    reply("launching", at("16:11:59.500")),
    user(notice("completed", "one done"), at("16:12:00.000")),
    user(notice("completed", "two done"), at("16:12:00.010")),
    user(done, { ...at("16:12:00.024"), turnPosition: { turnIndex: 21 } }),
    reply("all done", at("16:13:22.620")),
    user(notice("completed", "late"), at("16:13:22.683")),
    user(done, { ...at("16:27:51.240"), turnPosition: { turnIndex: 87 } }),
  ];
  expect(parseTranscript(jsonl(records)).map((t) => t.turnIndex)).toEqual([20, undefined, 21, 21, 21, undefined, undefined, 87]);
});

const on = (uuid: string, parentUuid: string | null, extra: Extra = {}): Extra => ({ uuid, parentUuid, ...extra });
const start = [user("first", on("a", null)), reply("reply", on("b", "a"))];

test.each<[string, TranscriptRecord[], string[]]>([
  ["leaves out a rewound branch", [...start, user("abandoned", on("c", "b")), user("kept", on("d", "b"))], ["first", "reply", "kept"]],
  [
    "leaves out a subagent's records",
    [
      ...start,
      user("its prompt", on("s1", "b", { isSidechain: true })),
      user("follow up", on("c", "b")),
      reply("its reply", on("s2", "s1", { isSidechain: true })),
    ],
    ["first", "reply", "follow up"],
  ],
  [
    "walks through a queued message",
    [...start, queued("queued", on("q", "b")), reply("done", on("c", "q"))],
    ["first", "reply", "queued", "done"],
  ],
  [
    "ends on a queued message, never on a notification",
    [...start, queued("queued", on("q", "b")), queued("<task-notification>x", on("n", "q"), "task-notification")],
    ["first", "reply", "queued"],
  ],
  [
    "keeps what follows a parent that isn't in the file",
    [user("head", on("a", "missing")), reply("reply", on("b", "a"))],
    ["head", "reply"],
  ],
  ["reads a log from before records had ids in file order", [user("hi"), reply("hello")], ["hi", "hello"]],
  ["has nothing for a log with no conversation", [{ type: "system", subtype: "x" }], []],
])("parseActiveBranch: %s", (_, records, shown) => {
  expect(texts(parseActiveBranch(jsonl(records)))).toEqual(shown);
});

test("parseActiveBranch folds a ! command and its output", () => {
  const records = [
    ...start,
    user("<bash-input>ls</bash-input>", on("c", "b")),
    user("<bash-stdout>file.txt</bash-stdout><bash-stderr></bash-stderr>", on("d", "c")),
    reply("one file", on("e", "d")),
  ];
  expect(parseActiveBranch(jsonl(records)).map((t) => t.bash)).toEqual([
    undefined,
    undefined,
    { command: "ls", stdout: "file.txt", stderr: "" },
    undefined,
  ]);
});

describe("messages an interrupt submits off the branch", () => {
  const at = (seconds: string) => ({ timestamp: `2026-11-18T01:04:${seconds}Z` });
  const MARKER = "[Request interrupted by user for tool use]";
  // As Claude Code 2.1.327 writes it (captured live): the queued prompts hang off the interrupted
  // tool_use, beside the rejected tool_result, linked through an attachment.
  const interrupted = (...submitted: TranscriptRecord[]) => [
    user("run slow.sh", on("p", null, at("44.799"))),
    reply([{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "./slow.sh" } }], on("tu", "p", at("46.508"))),
    ...submitted,
    user([{ type: "tool_result", tool_use_id: "toolu_1", content: "The user doesn't want to proceed" }], on("tr", "tu", at("57.016"))),
    user([{ type: "text", text: MARKER }], on("mk", "tr", at("57.018"))),
    reply("e1 e2", on("re", "mk", at("59.258"))),
  ];
  const both = interrupted(
    user("say e1", on("q1", "tu", at("57.005"))),
    { type: "attachment", attachment: { type: "total_tokens_reminder" }, ...on("att", "q1", at("57.005")) },
    user("say e2", on("q2", "att", at("57.006"))),
  );
  const before = Date.parse("2026-11-18T01:00:00Z");

  test.each<[string, TranscriptRecord[], number | null, string[]]>([
    ["show after the marker, while the process that has them runs", both, before, ["run slow.sh", MARKER, "say e1", "say e2", "e1 e2"]],
    ["are gone once no process runs", both, null, ["run slow.sh", MARKER, "e1 e2"]],
    ["are gone after a resume", both, Date.parse("2026-11-18T01:10:00Z"), ["run slow.sh", MARKER, "e1 e2"]],
    [
      "are not an old rewound prompt beside the tool",
      interrupted(user("abandoned", on("old", "tu", at("47.000")))),
      before,
      ["run slow.sh", MARKER, "e1 e2"],
    ],
    [
      // Esc before the reply starts leaves p0 a bare leaf, and the re-send p1 forks past it. The marker
      // after p1 follows no tool_result.
      "are not a reverted prompt whose re-send was interrupted",
      [
        ...start,
        user("fix the thing", on("p0", "b", at("20.000"))),
        user("fix the thing", on("p1", "b", at("20.900"))),
        user([{ type: "text", text: "[Request interrupted by user]" }], on("mk", "p1", at("21.800"))),
      ],
      before,
      ["first", "reply", "fix the thing", "[Request interrupted by user]"],
    ],
  ])("%s", (_, records, liveSince, shown) => {
    expect(texts(parseActiveBranch(jsonl(records), liveSince))).toEqual(shown);
  });
});

describe("a compaction", () => {
  const boundary = (extra: Extra = {}): TranscriptRecord => ({
    type: "system",
    subtype: "compact_boundary",
    uuid: "cb",
    parentUuid: null,
    logicalParentUuid: "b",
    compactMetadata: { trigger: "manual" },
    ...extra,
  });
  const summary = (extra: Extra = {}) => user("the summary", on("sum", "cb", { isCompactSummary: true, ...extra }));
  const caveat = (parent: string, extra: Extra = {}) =>
    user("<local-command-caveat>Caveat</local-command-caveat>", on("cav", parent, { isMeta: true, ...extra }));
  const COMPACT = "<command-name>/compact</command-name><command-args>keep the API notes</command-args>";
  const compact = { trigger: "manual", command: "/compact keep the API notes" } as const;
  const whole = ["first", "reply", "the summary", "next"];

  test.each<[string, TranscriptRecord[], string[], TranscriptTurn["compact"]]>([
    [
      "keeps the turns before it, and carries the /compact written after its summary",
      [
        ...start,
        boundary({ compactMetadata: { trigger: "manual", preTokens: 412000, postTokens: 19000 } }),
        summary(),
        caveat("sum"),
        user(COMPACT, on("c", "cav")),
        user("next", on("n", "c")),
      ],
      whole,
      { ...compact, preTokens: 412000, postTokens: 19000 },
    ],
    [
      "folds in the bare text a queued /compact leaves before it too",
      [
        ...start,
        user("/compact keep the API notes", on("q", "b")),
        boundary({ logicalParentUuid: "q" }),
        summary(),
        user("next", on("n", "sum")),
      ],
      whole,
      compact,
    ],
    [
      // Claude Code 2.1.355 on a freshly forked session.
      "is reached when its /compact hangs off the turn before it",
      [
        ...start,
        boundary(),
        summary({ promptId: "p1" }),
        caveat("b", { promptId: "p1" }),
        user(COMPACT, on("c", "cav", { promptId: "p1" })),
        user("next", on("n", "c", { promptId: "p2" })),
      ],
      whole,
      compact,
    ],
    [
      "is left out when rewound to just before it",
      [...start, boundary(), summary({ promptId: "p1" }), user("next", on("n", "b", { promptId: "p2" }))],
      ["first", "reply", "next"],
      undefined,
    ],
    [
      "finds its /compact past the replies it kept after its summary",
      [
        boundary({ logicalParentUuid: undefined }),
        summary({ timestamp: "2026-12-03T20:00:17.600Z" }),
        reply("kept reply", on("k", "sum", { timestamp: "2026-12-03T12:44:25.578Z" })),
        user(COMPACT, on("c", "k", { timestamp: "2026-12-03T19:59:09.838Z" })),
        user("next", on("n", "c", { timestamp: "2026-12-03T20:05:00.000Z" })),
      ],
      ["the summary", "kept reply", "next"],
      compact,
    ],
    [
      "Claude started takes no command from the turn after it",
      [
        ...start,
        boundary({ compactMetadata: { trigger: "auto", preTokens: 472000, postTokens: 27000 } }),
        summary(),
        user("<command-name>/pr-triage</command-name>", on("c", "sum")),
        user("next", on("n", "c")),
      ],
      whole,
      { trigger: "auto", preTokens: 472000, postTokens: 27000 },
    ],
    [
      "takes no command from a /compact typed after the conversation went on",
      [
        ...start,
        boundary({ compactMetadata: { trigger: "auto", preTokens: 472000, postTokens: 27000 } }),
        summary({ timestamp: "2026-12-03T20:00:00.000Z" }),
        reply("later reply", on("k", "sum", { timestamp: "2026-12-03T20:05:00.000Z" })),
        user(COMPACT, on("c", "k", { timestamp: "2026-12-03T20:06:00.000Z" })),
      ],
      ["first", "reply", "the summary", "later reply"],
      { trigger: "auto", preTokens: 472000, postTokens: 27000 },
    ],
    // The newest mainline record before it, so never the subagent's.
    ...["phantom", undefined].map((logicalParentUuid): [string, TranscriptRecord[], string[], TranscriptTurn["compact"]] => [
      `finds its way back when the turn before it is named ${logicalParentUuid ? "wrongly" : "nowhere"}`,
      [...start, user("subagent noise", on("s", "b", { isSidechain: true })), boundary({ logicalParentUuid }), summary()],
      ["first", "reply", "the summary"],
      { trigger: "manual" },
    ]),
  ])("%s", (_, records, shown, info) => {
    const turns = parseActiveBranch(jsonl(records));
    expect(texts(turns)).toEqual(shown);
    expect(turns.find((t) => t.compactSummary)?.compact).toEqual(info);
    // A command that isn't the compaction's stays a turn of its own.
    expect(turns.filter((t) => t.command)).toHaveLength(info?.trigger === "auto" ? 1 : 0);
  });
});

test.each<[string, TranscriptRecord | null, string]>([
  ["a typed prompt", user("fix the login flow"), "fix the login flow"],
  ["a queued prompt", queued("also check auth"), "also check auth"],
  [
    "a reply's text blocks, no thinking or tool input",
    reply([
      { type: "thinking", thinking: "hm" },
      { type: "text", text: "one" },
      { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } },
      { type: "text", text: "two" },
    ]),
    "one\ntwo",
  ],
  ["not a tool result", user([{ type: "tool_result", tool_use_id: "t", content: "output" }]), ""],
  ["not a compaction summary", user("This session is being continued…", { isCompactSummary: true }), ""],
  ["not an interrupt marker", user([{ type: "text", text: "[Request interrupted by user for tool use]" }]), ""],
  ["not a hidden record", user("Base directory for this skill", { isMeta: true }), ""],
  ["not a line that didn't parse", null, ""],
])("search indexes %s", (_, record, prose) => {
  expect(recordProse(record)).toBe(prose);
});
