/**
 * The phone's session actions, from the HTTP request to Claude's own files and back, in a real tmux
 * (docs/testing.md). Every prompt is one a real model follows, since `bun run test:claude` runs this file
 * against the installed Claude.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { isRecord } from "../core/parse";
import { projectDirName } from "../core/project-dir";
import { REAL, startSandbox, until, type ClaudeSession, type Sandbox } from "./sandbox";

const say = (word: string) => `Reply with just: ${word}`;
const COUNT = "Count slowly from 1 to 1000, one number per line, no tools.";
const COLOUR =
  'Use the AskUserQuestion tool now to ask me one single-select question "Which colour?" with options Red, Green, Blue. After I answer, reply with only the colour.';
const touch = (file: string) => `Run exactly this Bash command: touch ${file} && echo made-${file}`;

if (!REAL) setDefaultTimeout(60_000);

/** What the box holds, its marker and wrap removed; null when no box is on screen. */
async function boxText(s: ClaudeSession): Promise<string | null> {
  const lines = (await s.show()).split("\n");
  const bottom = lines.findLastIndex((l) => /^─{20,}\s*$/.test(l));
  const top = lines.slice(0, Math.max(bottom, 0)).findLastIndex((l) => /^─{20,}/.test(l));
  if (top < 0) return null;
  const rows = lines.slice(top + 1, bottom).map((l) => l.replace(/^[❯!][\s\u00a0]?|^ {2}/, "").trimEnd());
  return rows.join("\n");
}
const boxHolds = (s: ClaudeSession, text: string) => until(`the box to hold "${text}"`, async () => (await boxText(s)) === text, s.show);

/** The card the phone would answer. */
const card = (s: ClaudeSession, kind: "openQuestion" | "approval") =>
  until(
    `the ${kind} card`,
    async () => {
      const it = (await s.transcript())[kind];
      const id = isRecord(it) ? (it.toolUseId ?? it.tool_use_id) : undefined;
      return typeof id === "string" ? id : null;
    },
    s.show,
  );

