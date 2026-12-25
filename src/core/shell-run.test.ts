import { test, expect } from "bun:test";
import { homedir } from "node:os";
import { runShell } from "./shell-run";

test("runs a command in the home directory and returns exit, stdout, stderr", async () => {
  const r = await runShell("pwd; printf err >&2; exit 3");
  expect(r).toMatchObject({ exit: 3, stdout: `${homedir()}\n`, stderr: "err", truncated: false });
});

test("a timed-out command is killed with its children and reported as killed", async () => {
  const started = Date.now();
  const r = await runShell("sleep 30 & sleep 30", { timeoutMs: 300 });
  expect(r.exit).toBeNull();
  expect(r.stderr).toContain("killed");
  expect(Date.now() - started).toBeLessThan(5000);
});

test("output past the cap is discarded and flagged, and the command still completes", async () => {
  const r = await runShell("yes | head -c 200000; echo done >&2", { cap: 1024 });
  expect(r.exit).toBe(0);
  expect(r.stdout.length).toBe(1024);
  expect(r.truncated).toBe(true);
  expect(r.stderr).toBe("done\n");
});
