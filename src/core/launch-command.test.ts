import "../../test/helpers/home";
import { test, expect, describe } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { Glob } from "bun";
import { CLAUDE_TITLES_DIR, claudeCommand, shellQuote } from "./launch-command";

test("shellQuote: any text reaches the command as one unchanged word", async () => {
  for (const text of ["cursor/ev-4-x", "a b", "", "x;rm -rf /", `it's $HOME; \`id\` "x" && echo pwned`])
    expect(await Bun.$`sh -c ${`printf '%s|' ${shellQuote(text)}`}`.text()).toBe(`${text}|`);
});

describe("claudeCommand", () => {
  test("new, resume and fork each name the session that will run", () => {
    expect(claudeCommand({ kind: "new", sessionId: "s1" })).toBe("claude --session-id s1");
    expect(claudeCommand({ kind: "resume", sessionId: "s1" })).toBe("claude --resume=s1");
    expect(claudeCommand({ kind: "fork", sessionId: "s2", parentId: "s1" })).toBe("claude --session-id s2 --resume=s1 --fork-session");
  });
  test("a resume carries the name claude0 gave the session", () => {
    mkdirSync(CLAUDE_TITLES_DIR, { recursive: true });
    writeFileSync(`${CLAUDE_TITLES_DIR}/named`, "fix the bug");
    expect(claudeCommand({ kind: "resume", sessionId: "named" })).toBe("claude --resume=named -n 'fix the bug'");
  });
  test("a prompt that starts with a dash reaches claude as the prompt, not an option", async () => {
    const prompt = "- check the deploy\n- it's $HOME";
    for (const kind of ["new", "resume"] as const) {
      const command = claudeCommand({ kind, sessionId: "s1", prompt });
      const args = await Bun.$`sh -c ${`claude() { for a; do printf '%s\\0' "$a"; done; }; ${command}`}`.text();
      expect(args.split("\0").slice(-3, -1)).toEqual(["--", prompt]);
    }
  });
  test("nothing else opens a tmux window or builds a claude launch", async () => {
    const src = `${import.meta.dir}/..`;
    const others: string[] = [];
    for await (const file of new Glob("**/*.ts").scan({ cwd: src })) {
      if (/\.test\.ts$|^(dev|e2e)\/|^core\/(tmux|launch-command)\.ts$/.test(file)) continue;
      const code = (await Bun.file(`${src}/${file}`).text()).replace(/^\s*(\/\/|\/?\*).*$/gm, "");
      if (/tmux new-window|claude (-r|--resume|--session-id)\b/.test(code)) others.push(file);
    }
    expect(others).toEqual([]);
  });
});
