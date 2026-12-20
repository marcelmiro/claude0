import { expect, test } from "bun:test";
import { zoomImage } from "./lightbox.js";
import { md } from "./markup.js";
import { reportParts } from "./report-parts.js";

const origin = "https://vm.example.ts.net:8473";
const id = "ab-12_CD34567890123456";
const url = origin + "/?r=" + id;

test("the report link leaves the caption positions, markdown and final status intact", () => {
  const reply = ["**Check**", "Figure 1. Before", "    example", "Figure 2. After", url + "\nDone: close me."].join("\n\n");
  expect(reportParts(reply, origin)).toEqual({
    id,
    url,
    parts: [
      { text: "**Check**" },
      { number: 1, text: "Before" },
      { text: "    example" },
      { number: 2, text: "After" },
      { text: "Done: close me." },
    ],
  });
  expect(reportParts(url, origin)?.parts).toEqual([]);
});

test("only a bare same-origin link illustrates a reply", () => {
  for (const text of [
    "Figure 1. No link",
    url + "x",
    url + "#x",
    url.slice(0, -1),
    "See " + url,
    "> " + url,
    "[link](" + url + ")",
    "`" + url + "`",
    "```\n" + url + "\n```",
    "    " + url,
    url.replace("vm.", "other."),
  ])
    expect(reportParts(text, origin)).toBeNull();
});

// The report page has no way back, so a report link left in prose must not replace the app.
test("a report link left in prose opens in a new tab; other links don't", () => {
  for (const text of ["See " + url, "- " + url, "[link](" + url + ")"]) expect(md(text)).toContain('target="_blank"');
  expect(md("[docs](https://example.com/docs)")).not.toContain("target=");
});

test("a pinch keeps the chosen pixel under the moving midpoint, with pan bounded and fit restored", () => {
  const fit = { scale: 1, x: 0, y: 0 };
  const from = { x: 40, y: -10, distance: 80 };
  const to = { x: 55, y: -15, distance: 160 };
  const zoom = zoomImage(fit, from, to, 300, 100);
  expect(zoom).toEqual({ scale: 2, x: -25, y: 5 });
  expect(zoomImage(zoom, { ...from, distance: 0 }, { x: 500, y: -500, distance: 0 }, 300, 100)).toEqual({ scale: 2, x: 150, y: -50 });
  expect(zoomImage(zoom, to, from, 300, 100)).toEqual(fit);
  expect(zoomImage(zoom, from, { ...to, distance: 900 }, 300, 100).scale).toBe(6);
});
