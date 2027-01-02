import { expect, test } from "bun:test";
import { drawingHtml } from "./drawing.js";
import { md } from "./markup.js";

const SVG = '<svg viewBox="0 0 342 120"><text x="8" y="20" fill="var(--fg)">R&D spend</text></svg>';
const imageIn = (html: string) => decodeURIComponent(html.match(/src="data:image\/svg\+xml,([^"]+)"/)?.[1] ?? "");

test("a drawing is an image with its height known, its colours inside it and its words as the alt text", () => {
  const html = md(`Before.\n\n\`\`\`drawing\n${SVG}\n\`\`\`\n\nAfter.`);
  expect(html).toContain('<figure class="drawing"><img ');
  expect(html).toContain('width="342" height="120" alt="R&amp;D spend"');
  expect(html).not.toContain("<svg");
  const file = imageIn(html);
  expect(file).toStartWith('<svg xmlns="http://www.w3.org/2000/svg" width="684" height="240" viewBox="0 0 342 120"><style>:root{--fg:#fff');
  expect(file).toContain('</style><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 342 120"><text'); // inside the theme, so its own settings win
  expect(file).toContain("R&amp;D spend"); // a bare & would break the whole file
});

test("its viewBox decides its size, doubled for the full-screen viewer, whatever size it gives itself", () => {
  const file = imageIn(drawingHtml(`<svg width="100%" height='900' xmlns="x" viewBox="0,0 342 90.5"><g stroke-width="2"/></svg>`) ?? "");
  expect(file).toContain('width="684" height="181"');
  expect(file).not.toMatch(/100%|900|"x"/);
  expect(file).toContain('stroke-width="2"');
});

test("nothing in a drawing can leave the image's address", () => {
  const html = drawingHtml(`<svg viewBox="0 0 9 9"><text>'"><script>alert(1)</script>"</text></svg>`) ?? "";
  expect(html.match(/<[a-z]+/g)).toEqual(["<figure", "<img"]);
  expect(html.match(/"/g)).toHaveLength(10); // five attributes
});

test("what wouldn't draw, and an svg that is quoted as code, shows as code", () => {
  for (const body of ["a --> b", "<svg><rect/></svg>", '<svg viewBox="0 0 0 0"></svg>']) {
    expect(drawingHtml(body), body).toBeNull();
    expect(md("```drawing\n" + body + "\n```"), body).toStartWith("<pre><code>");
  }
  expect(md("```svg\n" + SVG + "\n```")).toStartWith("<pre><code>");
});

test("a comment renders as nothing, and other raw HTML as its own text", () => {
  expect(md("<!-- note -->\n| a | b |\n|---|---|\n| 1 | 2 |")).not.toContain("note");
  expect(md("<!-- a --> kept <!-- b -->")).toContain("kept");
  expect(md("<b onclick=x>hi</b>")).toContain("&lt;b onclick=x&gt;");
});
