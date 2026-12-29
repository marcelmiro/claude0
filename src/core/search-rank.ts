/** Search's ranking, shared by the sidebar and portkey: ADR 36, docs/search.md § Ranking. */
import type { SearchMatch } from "../types";
import type { SearchEntry } from "./search";
import { searchIndex, type ProseIndex } from "./search-index";
import {
  cutPassage,
  marksIn,
  matchesAt,
  spansOf,
  vocabularyOf,
  waysFor,
  wordsOf,
  type Looked,
  type Vocabulary,
  type Way,
} from "./search-words";

// docs/search.md § Ranking says what each of these is for.
const NAME = 6;
const PROMPT = 4;
const BRANCH = 2;
const REPO = 2;
const PASSAGE = 0.3;
const TEXT_LENGTH = 0.5;
const PROSE_LENGTH = 0.75;
const SATURATION = 1.2;
const RECENCY = 0.1;
const RECENCY_HALF_LIFE_DAYS = 30;
/** Share of the best session's matched weight below which a session is no result. */
const KEEP = 0.3;

interface Found {
  /** Best first; newest first when the query has no words. */
  entries: SearchEntry[];
  /** Reads the session's passage, so call it only for rows about to be shown. */
  match(entry: SearchEntry): SearchMatch | undefined;
}

export interface SessionSearch {
  /** Every session, those a program started included: what finds one by its id. */
  all: SearchEntry[];
  /** `repo:<name>` keeps only repos starting with <name>; several OR together. */
  find(query: string): Found;
}

/** Longer texts hold more words by chance: 1 at the average length. */
function lengthNorms(lengths: number[], share: number): number[] {
  const average = lengths.reduce((a, l) => a + l, 0) / lengths.length || 1;
  return lengths.map((l) => 1 - share + (share * l) / average);
}

interface Field {
  weight: number;
  words: string[][];
  norms: number[];
}

function field(texts: string[], weight: number, lengthShare: number): Field {
  const words = texts.map(wordsOf);
  return {
    weight,
    words,
    norms: lengthNorms(
      words.map((w) => w.length),
      lengthShare,
    ),
  };
}

