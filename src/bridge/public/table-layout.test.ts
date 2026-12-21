/**
 * Table forms for assistant bubbles (docs/portkey.md § Tables), with a fixed-pitch fake
 * measure in place of the browser's canvas metrics.
 */
import { test, expect } from "bun:test";
import { Marked, type Token, type Tokens } from "marked";
import { layoutTable, runsOf, sizedTables } from "./table-layout.js";

const metrics = {
  measure: (_face: string, text: string, code: boolean) => [...text].length * (code ? 8 : 7),
  box: { cellPad: 17, codePad: 8, recPad: 18, labelGap: 10 },
};
const AVAIL = 307; // a 390px-wide iPhone's assistant bubble
const isTable = (t: Token): t is Tokens.Table => t.type === "table";
const lexed = (src: string) => {
  const t = new Marked({ gfm: true }).lexer(src).find(isTable);
  if (!t) throw new Error("no table in source");
  return t;
};
const layout = (src: string, avail = AVAIL) => {
  const t = lexed(src);
  return layoutTable(
    { head: t.header.map((c) => runsOf(c.tokens)), rows: t.rows.map((r) => r.map((c) => runsOf(c.tokens))) },
    avail,
    metrics.measure,
    metrics.box,
  );
};
const html = (src: string) => {
  const m = new Marked({ gfm: true, breaks: true });
  m.use(
    sizedTables(
      () => AVAIL,
      () => metrics,
    ),
  );
  const html = m.parse(src);
  if (typeof html !== "string") throw new Error("marked parsed asynchronously");
  return html;
};

const SCENARIOS = `| Scenario | Old portkey | With the fix |
|---|---|---|
| Queue a message, Stop while the reply is streaming (this session's case) | message hidden from the thread and put back in the composer after Claude answered it | message stays in the thread, composer empty |
| Stop right after sending, nothing queued | message restored to composer | same, unchanged |`;

const TICKETS = `| # | Tickets | Pool | Expected ranked | My recommendation |
|---|---|---|---|---|
| 1 | Zaro France re-run, 2 pairs | 498 | 15,048 (ceiling; already-pooled people skipped) | confirm |
| 2 | Cylindo 11–50 staff | 299 | 8,172 | confirm. It risks companies under the $5M floor, but the meeting questions catch them |`;

test("a table that fits keeps every column at its one-line width", () => {
  const form = layout("| Flag | Default |\n|---|---|\n| `--dpr` | 2 |\n| `--touch` | off |");
  expect(form).toEqual({ kind: "grid", widths: [17 + 7 * 8 + 8, 17 + 7 * 7] }); // "--touch" in code, "Default"
});

test("a wider grid wraps its prose column and leaves short columns on one line", () => {
  const form = layout(`| Name | Count | Notes |
|---|---|---|
| alpha | 12 | the first run went through without errors after the retry budget was raised |
| beta | 7,431 | slower, because every request waited on the shared lock |`);
  expect(form.kind).toBe("grid");
  if (form.kind !== "grid") return;
  expect(form.widths.reduce((s: number, w: number) => s + w, 0)).toBeLessThanOrEqual(AVAIL - 1); // + the outer border
  expect(form.widths[1]).toBe(17 + 5 * 7); // "Count" / "7,431": never wrapped
  expect(form.widths[2]).toBeGreaterThan(form.widths[0]! + form.widths[1]!); // prose gets the room
});

test("a cell that would wrap past 4 lines turns the table into records", () => {
  expect(layout(SCENARIOS).kind).toBe("records");
});

test("columns that can't fit at a readable width turn the table into records", () => {
  const form = layout(`| | dials | conversations | bookings per 100 conversations | company not a fit | meetings |
|---|---|---|---|---|---|
| EU Mamba | 52k (65% of EU dials) | 2,138 | 4.1 | 10.1% | 17 |`);
  expect(form.kind).toBe("records");
});

test("records put a column's labels beside short values and above long ones, alike in every row", () => {
  const form = layout(TICKETS);
  expect(form).toEqual({ kind: "records", joinFirst: true, labelWidth: 17 * 7, above: [3, 4] });
});

test("records render a header strip per row and keep inline markup", () => {
  const out = html(TICKETS);
  expect(out).toContain('<div class="trec" style="--kw:119px">');
  expect(out).toContain('<div class="rt"><div class="rtk"># · Tickets</div><div class="rtv">1 · Zaro France re-run, 2 pairs</div></div>');
  expect(out).toContain('<div class="rf"><span class="rk">Pool</span><span class="rv">498</span></div>');
  expect(out).toContain('<div class="rf above"><span class="rk">Expected ranked</span>');
  expect(html("| A | B | C |\n|---|---|---|\n| x | `a.b` | " + "word ".repeat(80) + " |")).toContain("<code>a.b</code>");
});

test("a sized grid renders its column widths and stays within the bubble", () => {
  const out = html("| Flag | Default |\n|---|---|\n| `--dpr` | 2 |");
  expect(out).toContain('<table class="sized" style="width:131px"><colgroup><col style="width:65px"><col style="width:66px"></colgroup>');
  expect(out).toContain("<td><code>--dpr</code></td>");
});

test("a header-only table is left to marked", () => {
  expect(html("| A | B |\n|---|---|")).toContain("<table>");
});

test("a table inside a list item or quote keeps marked's plain table — its box is narrower than the bubble", () => {
  const nested = "| A | B |\n|---|---|\n| x | y |";
  for (const src of [`1. Options:\n\n   ${nested.replace(/\n/g, "\n   ")}`, `> ${nested.replace(/\n/g, "\n> ")}`]) {
    const out = html(src);
    expect(out).toContain("<table>");
    expect(out).not.toContain("sized");
  }
});
