import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const bin = mkdtempSync(`${tmpdir()}/c0-claude-print-`);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

/** `claudePrint` in a process whose `claude` is this script: the path is resolved at import. */
async function withClaude(script: string, opts: object): Promise<unknown> {
  writeFileSync(`${bin}/claude`, `#!/bin/sh\n${script}\n`);
  chmodSync(`${bin}/claude`, 0o755);
  const code = `const { claudePrint } = await import(${JSON.stringify(`${import.meta.dir}/claude-print.ts`)});
    console.log(JSON.stringify(await claudePrint(${JSON.stringify(opts)}))); process.exit(0);`;
  const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe" });
  return JSON.parse(await new Response(proc.stdout).text());
}

test("returns what claude printed; the system prompt is passed only when there is one", async () => {
  const echo = 'cat; for a in "$@"; do [ "$a" = --system-prompt ] && echo " with system"; done; true';
  expect(await withClaude(echo, { input: "hi", system: "be brief" })).toEqual({ text: "hi with system" });
  expect(await withClaude(echo, { input: "hi" })).toEqual({ text: "hi" });
});

test("a failed run says why, on one line", async () => {
  expect(await withClaude("printf 'nope\\n  log in first\\n' >&2; exit 3", { input: "hi" })).toEqual({
    error: "exit 3: nope log in first",
  });
});

test("a child that outlives the killed claude with its output open doesn't hold the call past its timeout", async () => {
  const start = Date.now();
  expect(await withClaude("sleep 4 & sleep 4", { input: "hi", timeoutMs: 200 })).toEqual({ error: "timeout 200ms" });
  expect(Date.now() - start).toBeLessThan(2500);
});
