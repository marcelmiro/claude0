/** How a query word matches text: docs/search.md § What a word matches. */
import type { HitSpan } from "../types";

/** What a match is worth when it isn't the word itself. */
const STEM = 0.65;
const PREFIX = 0.4;
const TYPO = 0.5;

/** unicode61 takes the accents off Latin letters only: "검", "ά" and "й" stay whole. */
const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

/** The words FTS5's unicode61 tokenizer indexes, as it stores them. */
export const wordsOf = (text: string): string[] => fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Joins the inflections of a word. Not always a real word: only ever compared with another stem. */
export function stem(word: string): string {
  if (word.length < 4 || /\p{N}/u.test(word)) return word;
  let s = word;
  if (s.endsWith("ies") && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (/(sh|ch|x|ss|z)es$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  const suffixed = /^(.*[aeiouy].*?)(ing|ed|er|ation|ion|ment|al|ly)$/.exec(s);
  if (suffixed?.[1] && suffixed[1].length >= 3) s = suffixed[1];
  if (/([bdgklmnprt])\1$/.test(s)) s = s.slice(0, -1);
  return s.replace(/(?<=..)[ey]$/, "");
}

/** One letter dropped, added or changed, or two neighbours swapped. */
export function oneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

/** A typo in a half-typed word counts too: "notifc" is one edit from the start of "notification". */
function nearby(word: string, terms: Iterable<string>): string[] {
  const near: string[] = [];
  for (const t of terms) {
    const started = word.length > 4 && t.length > word.length;
    if (oneEdit(word, t) || (started && (oneEdit(word, t.slice(0, word.length)) || oneEdit(word, t.slice(0, word.length + 1)))))
      near.push(t);
  }
  return near;
}

/** One way a query word can match: the words of `head` exactly, then a word that `is` right. */
export interface Way {
  worth: number;
  head: string[];
  is: (word: string) => boolean;
  /** The same question, for the index. */
  fts: string;
}

const exact = (phrase: string[]): Way => {
  const last = phrase.at(-1);
  return { worth: 1, head: phrase.slice(0, -1), is: (w) => w === last, fts: `"${phrase.join(" ")}"` };
};
const starting = (phrase: string[]): Way => {
  const last = phrase.at(-1) ?? "";
  return { worth: PREFIX, head: phrase.slice(0, -1), is: (w) => w.startsWith(last), fts: `"${phrase.join(" ")}"*` };
};
const anyOf = (terms: string[], worth: number): Way => {
  const set = new Set(terms);
  return { worth, head: [], is: (w) => set.has(w), fts: terms.map((t) => `"${t}"`).join(" OR ") };
};

export const matchesAt = (way: Way, words: string[], i: number): boolean =>
  i >= way.head.length && way.is(words[i] ?? "") && way.head.every((h, k) => words[i - way.head.length + k] === h);

export interface Vocabulary {
  terms: Set<string>;
  byStem: Map<string, string[]>;
}

export function vocabularyOf(terms: Set<string>): Vocabulary {
  const byStem = new Map<string, string[]>();
  for (const t of terms) {
    const s = stem(t);
    const same = byStem.get(s);
    if (same) same.push(t);
    else byStem.set(s, [t]);
  }
  return { terms, byStem };
}

/**
 * The ways `phrase` (a query word split at its punctuation) matches something, best first. `found` runs
 * one and says whether it did. A typo is guessed only for a word nothing has, and never in an id: a wrong
 * ticket number must not show another ticket.
 */
export function waysFor(phrase: string[], vocabulary: Vocabulary, found: (way: Way) => boolean): Way[] {
  const ways: Way[] = [];
  const tryWay = (way: Way): boolean => {
    const any = found(way);
    if (any) ways.push(way);
    return any;
  };
  const word = phrase.at(-1) ?? "";
  const single = phrase.length === 1;
  let literal = tryWay(exact(phrase));
  // The hyphen is on the phone's second keyboard: "tf1639" finds TF-1639.
  const id = single ? /^(\p{L}+)(\p{N}+)$/u.exec(word) : null;
  if (id?.[1] && id[2]) literal = tryWay(exact([id[1], id[2]])) || literal;
  if (single) {
    const inflections = (vocabulary.byStem.get(stem(word)) ?? []).filter((t) => t !== word);
    if (inflections.length) tryWay(anyOf(inflections, STEM));
  }
  if (word.length > 1) literal = tryWay(starting(phrase)) || literal;
  if (id?.[1] && id[2] && id[2].length > 1) literal = tryWay(starting([id[1], id[2]])) || literal;
  if (!literal && single && word.length > 3 && !/\p{N}/u.test(word)) {
    const near = nearby(word, vocabulary.terms);
    if (near.length) tryWay(anyOf(near, TYPO));
  }
  return ways;
}

/** A query word after the search: the ways it matched, and how much finding it says. */
export interface Looked {
  ways: Way[];
  idf: number;
}

interface Mark {
  from: number;
  to: number;
  /** Index into the query's words. */
  word: number;
  value: number;
}

/** Every place the query matches in `text`, without the words that say little ("the" in a longer query). */
export function marksIn(text: string, looked: Looked[]): Mark[] {
  const at = [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((m) => ({ from: m.index, to: m.index + m[0].length, word: fold(m[0]) }));
  const words = at.map((x) => x.word);
  const telling = Math.max(...looked.map((l) => (l.ways.length ? l.idf : 0))) / 4;
  const marks: Mark[] = [];
  at.forEach((x, i) => {
    looked.forEach((l, word) => {
      const way = l.ways.find((w) => matchesAt(w, words, i));
      const value = way ? l.idf * way.worth : 0;
      if (way && value >= telling) marks.push({ from: at[i - way.head.length]?.from ?? x.from, to: x.to, word, value });
    });
  });
  return marks;
}

/** In reading order, without the overlaps two query words matching one word leave. */
export function spansOf(marks: Mark[]): HitSpan[] {
  const spans: HitSpan[] = [];
  for (const m of marks.toSorted((a, b) => a.from - b.from || b.to - a.to)) {
    if (m.from >= (spans.at(-1)?.[1] ?? 0)) spans.push([m.from, m.to]);
  }
  return spans;
}

/** What a phone row fits. Wider ones show the rest of LENGTH. */
const IN_VIEW = 45;
const BEFORE = 12;
const LENGTH = 120;

/** From just before a match, the one with the most of the query in view after it. */
export function cutPassage(text: string, looked: Looked[]): { text: string; hits: HitSpan[]; words: Set<number> } | null {
  const marks = marksIn(text, looked);
  let first: Mark | undefined;
  let most = 0;
  for (const m of marks) {
    const best = new Map<number, number>();
    for (const o of marks) {
      if (o === m || (o.from >= m.from && o.to <= m.from + IN_VIEW - BEFORE)) best.set(o.word, Math.max(best.get(o.word) ?? 0, o.value));
    }
    const sum = [...best.values()].reduce((a, b) => a + b, 0);
    if (sum > most) [first, most] = [m, sum];
  }
  if (!first) return null;
  let start = Math.max(0, first.from - BEFORE);
  if (start) {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space < first.from) start = space + 1;
  }
  const end = Math.min(text.length, start + LENGTH);
  const lead = start ? "…" : "";
  const shown = marks.filter((m) => m.from >= start && m.to <= end);
  const shift = lead.length - start;
  return {
    text: lead + text.slice(start, end) + (end < text.length ? "…" : ""),
    hits: spansOf(shown).map(([from, to]): HitSpan => [from + shift, to + shift]),
    words: new Set(shown.map((m) => m.word)),
  };
}
