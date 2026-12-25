import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";
import { escapeOutcome, queuedAtEscape } from "./interrupt";
import { RULE } from "../../test/helpers/claude-screen";
import { DEQUEUE, NOTICE, op, record } from "../../test/helpers/transcript-lines";
import type { SessionStatus } from "../types";

test("queuedAtEscape: a message Claude writes only with the Escape's auto-submit, or whose compaction the Escape canceled", async () => {
  const path = join(PATHS.dir, "q-late.jsonl");
  const before = op("enqueue") + "\n"; // queued during a compaction, before the mark
  const mark = { path, size: before.length };
  const canceled = JSON.stringify({
    type: "system",
    subtype: "local_command",
    content: "<local-command-stdout>Compaction canceled.</local-command-stdout>",
  });
  const queuedBy = (...lines: string[]) => {
    writeFileSync(path, before + lines.map((l) => l + "\n").join(""));
    return queuedAtEscape(mark);
  };
  expect(await queuedBy(op("enqueue", NOTICE))).toBe(false); // a Monitor's, right after a revert
  // Shapes from a Claude Code 2.1.329 lab run.
  expect(await queuedBy(DEQUEUE, canceled)).toBe(true);
  expect(await queuedBy(canceled)).toBe(false); // nothing was queued
  expect(await queuedBy(DEQUEUE)).toBe(false); // taken at the compaction's end, then reverted
  const pending = queuedBy();
  await Bun.sleep(80);
  writeFileSync(path, before + op("enqueue", "M") + "\n" + DEQUEUE + "\n");
  expect(await pending).toBe(true);
});

// Shapes and timings from a Claude Code 2.1.x lab run: the marker lands up to ~100ms after idle.
test("escapeOutcome: a marker is kept, an unanswered prompt is a revert only once Claude is idle", async () => {
  const path = join(PATHS.dir, "esc-outcome.jsonl");
  const at = "2026-12-22T10:00:00.000Z";
  const rec = (...args: Parameters<typeof record>) => record(...args) + "\n";
  const prompt = rec("user", "write a story");
  const marker = rec("user", [{ type: "text", text: "[Request interrupted by user]" }]);
  const reply = rec("assistant", [{ type: "text", text: "Once" }]);
  const fast = { settleMs: 80, deadlineMs: 400 };
  let status: SessionStatus | null = "ready";
  let box = "";
  let top = RULE;
  const run = (size = prompt.length) =>
    escapeOutcome(
      async () => ({ path, size }),
      async () => status,
      async () => [top, ...box.split("\n").map((l, i) => (i || top !== RULE ? `  ${l}` : `❯ ${l}`)), RULE].join("\n"),
      fast,
    );

  writeFileSync(path, prompt);
  expect(await run()).toEqual({ outcome: "reverted", text: "write a story", at });
  // Trailing records that answer nothing don't hide the prompt.
  writeFileSync(path, prompt + rec("user", "a skill's body", { isMeta: true }) + rec("assistant", "sub", { isSidechain: true }));
  expect(await run()).toMatchObject({ outcome: "reverted" });

  // The first answer is still being written: nothing in the file yet, and the Escape missed.
  writeFileSync(path, prompt);
  status = "running";
  expect(await run()).toBeNull();
  // A background agent keeps the status busy, but the prompt is back in the input box.
  box = "write a\nstory"; // wrapped by the box
  expect(await run()).toMatchObject({ outcome: "reverted" });
  // A draft at the Mac is not the prompt, even one that starts like it.
  for (box of ["write a", "[Image #1]", "write a story about rain"]) expect(await run()).toBeNull();
  top = `─── ↑ 3 more ${RULE}`;
  box = "a story";
  expect(await run()).toMatchObject({ outcome: "reverted" });
  top = RULE;
  box = "";
  // No status to go by: never hand back a message that may be getting its answer.
  status = null;
  expect(await run()).toEqual({ outcome: "kept" });

  // Idle first, the marker a beat later.
  status = "ready";
  const late = run();
  await Bun.sleep(40);
  writeFileSync(path, prompt + marker);
  expect(await late).toEqual({ outcome: "kept" });
  // An earlier turn's marker says nothing about this Escape.
  writeFileSync(path, marker + prompt);
  expect(await run(marker.length + prompt.length)).toMatchObject({ outcome: "reverted" });

  // The turn had finished before the Escape; and a Stop that beat the prompt into the file.
  writeFileSync(path, prompt + reply);
  expect(await run()).toEqual({ outcome: "kept" });
  const early = run();
  await Bun.sleep(200);
  writeFileSync(path, prompt + reply + rec("user", "and another"));
  expect(await early).toMatchObject({ outcome: "reverted", text: "and another" });
});
