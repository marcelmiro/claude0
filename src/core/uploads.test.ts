import "../../test/helpers/home";
import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { PATHS } from "./config";
import { saveUploadedFile, uploadedFile } from "./uploads";

test("saveUploadedFile writes <uploads>/<uuid>/<safe name>, private to this account", async () => {
  const path = await saveUploadedFile(new TextEncoder().encode("hello"), "my notes.txt");
  expect(path).toMatch(new RegExp(`^${PATHS.uploads}/[0-9a-f-]{36}/my-notes\\.txt$`));
  expect(readFileSync(path, "utf8")).toBe("hello");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(path.slice(0, path.lastIndexOf("/"))).mode & 0o777).toBe(0o700);
});

test("uploadedFile reads a saved file back by its ref, and nothing outside the uploads", async () => {
  const path = await saveUploadedFile(new TextEncoder().encode("hello"), "my notes.txt");
  const ref = path.split("/").slice(-2).join("/");
  expect(await (await uploadedFile(ref))?.text()).toBe("hello");
  const [dir] = ref.split("/");
  for (const other of [`${dir}/..`, `${dir}/../../config.json`, `${dir}/gone.txt`, "../config.json", "config.json"])
    expect(await uploadedFile(other)).toBeNull();
});
