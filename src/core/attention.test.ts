// The home helper comes first: it sets CLAUDE0_HOME before config.ts freezes PATHS.dir.
import "../../test/helpers/home";
import { expect, test } from "bun:test";
import { attentionNow } from "./attention";
import { saveViewing } from "./viewing";
import type { SessionStatus } from "../types";

const scripts = async () => new Map();

test("attentionNow: what the monitor's next tick will say, as soon as the status changes", async () => {
  const wants = async (was: SessionStatus, status: SessionStatus, needsAttention = false) =>
    (await attentionNow({ status: was, needsAttention, lastTransition: 5 }, { id: "s", paneId: "%1", status }, scripts)) !== null;
  expect(await wants("running", "ready")).toBe(true);
  expect(await wants("running", "waiting")).toBe(true);
  expect(await wants("ready", "waiting")).toBe(true);
  expect(await wants("ready", "ready")).toBe(false); // read since
  expect(await wants("waiting", "ready")).toBe(false);
  expect(await wants("ready", "ready", true)).toBe(true);
  expect(await wants("waiting", "running", true)).toBe(false); // answered
  expect(await attentionNow(undefined, { id: "s", paneId: "%1", status: "ready" }, scripts)).toBeNull();
  saveViewing({ pane: "%1", since: 0 }); // on screen in the terminal
  expect(await wants("running", "ready")).toBe(false);
  saveViewing(null);
});
