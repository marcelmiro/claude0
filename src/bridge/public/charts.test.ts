/**
 * Hinted tables → charts (docs/portkey.md § Charts): which tables chart and how, with a
 * fixed-pitch fake measure in place of the browser's canvas metrics.
 */
import { test, expect } from "bun:test";
import { Marked, type Token, type Tokens } from "marked";
import { HINT, chartSpecs, chartedTables, fmt, num, scale } from "./charts.js";
import { sizedTables } from "./table-layout.js";

const metrics = () => ({
  measure: (_face: string, text: string, code: boolean) => [...text].length * (code ? 8 : 7),
  box: { cellPad: 17, codePad: 8, recPad: 18, labelGap: 10 },
});
const isTable = (t: Token): t is Tokens.Table => t.type === "table";
const table = (src: string) => {
  const t = new Marked({ gfm: true }).lexer(src).find(isTable);
  if (!t) throw new Error("no table in source");
  return t;
};
const specs = (src: string, type = "bar", stacked = false) => chartSpecs(table(src), { type, stacked });
// The production wiring: hint comments render as nothing, the chart extension after the sizer.
const render = (src: string, width = 340) => {
  const m = new Marked({ gfm: true, breaks: true });
  m.use({ renderer: { html: (t: string | { text: string }) => (HINT.test(typeof t === "string" ? t : t.text) ? "" : "<!--kept-->") } });
  m.use(sizedTables(() => width, metrics));
  m.use(chartedTables(() => width, metrics));
  const html = m.parse(src);
  if (typeof html !== "string") throw new Error("marked parsed asynchronously");
  return html;
};

test("a hinted table draws as a chart with the table behind a disclosure; an unhinted one stays a table", () => {
  const src = "| Week | Commits |\n|---|---|\n| W1 | 5 |\n| W2 | 9 |\n| W3 | 4 |";
  const charted = render(`<!-- chart: bar -->\n${src}`);
  expect(charted).toContain('<figure class="chart">');
  expect(charted).toContain('<details class="ch-table"><summary>Table</summary><table');
  expect(charted).not.toContain("<!--");
  expect(render(src)).not.toContain("<figure");
});

test("before the thread has a width, a hinted table renders as a table and the hint stays hidden", () => {
  const out = render("<!-- chart: bar -->\n| Week | Commits |\n|---|---|\n| W1 | 5 |\n| W2 | 9 |", 0);
  expect(out).toContain("<table>");
  expect(out).not.toContain("<figure");
  expect(out).not.toContain("kept");
});

test("numbers parse whole cells only: separators, k/M, %, currency — never hashes or prose", () => {
  expect(num("4,699")).toEqual({ v: 4699, pct: false });
  expect(num("22k")).toEqual({ v: 22000, pct: false });
  expect(num("1.2M")).toEqual({ v: 1200000, pct: false });
  expect(num("12%")).toEqual({ v: 12, pct: true });
  expect(num("$3.50")).toEqual({ v: 3.5, pct: false });
  for (const t of ["f4b1911", "ADR 34", "about 5", ""]) expect(num(t)).toBeNull();
  for (const t of ["2m", "14m", "3b"]) expect(num(t)).toBeNull(); // minutes and bytes are not millions or billions
});

test("the label column is the first non-numeric one; a rank column and a total row stay out", () => {
  const s = specs("| # | File | Lines |\n|---|---|---|\n| 1 | a.js | 120 |\n| 2 | b.js | 90 |\n| Total | | 210 |");
  expect(s).toEqual([
    { type: "bar", stacked: false, x: ["a.js", "b.js"], series: [{ name: "Lines", values: [120, 90], pct: false }], unit: "" },
  ]);
});

test("the first column holds the labels, even when it is numbers and a later cell isn't", () => {
  const s = specs("| Year | Calls | Meetings |\n|---|---|---|\n| 2023 | 1,200 | 40 |\n| 2024 | 1,800 | n/a |\n| 2025 | 2,100 | 65 |");
  expect(s![0]!.x).toEqual(["2023", "2024", "2025"]);
  expect(s!.flatMap((c) => c.series.map((sr) => sr.name))).toEqual(["Calls"]); // the column with n/a can't chart
});

test("a numbered first column next to a number column is the labels, not a rank", () => {
  const s = specs("| Day | Signups | Calls |\n|---|---|---|\n| 1 | 12 | 30 |\n| 2 | 8 | 25 |\n| 3 | 15 | 40 |");
  expect(s![0]!.x).toEqual(["1", "2", "3"]);
  expect(s![0]!.series.map((sr) => sr.name)).toEqual(["Signups", "Calls"]);
});

test("labels keep underscores inside names; emphasis and code marks go", () => {
  const s = specs("| File | Lines |\n|---|---|\n| `src/inbox_state.ts` | 120 |\n| **MAX_AGE** | 90 |\n| _total_ cost | 30 |", "hbar");
  expect(s![0]!.x).toEqual(["src/inbox_state.ts", "MAX_AGE", "total cost"]);
  // Emphasis before punctuation and footnote stars still go: a bold "Total:" stays a total row.
  const t = specs("| Team | People |\n|---|---|\n| a | 40 |\n| b | 25* |\n| **Total**: | 65 |", "hbar");
  expect(t![0]!.x).toEqual(["a", "b"]);
  expect(t![0]!.series[0]!.values).toEqual([40, 25]);
});

