import "../../test/helpers/home";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PATHS } from "./config";
import { takeLock, updateFile } from "./shared-file";

const FILE = `${PATHS.dir}/shared-test/count.json`;
const MODULE = `${import.meta.dir}/shared-file.ts`;
const add = (text: string | null) => ({ save: String(Number(text ?? 0) + 1), result: undefined });
const spawn = (code: string) => Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "inherit", env: process.env });

afterEach(() => rmSync(`${PATHS.dir}/shared-test`, { recursive: true, force: true }));

describe("updateFile", () => {
  test("processes updating one file at the same time lose no update", async () => {
    const code = `const { updateFile } = await import("${MODULE}");
      for (let i = 0; i < 50; i++) updateFile("${FILE}", (t) => ({ save: String(Number(t ?? 0) + 1), result: undefined }));`;
    const procs = Array.from({ length: 4 }, () => spawn(code));
    expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0]);
    expect(readFileSync(FILE, "utf8")).toBe("200");
    expect(readdirSync(`${PATHS.dir}/shared-test`)).toEqual(["count.json"]);
  });

  test("a file that can't be read is left alone, never saved back as if it were empty", () => {
    updateFile(FILE, () => ({ save: "41", result: undefined }));
    chmodSync(FILE, 0o000);
    expect(() => updateFile(FILE, add)).toThrow();
    chmodSync(FILE, 0o600);
    expect(readFileSync(FILE, "utf8")).toBe("41");
  });

  test("a change that throws leaves the file alone and frees the lock", () => {
    updateFile(FILE, add);
    expect(() =>
      updateFile(FILE, () => {
        throw new Error("bug");
      }),
    ).toThrow("bug");
    updateFile(FILE, add);
    expect(readFileSync(FILE, "utf8")).toBe("2");
  });

  test("save: null writes nothing, and the result comes back", () => {
    expect(updateFile(FILE, (text) => ({ save: null, result: text }))).toBeNull();
    expect(existsSync(FILE)).toBe(false);
  });
});

describe("takeLock", () => {
  test("one holder at a time, in this process too, and free again after release", () => {
    const release = takeLock("shared-test");
    expect(release).not.toBeNull();
    expect(takeLock("shared-test")).toBeNull();
    expect(takeLock("shared-test-other")).not.toBeNull();
    release?.();
    const again = takeLock("shared-test");
    expect(again).not.toBeNull();
    again?.();
  });

  test("a killed holder's lock is free at once", async () => {
    const holder = spawn(`const { takeLock } = await import("${MODULE}");
      globalThis.held = takeLock("shared-test-kill"); console.log("held"); await Bun.sleep(60_000);`);
    await holder.stdout.getReader().read();
    expect(takeLock("shared-test-kill")).toBeNull();
    holder.kill("SIGKILL");
    await holder.exited;
    const release = takeLock("shared-test-kill");
    expect(release).not.toBeNull();
    release?.();
  });

  test("a lock file that can't be opened counts as held", () => {
    mkdirSync(`${PATHS.dir}/locks`, { recursive: true });
    writeFileSync(`${PATHS.dir}/locks/shared-test-bad.db`, "not a database, and long enough to have a header to check".repeat(4));
    expect(takeLock("shared-test-bad")).toBeNull();
  });
});
