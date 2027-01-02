import { test, expect } from "bun:test";
import { Marked, type Token, type Tokens } from "marked";
import { HINT, chartSpecs, chartedTables, fmt, num, scale, timelineSpec } from "./charts.js";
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
// Wired as in production: the chart extension after the sizer.
const render = (src: string, width = 340) => {
  const m = new Marked({ gfm: true, breaks: true });
  m.use({ renderer: { html: (t: string | { text: string }) => (HINT.test(typeof t === "string" ? t : t.text) ? "" : "<!--kept-->") } });
  m.use(sizedTables(() => width, metrics));
  m.use(chartedTables(() => width, metrics));
  const html = m.parse(src);
  if (typeof html !== "string") throw new Error("marked parsed asynchronously");
  return html;
};

const TWO_SCALES = "| Week | Commits | Lines |\n|---|---|---|\n| W1 | 5 | 900 |\n| W2 | 9 | 1,400 |";
const FIVE =
  "| Week | feat | fix | perf | docs | Other |\n|---|---|---|---|---|---|\n| W1 | 10 | 8 | 3 | 2 | 6 |\n| W2 | 12 | 9 | 1 | 4 | 5 |";

test("a hinted table draws as a chart over the table; with no hint, or before the thread has a width, it stays a table", () => {
  const src = "| Week | Commits |\n|---|---|\n| W1 | 5 |\n| W2 | 9 |\n| W3 | 4 |";
  const hinted = `<!-- chart: bar -->\n${src}`;
  const charted = render(hinted);
  expect(charted).toContain('<figure class="chart">');
  expect(charted).toContain('<details class="ch-table"><summary>Table</summary><table');
  expect(charted).not.toContain("<!--");
  const early = render(hinted, 0);
  expect(early).toContain("<table>");
  expect(early).not.toContain("<!--");
  for (const out of [early, render(src)]) expect(out).not.toContain("<figure");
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

test("the first column labels the rows, and rank columns, total rows and columns with a gap stay out", () => {
  const cases: [name: string, src: string, labels: string[], series: Record<string, number[]>][] = [
    [
      "a rank column beside a text one, and a total row",
      "| # | File | Lines |\n|---|---|---|\n| 1 | a.js | 120 |\n| 2 | b.js | 90 |\n| Total | | 210 |",
      ["a.js", "b.js"],
      { Lines: [120, 90] },
    ],
    [
      "a numbered first column beside numbers, one of them missing",
      "| Day | Sales | Renewals |\n|---|---|---|\n| 1 | 10 | 20 |\n| 2 | n/a | 21 |\n| 3 | 12 | 22 |",
      ["1", "2", "3"],
      { Renewals: [20, 21, 22] },
    ],
    [
      "underscores inside names stay, emphasis and code marks go",
      "| File | Lines |\n|---|---|\n| `src/inbox_state.ts` | 120 |\n| **MAX_AGE** | 90 |\n| _total_ cost | 30 |",
      ["src/inbox_state.ts", "MAX_AGE", "total cost"],
      { Lines: [120, 90, 30] },
    ],
    [
      "a label with a total's word in it is data, and a footnote star is no part of a number",
      "| Team | People |\n|---|---|\n| Engineering | 40 |\n| All-hands | 25* |\n| **Total**: | 65 |",
      ["Engineering", "All-hands"],
      { People: [40, 25] },
    ],
  ];
  for (const [name, src, labels, series] of cases) {
    const want = { type: "bar", stacked: false, x: labels, unit: "" };
    expect(specs(src), name).toEqual([{ ...want, series: Object.entries(series).map(([n, values]) => ({ name: n, values, pct: false })) }]);
  }
});

test("a table that can't be charted honestly stays a table", () => {
  const cases: [name: string, src: string, stacked?: boolean][] = [
    ["a negative value", "| Area | Delta |\n|---|---|\n| a | 5 |\n| b | -3 |"],
    ["no numbers", "| Area | Owner |\n|---|---|\n| a | me |\n| b | you |"],
    ["one row", "| Area | N |\n|---|---|\n| a | 5 |"],
    // Dropping a part would fake the totals.
    ["a stack with a gap", "| Month | Sales | Other |\n|---|---|---|\n| Jan | 10 | 30 |\n| Feb | 11 | n/a |\n| Mar | 12 | 32 |", true],
    ["a stack of five", FIVE, true],
    ["five series on one scale", FIVE],
  ];
  for (const [name, src, stacked] of cases) expect(specs(src, "bar", stacked), name).toBeNull();
});

test("hbar ranks largest first, every series reordered with it", () => {
  const s = specs("| Area | Commits | Files |\n|---|---|---|\n| a | 2 | 3 |\n| b | 9 | 8 |\n| c | 5 | 6 |", "hbar");
  expect(s![0]!.x).toEqual(["b", "c", "a"]);
  expect(s![0]!.series.map((x) => x.values)).toEqual([
    [9, 5, 2],
    [8, 6, 3],
  ]);
});

test("measures on scales over 5× apart or in another unit get a chart each; a stack of bars never splits", () => {
  const cases: [name: string, src: string, type: string, stacked: boolean, want: object[]][] = [
    ["two scales", TWO_SCALES, "bar", false, [{ names: ["Commits"] }, { names: ["Lines"] }]],
    ["a line can't stack", TWO_SCALES, "line", true, [{ names: ["Commits"] }, { names: ["Lines"] }]],
    [
      "a stack with a small part", // perf's 1, 2 is data, not a rank
      "| Week | feat | perf |\n|---|---|---|\n| W1 | 20 | 1 |\n| W2 | 30 | 2 |",
      "bar",
      true,
      [{ names: ["feat", "perf"], stacked: true }],
    ],
    [
      "a % beside a count",
      "| Repo | Commits | Coverage % |\n|---|---|---|\n| a | 120 | 80 |\n| b | 340 | 65 |",
      "bar",
      false,
      [{ names: ["Commits"] }, { names: ["Coverage"], unit: "%" }],
    ],
  ];
  for (const [name, src, type, stacked, want] of cases)
    expect(
      specs(src, type, stacked)!.map((s) => ({ names: s.series.map((x) => x.name), stacked: s.stacked, unit: s.unit })),
      name,
    ).toEqual(want.map((w) => ({ names: [], stacked: false, unit: "", ...w })));
});

test("gridlines land on round steps", () => {
  expect(scale(22)).toEqual({ max: 30, ticks: [0, 10, 20, 30] });
  expect(scale(10)).toEqual({ max: 10, ticks: [0, 5, 10] });
  expect(scale(0.005).ticks).toEqual([0, 0.002, 0.004, 0.006]);
});

test("value labels keep a decimal below 100 and every digit to 99,999; axis ticks abbreviate", () => {
  expect(fmt(1290)).toBe("1,290");
  expect(fmt(1290, "", true)).toBe("1.3k");
  expect(fmt(22431)).toBe("22,431");
  expect(fmt(120000)).toBe("120k");
  expect(fmt(0.005)).toBe("0.005");
  expect(fmt(13.5)).toBe("13.5");
  expect(fmt(12, "%")).toBe("12%");
});

const rows = (header: string, cells: string[]) =>
  `| ${header} |\n|${"---|".repeat(header.split("|").length)}\n${cells.map((c) => `| ${c} |`).join("\n")}`;
/** What a chart shows before anyone points at it, and what it holds back. */
const values = (html: string) => {
  const marks = [...html.matchAll(/class="(val|val tap)"[^>]*>([^<]*)</g)];
  return { shown: marks.filter((m) => m[1] === "val").map((m) => m[2]), hidden: marks.filter((m) => m[1] !== "val").map((m) => m[2]) };
};

test("a timeline carries each name and length over its bar, in the start column's unit", () => {
  const src = rows("Step | Start (min after 22:04) | End (min)", ["Queue | 0 | 4", "Tests | 4 | 17.5", "Push | 17.5 | 18"]);
  expect(timelineSpec(table(src))?.unit).toBe("min");
  const html = render(`<!-- chart: timeline -->\n${src}`);
  expect(values(html)).toEqual({ shown: ["4 min", "13.5 min", "0.5 min"], hidden: [] });
  expect(html).not.toContain("data-v");
  for (const [name, bad] of [
    ["a clock time", "Push | 22:20 | 22:30"],
    ["an end before its start", "Push | 9 | 4"],
    ["no end", "Push | 9"],
  ] as const) {
    const plain = rows("Step | Start | End", ["Queue | 0 | 4", "Tests | 4 | 9", bad]);
    expect(render(`<!-- chart: timeline -->\n${plain}`), name).not.toContain("<figure");
  }
});

test("values show where they fit, and only a chart that holds some back can be pointed at", () => {
  const days = (n: number, v = (i: number) => 1200 + i) => Array.from({ length: n }, (_, i) => `${i + 1} | ${v(i)}`);
  const draw = (type: string, src: string, width: number) => render(`<!-- chart: ${type} -->\n${src}`, width);
  for (const type of ["bar", "line"]) {
    const few = draw(type, rows("Day | Runs", days(4)), 340);
    expect(values(few).shown.toSorted(), type).toEqual(["1,200", "1,201", "1,202", "1,203"]);
    expect(few, type).not.toContain("data-v");
    const many = rows("Day | Runs", days(12));
    expect(draw(type, many, 340).match(/data-v="1,2\d\d"/g), type).toHaveLength(12);
    expect(values(draw(type, many, 340)).shown, type).toEqual(["1,211"]);
    expect(draw(type, many, 900), `${type}, on a wide screen`).not.toContain("data-v");
  }
  // Lines that run close have no room between them, however wide the screen.
  const close = rows("Week | Organic | Paid", ["W1 | 120 | 80", "W2 | 130 | 128", "W3 | 150 | 200"]);
  expect(draw("line", close, 900)).toContain('data-v="130|128"');
  expect(draw("line", close.replace("128", "60"), 900)).not.toContain("data-v");
  // The legend keeps room for what it will read out, or it would wrap under the finger.
  expect(draw("line", close, 900).match(/<b style="min-width:\d+px">/g)).toHaveLength(2);
  expect(draw("line", close.replace("128", "60"), 900)).not.toContain("min-width");
  // A stack shows its totals, so its parts are what is held back.
  expect(draw("bar stacked", close, 900)).toContain('data-v="120|80"');
});
