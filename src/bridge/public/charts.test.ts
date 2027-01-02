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
  const html = render(`<!-- chart: timeline -->\n${src}`);
  expect(values(html)).toEqual({ shown: ["4 min", "13.5 min", "0.5 min"], hidden: [] });
  expect(html).not.toContain("data-v");
  const clock = rows("Step | Start (ns) | End", [
    "Queue | 1735689600000000000 | 1735689600000000100",
    "Push | 1735689600000000100 | 1735689600000000300",
  ]);
  expect(render(`<!-- chart: timeline -->\n${clock}`)).toContain("<figure"); // drawn at all: its ticks once never ended
  // What its 0 is, when the header says.
  expect(html).toContain('<div class="ch-title">min after 22:04</div>');
  expect(render(`<!-- chart: timeline -->\n${src.replace(" after 22:04", "")}`)).not.toContain("ch-title");
  for (const [name, bad] of [
    ["a clock time", "Push | 22:20 | 22:30"],
    ["an end before its start", "Push | 9 | 4"],
    ["no end", "Push | 9"],
  ] as const) {
    const plain = rows("Step | Start | End", ["Queue | 0 | 4", "Tests | 4 | 9", bad]);
    expect(render(`<!-- chart: timeline -->\n${plain}`), name).not.toContain("<figure");
  }
});

const draw = (type: string, src: string, width: number) => render(`<!-- chart: ${type} -->\n${src}`, width);

test("values show where they fit, and only a place that holds some back can be pointed at", () => {
  const days = (n: number, v = (i: number) => 1200 + i) => Array.from({ length: n }, (_, i) => `${i + 1} | ${v(i)}`);
  for (const type of ["bar", "line"]) {
    const few = draw(type, rows("Day | Runs", days(4)), 340);
    expect(values(few).shown.toSorted(), type).toEqual(["1,200", "1,201", "1,202", "1,203"]);
    expect(few, type).not.toContain("data-v");
    const many = rows(
      "Day | Runs",
      days(12, (i) => (i === 5 ? 1300 : 1200 + i)),
    );
    expect(draw(type, many, 340), type).toContain('data-v="1,204"');
    expect(values(draw(type, many, 340)).shown.toSorted(), `${type}: the peak and the latest`).toEqual(["1,211", "1,300"]);
    expect(draw(type, many, 900), `${type}, on a wide screen`).not.toContain("data-v");
  }
});

test("lines that run close show one value over and one under; a third between them waits for a tap", () => {
  const two = rows("Week | Organic | Paid", ["W1 | 120 | 80", "W2 | 130 | 128", "W3 | 150 | 200"]);
  const html = draw("line", two, 340);
  expect(html).not.toContain("data-v");
  const y = (v: string) => Number(html.match(new RegExp(` y="([\\d.]+)"[^>]*>${v}<`))?.[1]);
  expect(y("128") - y("130")).toBeGreaterThan(20);
  const three = rows("Week | A | B | C", ["W1 | 120 | 80 | 20", "W2 | 130 | 128 | 126", "W3 | 150 | 200 | 50"]);
  expect(draw("line", three, 900).match(/data-v="[^"]+"/g)).toEqual(['data-v="130|128|126"']);
  // The legend keeps room for what it will read out, or it would wrap under the finger.
  expect(draw("line", three, 900).match(/<b style="min-width:\d+px">/g)).toHaveLength(3);
  expect(html).not.toContain("min-width");
});

test("a stack names its parts inside them, and one too thin for its value waits for a tap", () => {
  const html = draw("bar stacked", rows("Month | Compute ($) | Network ($)", ["Oct | 400 | 200", "Nov | 500 | 20"]), 340);
  expect([...html.matchAll(/class="part"[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual(["400", "200", "500"]);
  expect(html.match(/data-v="[^"]+"/g)).toEqual(['data-v="500|20"']);
  expect(html).toContain("<span>in $</span>"); // once, not beside each name
  expect(html).not.toContain("Compute ($)</span>");
});