/** `all` must come newest first. Texts are read on the first query that needs them. */
export function buildSearch(all: SearchEntry[], index: ProseIndex = searchIndex): SessionSearch {
  const entries = all.filter((e) => !e.automated);
  const position = new Map(entries.map((e, i) => [e.sessionId, i]));
  const repoNames = entries.map((e) => wordsOf(e.repo).join(" "));

  let texts: { fields: Field[]; vocabulary: Vocabulary } | null = null;
  function readTexts() {
    if (texts) return texts;
    const fields = [
      field(
        entries.map((e) => e.name),
        NAME,
        TEXT_LENGTH,
      ),
      field(
        entries.map((e) => e.firstPrompt),
        PROMPT,
        TEXT_LENGTH,
      ),
      field(
        entries.map((e) => e.branch),
        BRANCH,
        0,
      ),
      field(
        entries.map((e) => e.repo),
        REPO,
        0,
      ),
    ];
    const terms = new Set(index.terms());
    for (const f of fields) for (const words of f.words) for (const w of words) terms.add(w);
    texts = { fields, vocabulary: vocabularyOf(terms) };
    return texts;
  }

  // The indexer can move passages between two keystrokes, so this follows the index, not the entries.
  let prose: { version: string | null; owner: Map<number, number>; norms: number[] } | null = null;
  function readProse() {
    const version = index.version();
    if (prose?.version === version) return prose;
    const owner = new Map<number, number>();
    const chars = entries.map(() => 0);
    for (const p of index.passages()) {
      const i = position.get(p.session);
      if (i === undefined) continue;
      owner.set(p.id, i);
      chars[i] = (chars[i] ?? 0) + p.chars;
    }
    prose = { version, owner, norms: lengthNorms(chars, PROSE_LENGTH) };
    return prose;
  }

  /** Where a query word is, and how much each session holds of it. */
  function look(phrase: string[]) {
    const { fields, vocabulary } = readTexts();
    const { owner, norms } = readProse();
    const passages = new Map<number, number>();
    const inFields = fields.map(() => new Float64Array(entries.length));
    const amount = new Float64Array(entries.length);
    const worth = new Float64Array(entries.length);

    const ways = waysFor(phrase, vocabulary, (way: Way) => {
      let any = false;
      for (const id of index.find(way.fts)) {
        if (!owner.has(id)) continue;
        any = true;
        if (!passages.has(id)) passages.set(id, way.worth);
      }
      fields.forEach((f, k) => {
        const best = inFields[k]!;
        f.words.forEach((words, i) => {
          if (!words.some((_, w) => matchesAt(way, words, w))) return;
          any = true;
          best[i] = Math.max(best[i]!, way.worth);
        });
      });
      return any;
    });

    for (const [id, w] of passages) {
      const i = owner.get(id)!;
      amount[i]! += (PASSAGE * w) / norms[i]!;
      worth[i] = Math.max(worth[i]!, w);
    }
    fields.forEach((f, k) => {
      inFields[k]!.forEach((w, i) => {
        amount[i]! += (f.weight * w) / f.norms[i]!;
        worth[i] = Math.max(worth[i]!, w);
      });
    });
    const sessions = worth.reduce((a, w) => a + w, 0);
    return { ways, passages, amount, idf: Math.log(1 + (entries.length - sessions + 0.5) / (sessions + 0.5)) };
  }

  /** Again when the index moved during it: an id read before a commit can be another session's after it. */
  function find(query: string): Found {
    for (let tries = 1; ; tries++) {
      const version = index.version();
      const found = findOnce(query, version);
      if (tries === 3 || index.version() === version) return found;
    }
  }

  function findOnce(query: string, version: string | null): Found {
    const scopes: string[] = [];
    const phrases: string[][] = [];
    for (const token of query.toLowerCase().split(/\s+/)) {
      if (token.startsWith("repo:")) {
        if (token.length > 5) scopes.push(token.slice(5)); // a bare "repo:" mid-typing filters nothing
        continue;
      }
      const phrase = wordsOf(token);
      if (phrase.length) phrases.push(phrase);
    }
    const pool = entries.flatMap((e, i) => (!scopes.length || scopes.some((s) => e.repo.toLowerCase().startsWith(s)) ? [i] : []));
    const listed = (order: number[]) => order.map((i) => entries[i]!);
    if (!phrases.length) return { entries: listed(pool), match: () => undefined };

    // A phrase nobody wrote ("web-pusj") is tried word by word, unless it is an id.
    const looked = phrases.flatMap((phrase) => {
      const l = look(phrase);
      return l.ways.length || phrase.length === 1 || /\p{N}/u.test(phrase.join("")) ? [l] : phrase.map((w) => look([w]));
    });

    const score = new Float64Array(entries.length);
    const matched = new Float64Array(entries.length);
    const together = new Map<number, number>();
    for (const { passages, amount, idf } of looked) {
      amount.forEach((a, i) => {
        if (!a) return;
        score[i]! += (idf * a * (SATURATION + 1)) / (SATURATION + a);
        matched[i]! += idf;
      });
      for (const [id, w] of passages) together.set(id, (together.get(id) ?? 0) + idf * w);
    }
    // Each session's passage holding the most of the query: the one its row shows.
    const { owner } = readProse();
    const best = new Map<number, { id: number; sum: number }>();
    for (const [id, sum] of together) {
      const i = owner.get(id);
      if (i === undefined) continue;
      if (sum > (best.get(i)?.sum ?? 0)) best.set(i, { id, sum });
    }

    const now = Date.now();
    let most = 0;
    for (const i of pool) {
      most = Math.max(most, matched[i]!);
      if (looked.length > 1) score[i]! += best.get(i)?.sum ?? 0;
      const days = Math.max(0, now - entries[i]!.modified.getTime()) / 86_400_000;
      score[i]! *= 1 + RECENCY * 2 ** (-days / RECENCY_HALF_LIFE_DAYS);
    }
    // A repo's name and nothing else asks for that repo: its sessions, newest first, then the mentions.
    const bare = phrases.flat().join(" ");
    const inRepo = (i: number) => repoNames[i] === bare;
    const order = pool.filter((i) => inRepo(i) || (matched[i]! > 0 && matched[i]! >= KEEP * most));
    order.sort((a, b) => {
      if (inRepo(a) || inRepo(b)) return inRepo(a) && inRepo(b) ? a - b : inRepo(a) ? -1 : 1;
      return score[b]! - score[a]! || a - b;
    });

    return {
      entries: listed(order),
      match(entry) {
        const i = position.get(entry.sessionId);
        const id = i === undefined ? undefined : best.get(i)?.id;
        const prose = id !== undefined && index.version() === version ? index.text(id) : undefined;
        return matchIn(entry, prose ?? "", looked);
      },
    };
  }

  return { all, find };
}

function matchIn(entry: SearchEntry, prose: string, looked: Looked[]): SearchMatch | undefined {
  // `clip` ends a cut prompt with "...", which its thread doesn't have.
  const prompt = entry.firstPrompt.replace(/\.\.\.$/, "");
  const all = [prose, prompt, entry.name, entry.branch].map((text) => marksIn(text, looked));
  // A word that says little ("the") stays unmarked beside one that says more, if that one is on this row.
  const telling = Math.max(...all.flat().map((m) => looked[m.word]!.idf)) / 4;
  const [inProse = [], inPrompt = [], name = [], branch = []] = all.map((marks) => marks.filter((m) => m.value >= telling));
  const passage = cutPassage(prose, inProse) ?? cutPassage(prompt, inPrompt);
  const shown = new Set([...(passage?.words ?? []), ...name.map((m) => m.word)]);
  const match: SearchMatch = {};
  if (passage) match.passage = { text: passage.text, hits: passage.hits };
  if (name.length) match.name = spansOf(name);
  if (branch.some((m) => !shown.has(m.word))) match.branch = spansOf(branch);
  return Object.keys(match).length ? match : undefined;
}
