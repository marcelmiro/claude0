import { expect, test } from "bun:test";
import { md } from "./markup.js";

const fence = (body: string, lang = "") => md("```" + lang + "\n" + body + "\n```");
const pans = (body: string) => fence(body).includes('<pre class="cols">');
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

test("a code block wraps line by line, each line knowing its own indent", () => {
  expect(fence("if (a) {\n    go();\n}", "ts")).toBe(
    '<pre><code><span class="ln" style="--in:0">if (a) {\n</span><span class="ln" style="--in:4">    go();\n</span><span class="ln" style="--in:0">}\n</span></code></pre>\n',
  );
});

test("a flag or a date stays whole, a long path may break", () => {
  expect(fence('"--older-than"')).toContain('<span class="nb">&quot;--older-than&quot;</span>'); // measured before escaping
  const long = "--twenty-one-letters-"; // 21: deep in a nested list it would be cut off
  const html = fence(`run --older-than 2026-12-22 ${long}`);
  expect(html).toContain('run <span class="nb">--older-than</span> <span class="nb">2026-12-22</span> ' + long);
});

test("a copied block is its source: escaped once, blank lines and columns kept", () => {
  for (const body of [`a && b < "c" 'd' &amp;\n\n  <script>x</script> --y-z`, "id    name\n1     one\n2     <two>"]) {
    const html = fence(body);
    expect(pans(body)).toBe(body.startsWith("id"));
    expect(html).not.toContain("<script>");
    expect(text(html)).toBe(body + "\n\n");
  }
});

test("only a block laid out in columns pans", () => {
  expect(pans("┌───┐\n│ a │\n└───┘")).toBe(true);
  expect(pans("name      state\nbridge    up\ndaemon    down")).toBe(true);
  expect(pans("sessions     8\npanes      112")).toBe(true); // right-aligned
  expect(pans("id    name\n1     one\n2     two")).toBe(true); // a one-character column
  expect(pans("Done.  Next one.\nAnother sentence here.  And more.")).toBe(false);
  expect(pans("-  still dialed\n+  booked")).toBe(false); // diff markers
  expect(pans("a:\n    b: 1\n    c: 2")).toBe(false); // indentation
});

test("the question a reply ends on is marked, however Claude wrote it", () => {
  for (const line of ["Needs you: **Merge?**", "**Needs you**: Merge?", "**Needs you: Merge?**"])
    expect(md(line)).toContain('<p class="needs">');
  expect(md("It needs you to merge.")).not.toContain('needs"');
});

test("raw HTML shows as its own text, a comment too; only the line that marks a chart is left out", () => {
  expect(md("a <b onclick=x>b</b>")).toContain("&lt;b onclick=x&gt;");
  expect(md("<!-- a note -->\nHere.")).toContain("&lt;!-- a note --&gt;");
  expect(md("<!-- chart: timeline -->\n\nHere.")).not.toContain("chart");
});
