import { expect, test } from "bun:test";
import { FIELD_SEP, mostActive, parseTmuxRows, tmuxFormat } from "./tmux-rows";
import { expandFormat } from "../../test/helpers/tmux-format";

const FIELDS = ["pane_id", "pane_tty", "pane_start_command"] as const;

test("tmuxFormat: each field is its variable unless an expression replaces it", () => {
  expect(tmuxFormat(["pane_id", "in_sidebar"], { in_sidebar: "#{m:*x*,#{pane_start_command}}" })).toBe(
    `#{pane_id}${FIELD_SEP}#{m:*x*,#{pane_start_command}}`,
  );
});

test("parseTmuxRows: rows by field name; the last field keeps any separator inside it", () => {
  const line = (id: string, tty: string, cmd: string) =>
    expandFormat(tmuxFormat(FIELDS), { pane_id: id, pane_tty: tty, pane_start_command: cmd });
  const out = `${line("%1", "/dev/pts/1", "sh -c 'a <|> b'")}\n${line("%2", "", "")}\n`;
  expect(parseTmuxRows(FIELDS, out)).toEqual([
    { pane_id: "%1", pane_tty: "/dev/pts/1", pane_start_command: "sh -c 'a <|> b'" },
    { pane_id: "%2", pane_tty: "", pane_start_command: "" },
  ]);
});

test("parseTmuxRows drops a blank line and one short of a field", () => {
  expect(parseTmuxRows(FIELDS, `\n%1${FIELD_SEP}/dev/pts/1\n`)).toEqual([]);
  expect(parseTmuxRows(["client_activity"], "")).toEqual([]);
});

test("mostActive: the newest client_activity wins; an unparseable one never outranks a real one", () => {
  const rows = [
    { client_activity: "", name: "garbage" },
    { client_activity: "100", name: "old" },
    { client_activity: "300", name: "new" },
    { client_activity: "200", name: "mid" },
  ];
  expect(mostActive(rows)?.name).toBe("new");
  expect(
    mostActive([
      { client_activity: "x", name: "a" },
      { client_activity: "5", name: "b" },
    ])?.name,
  ).toBe("b");
  expect(mostActive([])).toBeUndefined();
});
