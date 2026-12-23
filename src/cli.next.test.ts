import { test, expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextCandidates, nextTier } from "./cli";
import { detectStatus } from "./core/status";
import { PANE_FORMAT } from "./core/tmux";
import { fixture } from "../test/helpers/fixture";
import { expandFormat } from "../test/helpers/tmux-format";

const tier = (plain: string) => nextTier(plain, detectStatus(plain).status);

test("tool approval ranks first", () => {
  expect(tier(fixture("viewport/permission-prompt.plain.txt"))).toBe(0);
  expect(tier(fixture("viewport/permission-prompt-ask-rule.plain.txt"))).toBe(0);
});

test("AskUserQuestion ranks second, though detectStatus reads its picker as ready", () => {
  expect(tier(fixture("viewport/ask-user-question.plain.txt"))).toBe(1);
});

test("plan approval ranks third", () => {
  const plan =
    "⏺ User approved Claude's plan? no — waiting\n" +
    "────────────────────────────────────────\n" +
    " Ready to code?\n\n" +
    " Here is Claude's plan:\n" +
    "  1. Add nextTier\n  2. Rank candidates\n\n" +
    " Claude has written up a plan and is ready to execute. Would you like to proceed?\n\n" +
    " ❯ 1. Yes, and auto-accept edits\n" +
    "   2. Yes, manually approve edits\n" +
    "   3. No, keep planning\n";
  expect(tier(plan)).toBe(2);
});

test("a finished turn ranks last", () => {
  const done =
    "⏺ Done — tests pass.\n\n" +
    "✻ Crunched for 1s · done 10:17 AM\n\n" +
    "────────────────────────────────────────\n" +
    "❯ \n" +
    "────────────────────────────────────────\n" +
    "  ctx 12%\n";
  expect(tier(done)).toBe(3);
});

test("a pane still waiting on its prompt stays a candidate after its flag clears", () => {
  const sessions: Parameters<typeof nextCandidates>[0] = {
    "%1": { status: "ready", needsAttention: true, lastTransition: 1 },
    "%2": { status: "waiting", needsAttention: false },
    "%3": { status: "ready", needsAttention: false },
    "%4": { status: "waiting", needsAttention: false },
  };
  expect(nextCandidates(sessions, "%4").map(([k]) => k)).toEqual(["%1", "%2"]);
});

/** Run `claude0 next` over one ⚡ pane (%7) with a stand-in tmux whose captures all fail; whether the ⚡ survives. */
async function attentionAfterNext(listPanes: string): Promise<boolean> {
  const home = mkdtempSync(join(tmpdir(), "c0-next-"));
  try {
    const dir = join(home, ".config", "claude0");
    mkdirSync(dir, { recursive: true });
    const entry = { status: "ready", needsAttention: true, tmuxPane: "%7", tmuxSession: "main", tmuxWindow: 1 };
    const statePath = join(dir, "state.json");
    writeFileSync(statePath, JSON.stringify({ sessions: { "%7": entry }, lastUpdatedAt: 1, lastUpdatedBy: "monitor" }));
    const tmux = join(home, "tmux");
    writeFileSync(tmux, `#!/bin/sh\ncase "$1" in list-panes) ${listPanes} ;; *) exit 1 ;; esac\n`);
    chmodSync(tmux, 0o755);
    const run = Bun.spawn(["bun", "-e", `await (await import(${JSON.stringify(join(import.meta.dir, "cli.ts"))})).next()`], {
      env: { ...process.env, CLAUDE0_HOME: home, PATH: `${home}:${process.env.PATH}` },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await run.exited, await new Response(run.stderr).text()).toBe(0);
    const state: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    expect(state).toHaveProperty(["sessions", "%7"]);
    return JSON.stringify(state).includes('"needsAttention":true');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const paneLine = (id: string) =>
  `echo '${expandFormat(PANE_FORMAT, { pane_id: id, pane_tty: "/dev/pts/1", session_name: "main", window_index: "1", window_name: "repo", pane_current_path: "/repo" })}'`;

test("next: a pane whose capture failed keeps its ⚡ while tmux still lists it, or can't list anything", async () => {
  expect(await Promise.all([attentionAfterNext(paneLine("%7")), attentionAfterNext("exit 1")])).toEqual([true, true]);
});

test("next: a pane tmux no longer lists loses its ⚡", async () => {
  expect(await attentionAfterNext(paneLine("%8"))).toBe(false);
});
