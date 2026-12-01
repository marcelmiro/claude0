import "../../test/helpers/home";
import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { PATHS } from "./config";
import { saveUploadedFile } from "./uploads";

test("saveUploadedFile writes <uploads>/<uuid>/<safe name>, private to this account", async () => {
  const path = await saveUploadedFile(new TextEncoder().encode("hello"), "my notes.txt");
  expect(path).toMatch(new RegExp(`^${PATHS.uploads}/[0-9a-f-]{36}/my-notes\\.txt$`));
  expect(readFileSync(path, "utf8")).toBe("hello");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(path.slice(0, path.lastIndexOf("/"))).mode & 0o777).toBe(0o700);
});