describe("nobody is watching from the phone", () => {
  let box: Sandbox;
  beforeAll(async () => {
    box = await startSandbox();
  });
  afterAll(() => box?.stop());

  test.concurrent("messages are typed in and the answers come back, in order", async () => {
    const s = await box.open();
    expect(await s.message(say("FIRST"))).toEqual({ ok: true });
    await s.says("assistant: FIRST");
    expect(await s.message(`- it's "quoted" $HOME \`ls\` ünï 🙂\n  indented\n\n${say("SECOND")}`)).toEqual({ ok: true });
    await s.says("assistant: SECOND");
    expect(await s.thread()).toEqual([
      `user: ${say("FIRST")}`,
      "assistant: FIRST",
      `user: - it's "quoted" $HOME \`ls\` ünï 🙂\n  indented\n\n${say("SECOND")}`,
      "assistant: SECOND",
    ]);
  });

  test.concurrent("messages sent at the same moment never mix their keys", async () => {
    const s = await box.open();
    const words = ["ONE", "TWO", "THREE"];
    for (const r of await Promise.all(words.map((w) => s.message(say(w))))) expect(r).toMatchObject({ ok: true });
    const said = async () => (await s.thread()).filter((l) => l.startsWith("assistant")).join("\n");
    // In any order, and Claude answers those it queued in one turn.
    await until(
      "three answers",
      async () => {
        const answers = await said();
        return words.every((w) => answers.includes(w));
      },
      said,
    );
    const sent = (await s.thread()).filter((l) => l.startsWith("user"));
    expect(sent.toSorted()).toEqual(words.map((w) => `user: ${say(w)}`).toSorted());
  });

  test.concurrent("a message to a running Claude waits its turn, and Stop hands over to it", async () => {
    const s = await box.open();
    await s.message(COUNT);
    await s.sees(/^ +\d+$/m);
    expect(await s.message(say("QUEUED"))).toMatchObject({ ok: true });
    expect(await s.send("interrupt")).toEqual({ ok: true, stopped: { outcome: "queued" } });
    await s.says("assistant: QUEUED");
  });

  test.concurrent("Stop mid-answer keeps what was said", async () => {
    const s = await box.open();
    await s.message(COUNT);
    await s.sees(/^ +\d+$/m);
    expect(await s.send("interrupt")).toEqual({ ok: true, stopped: { outcome: "kept" } });
    await boxHolds(s, "");
    expect(await s.message(say("AFTER"))).toEqual({ ok: true });
    await s.says("assistant: AFTER");
  });

  test.concurrent("Stop right behind a send waits for its keys, and an unanswered prompt goes back to the phone", async () => {
    const s = await box.open();
    const sent = s.message(COUNT);
    await Bun.sleep(20); // the phone's two requests leave in this order
    const stopped = await s.send("interrupt");
    expect(await sent).toEqual({ ok: true });
    expect(stopped).toMatchObject({ ok: true, stopped: { outcome: "reverted", text: COUNT } });
    expect(await s.send("clear-input", { at: await s.at(COUNT) })).toEqual({ ok: true });
    await boxHolds(s, "");
    expect(await s.thread()).toEqual([]);
    expect(await s.message(say("INSTEAD"))).toEqual({ ok: true });
    await s.says("assistant: INSTEAD");
    expect(await s.thread()).toEqual([`user: ${say("INSTEAD")}`, "assistant: INSTEAD"]);
  });

  test.concurrent("a message to a Claude that has exited is refused, never run by the shell it left", async () => {
    const s = await box.open();
    await s.keys("C-c");
    await Bun.sleep(300);
    await s.keys("C-c");
    await s.sees(/^\$/m);
    expect(await s.message("touch ran-in-shell")).toEqual({ ok: false, reason: "no-pane" });
    await Bun.sleep(300);
    expect(existsSync(`${box.paths.project}/ran-in-shell`)).toBe(false);
  });

  describe("text left in the terminal's box", () => {
    test.concurrent("is cut by a send, an effort switch and a rewind, and Ctrl+Y still has it", async () => {
      const s = await box.open();
      await s.type("half a thought");
      expect(await s.message(say("OVER"))).toEqual({ ok: true });
      await s.says("assistant: OVER");
      await boxHolds(s, "");
      await s.keys("C-y");
      await boxHolds(s, "half a thought");
      expect(await s.send("config", { effort: "low" })).toMatchObject({ ok: true });
      await boxHolds(s, "");
      await s.type("another");
      expect(await s.rewind(say("OVER"))).toEqual({ ok: true });
      await boxHolds(s, say("OVER"));
      expect(await s.message(say("INSTEAD"))).toEqual({ ok: true });
      await s.says("assistant: INSTEAD");
      expect(await s.thread()).toEqual([`user: ${say("INSTEAD")}`, "assistant: INSTEAD"]);
    });

    test.concurrent("taller than the window is cut whole", async () => {
      const s = await box.open();
      await s.typeRows(Array.from({ length: 50 }, (_, i) => `draft ${i}`));
      await s.sees(/draft 49/);
      expect(await s.message(say("TALL"))).toEqual({ ok: true });
      await s.says("assistant: TALL");
      await boxHolds(s, "");
      expect(await s.thread()).toEqual([`user: ${say("TALL")}`, "assistant: TALL"]);
    });

    test.concurrent("in shell mode is never run by a send", async () => {
      const s = await box.open();
      await s.type("!");
      await s.type("touch ran-from-draft");
      expect(await s.message(say("SHELL"))).toEqual({ ok: true });
      await s.says("assistant: SHELL");
      await boxHolds(s, "");
      expect(existsSync(`${box.paths.project}/ran-from-draft`)).toBe(false);
    });

    test.concurrent("stashed there comes back on a send, and is never sent with the next", async () => {
      const s = await box.open();
      await s.type("the stashed one");
      await s.keys("C-s");
      await s.sees(/draft stashed/);
      expect(await s.message(say("FIRST"))).toEqual({ ok: true });
      await s.says("assistant: FIRST");
      await boxHolds(s, "the stashed one");
      expect(await s.message(say("SECOND"))).toEqual({ ok: true });
      await s.says("assistant: SECOND");
      expect(await s.thread()).toEqual([`user: ${say("FIRST")}`, "assistant: FIRST", `user: ${say("SECOND")}`, "assistant: SECOND"]);
    });
  });

  test.concurrent("the phone switches model and effort, and reads both back off the screen", async () => {
    const s = await box.open();
    for (const [change, line] of [
      [{ model: "opus[1m]" }, /^Set model to Opus/],
      [{ model: "sonnet" }, /^Set model to Sonnet/],
      [{ effort: "ultracode" }, /^Ultracode on \(this session only\)/],
      [{ effort: "high" }, /^Set effort level to high/],
    ] as const) {
      const r = await s.send("config", change);
      expect(isRecord(r) ? String(r.line ?? r.reason) : "").toMatch(line);
    }
    await until(
      "Sonnet at high",
      async () => {
        const { model, effort } = await s.transcript();
        return model === "sonnet" && effort === "high";
      },
      s.show,
    );
  });

  test.concurrent("a rewind drops the turns after the prompt, and the next message goes on from there", async () => {
    const s = await box.open();
    for (const w of ["KEPT", "DROPPED"]) {
      await s.message(say(w));
      await s.says(`assistant: ${w}`);
    }
    expect(await s.rewind(say("DROPPED"), "Another prompt")).toEqual({
      ok: false,
      reason: "rewind-mismatch",
    });
    await boxHolds(s, "");
    expect(await s.rewind(say("DROPPED"))).toEqual({ ok: true });
    await boxHolds(s, say("DROPPED"));
    expect(await s.message(say("INSTEAD"))).toEqual({ ok: true });
    await s.says("assistant: INSTEAD");
    expect(await s.thread()).toEqual([`user: ${say("KEPT")}`, "assistant: KEPT", `user: ${say("INSTEAD")}`, "assistant: INSTEAD"]);
  });

  test.concurrent("a stopped tool is over once its message is rewound, and the next rewind counts without that message", async () => {
    const s = await box.open();
    for (const w of ["KEPT", "FIRST"]) {
      await s.message(say(w));
      await s.says(`assistant: ${w}`);
    }
    const run = "Run exactly this Bash command: touch ran"; // Claude asks for no leave to read or print
    await s.message(run);
    await s.sees(/Do you want to proceed/);
    await s.keys("Escape");
    await s.says("user: [Request interrupted by user for tool use]");
    expect((await s.transcript()).pendingTool).toBeDefined();
    expect(await s.rewind(run)).toEqual({ ok: true });
    expect((await s.transcript()).pendingTool).toBeUndefined();
    expect(await s.thread()).toEqual([`user: ${say("KEPT")}`, "assistant: KEPT", `user: ${say("FIRST")}`, "assistant: FIRST"]);
    expect(await s.rewind(say("FIRST"))).toEqual({ ok: true });
    expect(await s.thread()).toEqual([`user: ${say("KEPT")}`, "assistant: KEPT"]);
  });

  for (const rows of [11, 60])
    test.concurrent(`a rewound prompt ${rows} rows tall gives way to the next message`, async () => {
      const s = await box.open();
      const list = `Reply with just OK. Ignore this list:\n${Array.from({ length: rows }, (_, i) => `row ${i}`).join("\n")}`;
      await s.message(list);
      await s.says("assistant: OK");
      expect(await s.rewind(list)).toEqual({ ok: true });
      await s.sees(new RegExp(`row ${rows - 1}\\s+─`));
      expect(await s.message(say("NEXT"))).toEqual({ ok: true });
      await s.says("assistant: NEXT");
      expect(await s.thread()).toEqual([`user: ${say("NEXT")}`, "assistant: NEXT"]);
    });

  test.concurrent("an offer Claude draws above its input box is the phone's to answer, and takes no message", async () => {
    const s = await box.open({ mode: "auto" });
    await s.message(say("FIRST"));
    await s.says("assistant: FIRST");
    const dialog = await until("the offer's card", async () => (await s.transcript()).dialog, s.show);
    expect(dialog).toMatchObject({ options: ["Yes", "Not now", "Don't show again"], cursor: 0 });
    expect(await s.message(say("SECOND"))).toEqual({ ok: false, reason: "no-input-box" });
    expect(await s.show()).toContain("❯ 1. Yes");
    expect(await s.send("dialog", { dismiss: true })).toEqual({ ok: true });
    await until("the offer to go", async () => !(await s.transcript()).dialog, s.show);
    expect(await s.message(say("SECOND"))).toEqual({ ok: true });
    await s.says("assistant: SECOND");
  });

  test.concurrent("a message the box doesn't take is refused, not reported as sent", async () => {
    const s = await box.open();
    // On an empty box Claude opens its shortcuts instead of typing it.
    expect(await s.message("?")).toEqual({ ok: false, reason: "not-typed" });
    expect(await s.message(say("NEXT"))).toEqual({ ok: true });
    await s.says("assistant: NEXT");
    expect(await s.thread()).toEqual([`user: ${say("NEXT")}`, "assistant: NEXT"]);
  });

  test.concurrent("the phone answers a question open on the Mac's screen", async () => {
    const s = await box.open();
    await s.message(COLOUR);
    await s.sees(/enter to select/i);
    expect(await s.message("not while a question is open")).toEqual({ ok: false, reason: "no-input-box" });
    const toolUseId = await card(s, "openQuestion");
    expect(await s.send("answer", { selections: [1], toolUseId: "toolu_stale" })).toMatchObject({ ok: false });
    expect(await s.send("answer", { selections: [1], toolUseId })).toMatchObject({ ok: true });
    await s.says("assistant: Green");
    await boxHolds(s, "");
  });

  test.concurrent("the phone answers a permission prompt open on the Mac's screen", async () => {
    const s = await box.open();
    await s.message(touch("allowed"));
    await s.sees(/do you want to proceed/i);
    expect(await s.send("decision", { decision: "allow", toolUseId: await card(s, "approval") })).toMatchObject({ ok: true });
    await until("the command to run", () => existsSync(`${box.paths.project}/allowed`), s.show);
    await s.idle();
    await s.message(touch("refused"));
    await s.sees(/do you want to proceed/i);
    expect(await s.send("decision", { decision: "deny", toolUseId: await card(s, "approval") })).toMatchObject({ ok: true });
    await boxHolds(s, "");
    expect(existsSync(`${box.paths.project}/refused`)).toBe(false);
  });

  test.concurrent("Done closes the window, and Restore brings the conversation back", async () => {
    const s = await box.open();
    await s.message(say("REMEMBERED"));
    await s.says("assistant: REMEMBERED");
    expect(await s.send("archive")).toMatchObject({ ok: true });
    await until("the window to close", async () => !(await box.tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n").includes(s.pane));
    expect(await s.message("anyone there?")).toEqual({ ok: false, reason: "no-pane" });
    // Two devices at once: one Claude, or both would write to one transcript.
    const both = await Promise.all(["AGAIN", "TOO"].map((word) => s.send("message", { text: say(word), restore: true })));
    expect(both).toMatchObject([{ ok: true }, { ok: true }]);
    const windows = await box.tmux("list-panes", "-a", "-F", "#{pane_start_command}");
    expect(windows.split("\n").filter((w) => w.includes(`--resume=${s.id}`))).toHaveLength(1);
    await s.says("assistant: AGAIN");
    await s.says("assistant: TOO");
    expect(await s.message(say("BACK"))).toEqual({ ok: true });
    await s.says("assistant: BACK");
    expect((await s.thread()).slice(0, 2)).toEqual([`user: ${say("REMEMBERED")}`, "assistant: REMEMBERED"]);
  });

  test.concurrent("a message sent the moment a session is archived brings it back", async () => {
    const s = await box.open();
    await s.message(say("JUST"));
    await s.says("assistant: JUST");
    expect(await s.send("archive")).toMatchObject({ ok: true });
    expect(await s.send("message", { text: say("AFTER"), restore: true })).toEqual({ ok: true });
    await s.says("assistant: AFTER");
  });

  test.concurrent("a session split by a worktree that is gone is restored whole", async () => {
    const s = await box.open();
    for (const w of ["OLDER", "NEWER"]) {
      await s.message(say(w));
      await s.says(`assistant: ${w}`);
    }
    await s.send("archive");
    const projects = `${box.paths.config}/projects`;
    const file = `${projects}/${projectDirName(box.paths.project)}/${s.id}.jsonl`;
    const gone = `${box.paths.project}/.claude/worktrees/gone`;
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    const seam = lines.findLastIndex((l) => l.includes(say("NEWER")) && l.includes('"type":"user"'));
    mkdirSync(`${projects}/${projectDirName(gone)}`, { recursive: true });
    const older = `${projects}/${projectDirName(gone)}/${s.id}.jsonl`;
    writeFileSync(older, lines.slice(0, seam).join("\n").replaceAll(box.paths.project, gone) + "\n");
    writeFileSync(`${file}.new`, lines.slice(seam).join("\n") + "\n");
    renameSync(`${file}.new`, file);
    utimesSync(older, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
    expect(await s.send("message", { text: say("WHOLE"), restore: true })).toMatchObject({ ok: true });
    expect(existsSync(older)).toBe(false);
    await s.says("assistant: WHOLE");
    expect((await s.thread()).filter((l) => l.startsWith("assistant"))).toEqual([
      "assistant: OLDER",
      "assistant: NEWER",
      "assistant: WHOLE",
    ]);
  });
});

describe("a phone is watching, so hooks hold for its answer", () => {
  let box: Sandbox;
  beforeAll(async () => {
    box = await startSandbox();
    await box.watch();
  });
  afterAll(() => box?.stop());

  test.concurrent("a question is answered without its picker ever showing", async () => {
    const s = await box.open();
    await s.message(COLOUR);
    const toolUseId = await card(s, "openQuestion");
    expect(await s.send("answer", { selections: [2], toolUseId })).toMatchObject({ ok: true }); // before its hook holds it
    expect(await s.show()).not.toMatch(/enter to select/i);
    await s.says("assistant: Blue");
  });

  test.concurrent("'Chat about this' closes the question and the next message is read as the answer", async () => {
    const s = await box.open();
    await s.message(COLOUR);
    const toolUseId = await card(s, "openQuestion");
    expect(await s.send("clarify", { toolUseId })).toMatchObject({ ok: true });
    await until("the card to close", async () => !(await s.transcript()).openQuestion, s.show);
    await s.idle();
    expect(await s.message(say("CHATTED"))).toEqual({ ok: true });
    await s.says("assistant: CHATTED");
  });

  test.concurrent("a command is approved or refused without its prompt ever showing", async () => {
    const s = await box.open();
    for (const [decision, file] of [
      ["allow", "held-allowed"],
      ["deny", "held-refused"],
    ] as const) {
      await s.message(touch(file));
      const toolUseId = await card(s, "approval");
      expect(await s.show()).not.toMatch(/do you want to proceed/i);
      const row = async () => JSON.stringify(await s.row(), ["status", "pending"]);
      await until("the list to ask for approval", async () => (await row()) === '{"status":"waiting","pending":"approval"}', row);
      expect(await s.send("decision", { decision, toolUseId })).toMatchObject({ ok: true });
      await until("the card to close", async () => !(await s.transcript()).approval, s.show);
      await s.idle();
      expect(existsSync(`${box.paths.project}/${file}`)).toBe(decision === "allow");
    }
  });
});

test.skipIf(!REAL)("the stand-in draws the installed Claude's version", async () => {
  const installed = (await Bun.$`claude --version`.text()).split(" ")[0]!;
  expect(readFileSync(`${import.meta.dir}/fake-claude.ts`, "utf8")).toContain(`Claude Code v${installed}`);
});