test("a numbered first column beside a number column with a gap is still the labels", () => {
  const src = "| Day | Sales | Renewals |\n|---|---|---|\n| 1 | 10 | 20 |\n| 2 | n/a | 21 |\n| 3 | 12 | 22 |";
  expect(specs(src)![0]!.x).toEqual(["1", "2", "3"]);
  expect(specs(src, "bar", true)).toBeNull(); // the stack's gap check sees Sales
});

test("only a cell that is just the word makes a total row", () => {
  const s = specs("| Team | People |\n|---|---|\n| Engineering | 40 |\n| All-hands | 25 |\n| Sales | 12 |\n| **Total:** | 77 |", "hbar");
  expect(s![0]!.x).toEqual(["Engineering", "All-hands", "Sales"]);
});

test("unchartable tables stay tables: a negative value, no numeric column, under two rows", () => {
  expect(specs("| Area | Delta |\n|---|---|\n| a | 5 |\n| b | -3 |")).toBeNull();
  expect(specs("| Area | Owner |\n|---|---|\n| a | me |\n| b | you |")).toBeNull();
  expect(specs("| Area | N |\n|---|---|\n| a | 5 |")).toBeNull();
});

test("hbar ranks largest first, every series reordered with it", () => {
  const s = specs("| Area | Commits | Files |\n|---|---|---|\n| a | 2 | 3 |\n| b | 9 | 8 |\n| c | 5 | 6 |", "hbar");
  expect(s![0]!.x).toEqual(["b", "c", "a"]);
  expect(s![0]!.series.map((x) => x.values)).toEqual([
    [9, 5, 2],
    [8, 6, 3],
  ]);
});

test("measures on scales over 5× apart get a chart each; a stack never splits", () => {
  const src = "| Week | Commits | Lines |\n|---|---|---|\n| W1 | 5 | 900 |\n| W2 | 9 | 1,400 |";
  expect(specs(src)!.map((s) => s.series.map((x) => x.name))).toEqual([["Commits"], ["Lines"]]);
  const stack = specs("| Week | feat | perf |\n|---|---|---|\n| W1 | 20 | 1 |\n| W2 | 30 | 2 |", "bar", true);
  expect(stack).toHaveLength(1);
  expect(stack![0]!.series.map((x) => x.name)).toEqual(["feat", "perf"]); // perf's 1, 2 is data, not a rank
  expect(stack![0]!.stacked).toBe(true);
});

test("more than four series on one scale stay a table rather than dropping a column", () => {
  const five =
    "| Week | feat | fix | perf | docs | Other |\n|---|---|---|---|---|---|\n| W1 | 10 | 8 | 3 | 2 | 6 |\n| W2 | 12 | 9 | 1 | 4 | 5 |";
  expect(specs(five, "bar", true)).toBeNull();
  expect(specs(five)).toBeNull();
});

test("a stack with a part that isn't all numbers stays a table: dropping the part would fake the totals", () => {
  expect(
    specs(
      "| Month | Sales | Renewals | Other |\n|---|---|---|---|\n| Jan | 10 | 20 | 30 |\n| Feb | 11 | 21 | n/a |\n| Mar | 12 | 22 | 32 |",
      "bar",
      true,
    ),
  ).toBeNull();
});

test("only a bar chart stacks: a stacked hint on a line still splits measures apart", () => {
  const src = "| Week | Commits | Lines |\n|---|---|---|\n| W1 | 5 | 900 |\n| W2 | 9 | 1,400 |";
  expect(specs(src, "line", true)!.map((s) => [s.series.length, s.stacked])).toEqual([
    [1, false],
    [1, false],
  ]);
});

test("a percent column carries its unit", () => {
  expect(specs("| Phase | fix % |\n|---|---|\n| a | 56 |\n| b | 65 |")![0]).toMatchObject({ unit: "%", series: [{ name: "fix" }] });
});

test("a % column never lends its unit to a count column: mixed units chart apart", () => {
  const s = specs("| Repo | Commits | Coverage % |\n|---|---|---|\n| a | 120 | 80 |\n| b | 340 | 65 |");
  expect(s!.map((x) => [x.series.map((sr) => sr.name), x.unit])).toEqual([
    [["Commits"], ""],
    [["Coverage"], "%"],
  ]);
});

test("gridlines land on round steps", () => {
  expect(scale(22)).toEqual({ max: 30, ticks: [0, 10, 20, 30] });
  expect(scale(10)).toEqual({ max: 10, ticks: [0, 5, 10] });
  expect(scale(0.005).ticks).toEqual([0, 0.002, 0.004, 0.006]);
});

test("value labels stay exact to 99,999; axis ticks abbreviate", () => {
  expect(fmt(1290)).toBe("1,290");
  expect(fmt(1290, "", true)).toBe("1.3k");
  expect(fmt(22431)).toBe("22,431");
  expect(fmt(120000)).toBe("120k");
  expect(fmt(0.005)).toBe("0.005");
  expect(fmt(12, "%")).toBe("12%");
});
