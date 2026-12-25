import { expect, test } from "bun:test";
import { mostActive, parseTmuxRows, tmuxFormat } from "./tmux-rows";
import { expandFormat } from "../../test/helpers/tmux-format";

test("parseTmuxRows reads back what tmuxFormat asked for; the last field keeps any separator inside it", () => {
  const fields = ["pane_id", "in_sidebar", "pane_start_command"] as const;
  const format = tmuxFormat(fields, { in_sidebar: "#{pane_tty}" });
  const line = (pane_id: string, pane_tty: string, pane_start_command: string) =>
    expandFormat(format, { pane_id, pane_tty, pane_start_command });
  const cutShort = expandFormat(tmuxFormat(["pane_id", "pane_tty"]), { pane_id: "%3", pane_tty: "/dev/pts/3" });
  expect(parseTmuxRows(fields, `${line("%1", "/dev/pts/1", "sh -c 'a <|> b'")}\n${line("%2", "", "")}\n\n${cutShort}\n`)).toEqual([
    { pane_id: "%1", in_sidebar: "/dev/pts/1", pane_start_command: "sh -c 'a <|> b'" },
    { pane_id: "%2", in_sidebar: "", pane_start_command: "" },
  ]);
  expect(parseTmuxRows(["client_activity"], "")).toEqual([]);
});

test("mostActive: the newest client_activity wins, and one that can't be read never outranks another", () => {
  const newest = (...epochs: string[]) => mostActive(epochs.map((client_activity) => ({ client_activity })))?.client_activity;
  expect(newest("", "100", "300", "200")).toBe("300");
  expect(newest("x", "5")).toBe("5");
  expect(newest()).toBeUndefined();
});
