import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cutPassage, oneEdit, stem, vocabularyOf, waysFor, wordsOf, type Looked } from "./search-words";

/** `query` looked up in `text` alone, every word saying as much as any other. */
function look(text: string, query: string): Looked[] {
  const words = wordsOf(text);
  const vocabulary = vocabularyOf(new Set(words));
  return query.split(" ").map((word) => ({
    ways: waysFor(wordsOf(word), vocabulary, (way) =>
      words.some((w, i) => way.is(w) && way.head.every((h, k) => words[i - way.head.length + k] === h)),
    ),
    idf: 1,
  }));
}
const lit = (text: string, query: string) => {
  const cut = cutPassage(text, look(text, query));
  return cut && cut.hits.map(([from, to]) => cut.text.slice(from, to));
};

test("words are split as the index splits them", () => {
  const db = new Database(":memory:");
  db.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='unicode61 remove_diacritics 2')");
  db.exec("CREATE VIRTUAL TABLE v USING fts5vocab(t, 'row')");
  const odd = "Café PINGÜÍ l·l ENG-2687 it's naïve foo_bar a/b.ts #212 C++ 🚀rocket x² 검색 ΆΛΦΑ мой за\u0301мок がんばれ 搜索";
  db.run("INSERT INTO t VALUES (?)", [odd]);
  const indexed = db.query<{ term: string }, []>("SELECT term FROM v").all();
  db.close();
  expect([...new Set(wordsOf(odd))].sort()).toEqual(indexed.map((r) => r.term).sort());
});

test("stem joins a word's inflections and leaves short words and ids alone", () => {
  for (const [a, b] of [
    ["rename", "renaming"],
    ["notification", "notifications"],
    ["reject", "rejection"],
    ["stop", "stopped"],
    ["query", "queries"],
    ["crash", "crashes"],
  ] as const)
    expect(stem(a), `${a} / ${b}`).toBe(stem(b));
  expect(stem("status")).not.toBe(stem("state"));
  expect([stem("ids"), stem("v2s")]).toEqual(["ids", "v2s"]);
});

test("one edit: a letter dropped, added or changed, or two neighbours swapped", () => {
  for (const typo of ["serch", "seaarch", "seatch", "saerch"]) expect(oneEdit(typo, "search"), typo).toBe(true);
  for (const other of ["sarhc", "seach es", "research"]) expect(oneEdit(other, "search"), other).toBe(false);
});

test("a word matches itself, its inflections, what it starts, and a typo of it, always from the start of a word", () => {
  expect(lit("the rename of windows", "rename")).toEqual(["rename"]);
  expect(lit("renaming windows", "rename")).toEqual(["renaming"]);
  expect(lit("authentication by oauth", "auth")).toEqual(["authentication"]);
  expect(lit("push notifications", "notifcation")).toEqual(["notifications"]);
  expect(lit("Café tomorrow", "cafe")).toEqual(["Café"]);
  expect(lit("it shows the socket 442185", "how")).toBeNull();
});

test("an id matches whole, with or without its hyphen, and is never guessed at", () => {
  expect(lit("see ENG-2687 today", "eng-2687")).toEqual(["ENG-2687"]);
  expect(lit("see ENG-2687 today", "eng-26")).toEqual(["ENG-2687"]);
  expect(lit("see TF-1639 today", "tf1639")).toEqual(["TF-1639"]);
  expect(lit("see TF-1639 today", "tf16")).toEqual(["TF-1639"]);
  expect(lit("see TF-1639 today", "tf-1638")).toBeNull();
  expect(lit("see TF-1639 today", "tf1638")).toBeNull();
  expect(lit("gpt-45 and then gpt-4 itself", "gpt-4")).toEqual(["gpt-4"]);
});

test("a passage is cut where most of the query is, its match near the left edge", () => {
  const filler = "nothing to see here ".repeat(20);
  const text = `the resurrect alone. ${filler}then the crash broke resurrect again. ${filler}`;
  const cut = cutPassage(text, look(text, "resurrect crash"))!;
  expect(cut.text).toStartWith("…then the crash broke resurrect again.");
  expect(cut.text).toEndWith("…");
  expect(cut.hits.map(([from, to]) => cut.text.slice(from, to))).toEqual(["crash", "resurrect"]);
  expect(cut.hits[0]![1]).toBeLessThanOrEqual(45); // what a phone row shows
});

test("a matched word longer than the view still gets its passage", () => {
  expect(lit("Fixed HttpClientConnectionConfigurationException after it", "http")).toEqual(["HttpClientConnectionConfigurationException"]);
});

test("a word that matches nothing doesn't take the other words' marks away", () => {
  const looked = look("fix the sidebar", "fix qqzzx").map((l, i) => ({ ...l, idf: i ? 7 : 1 }));
  expect(looked[1]!.ways).toEqual([]);
  expect(cutPassage("fix the sidebar", looked)?.hits).toEqual([[0, 3]]);
});

test("a passage starts at the word that says the most when both don't fit in view", () => {
  const text = `it did raise one runtime point that I will weigh once more after the wake prompt`;
  const looked = look(text, "did wake").map((l, i) => ({ ...l, idf: i ? 3 : 1 }));
  const cut = cutPassage(text, looked)!;
  expect(cut.text).toStartWith("…after the wake prompt");
  expect(cut.hits).toEqual([[11, 15]]);
});
