import { expect, test } from "bun:test";
import { zoomImage } from "./lightbox.js";
import { md } from "./markup.js";
import { gist, reportParts, reportReply } from "./report-parts.js";
import { exchanges } from "./exchanges.js";
import { DONE, isPromptTurn, NEEDS_YOU, RUNNING } from "../../shared/message-text.js";
import type { SlimTurn } from "../../types";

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

test("a second Portkey on the host draws the images of a link to the first", () => {
  const reply = "Figure 1. Before\n\n" + url;
  expect(reportParts(reply, "https://vm.example.ts.net:23069")).toEqual(reportParts(reply, origin));
  expect(reportParts(reply, origin)?.id).toBe(id);
});

test("only a bare link to this host illustrates a reply", () => {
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

// In the app's own window there is no way back.
test("a link in a reply opens beside the app", () => {
  for (const text of ["See " + url, "- " + url, "[link](" + url + ")"]) expect(md(text)).toContain('target="_blank"');
  expect(md("[docs](https://example.com/docs)")).toContain('target="_blank"');
});

test("the report link is found in an earlier reply of a prompt, not only its newest", () => {
  const text = (role: "user" | "assistant", turnIndex: number, body: string): SlimTurn => ({
    role,
    turnIndex,
    content: [{ type: "text", text: body }],
  });
  const turns = [
    text("user", 1, "Show the checkout"),
    text("assistant", 1, `Figure 1. Checkout\n\n${url}`),
    text("assistant", 2, "The background job finished."),
  ];
  const exs = exchanges(
    turns.map((turn, i) => ({ turn, i })),
    isPromptTurn,
  );
  expect(exs[0]!.reply).toBe("The background job finished.");
  expect(reportReply(exs, url, origin)).toEqual({ prompt: { turn: turns[0]!, i: 0 }, reply: `Figure 1. Checkout\n\n${url}` });
  expect(reportReply(exs, url.replace(id, "x".repeat(22)), origin)).toBeNull();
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

test("an older report keeps its first paragraph and its closing line", () => {
  const cases: [name: string, reply: string, open: string | undefined, close: string | undefined][] = [
    [
      "both",
      "**Done.** It works.\n\n- a\n- b\n\nNeeds you: **Merge?** Merge it (I recommend yes)",
      "**Done.** It works.",
      "Needs you: **Merge?** Merge it (I recommend yes)",
    ],
    [
      "a heading, a table or a figure's caption first",
      "### Result\n\n| a |\n|---|\n| 1 |\n\nFigure 1. Before\n\nIt holds.\n\nDone: close me.",
      "It holds.",
      "Done: close me.",
    ],
    [
      "what brings Claude back is left out",
      "Two reviews run.\n\nRunning: both reviews, ETA 5 min, armed: each resumes me",
      "Two reviews run.",
      "Running: both reviews, ETA 5 min",
    ],
    ["the closing line under the last paragraph's own", "First.\n\nLast.\nDone: close me.", "First.", "Done: close me."],
    ["words after the closing line", "First.\n\nNeeds you: **Merge?**\n\nAlso possible: a test.", "First.", "Needs you: **Merge?**"],
    ["a closing line with its words in bold", "First.\n\n**Needs you**: **Merge?**", "First.", "**Needs you**: **Merge?**"],
    ["no closing line", "Just this.", "Just this.", ""],
    ["only a list", "- one\n- two", "one", ""],
    ["only code", "```\nx\n```", undefined, undefined],
  ];
  for (const line of ["**Needs you**: a", "> Needs you: a", "needs you: a", "*Running: a", "- Done: a", "Done — a"]) {
    expect(
      [NEEDS_YOU, RUNNING, DONE].some((closing) => closing.test(line)),
      line,
    ).toBe(true);
    if (!/^[>-]/.test(line)) cases.push([line, `First.\n\n${line}`, "First.", line]); // a quote or a list isn't a paragraph
  }
  for (const [name, reply, open, close] of cases) {
    const kept = gist(reply);
    expect([kept?.open, kept?.close], name).toEqual([open, close]);
  }
});
