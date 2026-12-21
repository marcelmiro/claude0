// History: the windowless archive, browsed by day or searched.
import { signal } from "@preact/signals";
import { useLayoutEffect } from "preact/hooks";
import { html } from "./markup.js";
import { historySession, showHistory, tick } from "./state.js";
import { slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { archivedSession, formatAge, listTitle, repoRank } from "./session-format.js";
import { open } from "./data.js";
import { useSwipeBack } from "./swipe-back.js";
import { snippetHit } from "./search-jump.js";
import { SessionFailures } from "./composer.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").HistoryPayload} HistoryPayload
 * @typedef {import("../../types").HistoryRow} HistoryRow
 */

/** @type {import("@preact/signals").Signal<(HistoryPayload & { q: string, repo: string }) | null>} */
const history = signal(null); // /history payload {rows, before, repos} | null = loading
const historyQuery = signal(""); // search box text (debounced into refreshHistory)
const historyRepo = signal(""); // active repo chip ("" = all)
const historyMore = signal(false); // a page-append fetch is in flight
const historyError = signal(false);
/** @type {{ top: number, left: number | undefined } | null | undefined} */
let position; // History unmounts while Detail is open

// Fetch-on-open by design (no SSE): an archive doesn't change while you look at it,
// and the actions that DO change it (archive/restore) already refetch.
let historySeq = 0; // supersede stale responses while typing
/** @param {{ before?: number | null }} [opts] */
async function refreshHistory(opts = {}) {
  const seq = ++historySeq;
  historyError.value = false;
  const params = new URLSearchParams();
  const q = historyQuery.value.trim();
  if (q) params.set("q", q);
  const repo = historyRepo.value;
  if (repo) params.set("repo", repo);
  if (opts.before) params.set("before", String(opts.before));
  try {
    const r = await fetch(`/history?${params}`, { signal: slowTimeout() });
    if (!r.ok) throw new Error(String(r.status));
    /** @type {HistoryPayload} */
    const data = await bridgeJson(r);
    if (seq !== historySeq) return; // a newer query/page fetch superseded this one
    if (opts.before && history.value) data.rows = [...history.value.rows, ...data.rows];
    history.value = { ...data, q, repo };
  } catch (err) {
    traceCatch(err);
    if (seq === historySeq && !opts.before) historyError.value = true;
  }
}

/** @type {number | undefined} */
let historyDebounce;
/** @param {string} q */
function setHistoryQuery(q) {
  historySeq++;
  historyError.value = false;
  historyQuery.value = q;
  clearTimeout(historyDebounce);
  historyDebounce = setTimeout(() => refreshHistory(), 250);
}

/** @param {string} repo */
function setHistoryRepo(repo) {
  clearTimeout(historyDebounce);
  historyRepo.value = repo;
  void refreshHistory();
}

export function openHistory() {
  clearTimeout(historyDebounce);
  position = null;
  showHistory.value = true;
  history.value = null;
  historyQuery.value = "";
  historyRepo.value = "";
  void refreshHistory();
}

/** @param {HistoryRow} row @param {string} query @param {HTMLElement} root */
function openHistoryRow(row, query, root) {
  position = { top: root.querySelector(".scroll")?.scrollTop ?? 0, left: root.querySelector(".chips")?.scrollLeft };
  historySession.value = archivedSession(row);
  open(row.id, { jump: query ? { id: row.id, query, field: row.matchField, snippet: row.matchSnippet } : null });
}

// Day bucket label for History browse mode: today / yesterday / "fri 18 jul".
/** @param {string} iso @param {number} now */
function dayLabel(iso, now) {
  const d = new Date(iso);
  const startOf = (/** @type {Date} */ x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(new Date(now)) - startOf(d)) / 86400000);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).toLowerCase().replace(/,/g, "");
}

// Snippet text with the first query word that appears in it wrapped for highlight —
// the "why did this row match" cue. Built as elements, never raw HTML.
/** @param {string} snippet @param {string} query @param {import("../../types").MatchField | undefined} field */
function highlightSnippet(snippet, query, field) {
  const hit = snippetHit(snippet, query, field);
  if (!hit) return snippet;
  return html`${snippet.slice(0, hit.start)}<span class="hl">${hit.word}</span>${snippet.slice(hit.start + hit.word.length)}`;
}

// History: the windowless archive. Browse = day-grouped by recency with infinite
// scroll; search = one flat relevance-ranked page with match snippets. Repo chips
// narrow either mode. Rows open the (read-only) thread; restore lives in its dock.
export function History() {
  const h = history.value;
  const q = historyQuery.value.trim();
  const { rootRef } = useSwipeBack(() => (showHistory.value = false));
  useLayoutEffect(() => {
    const root = rootRef.current;
    const scroll = root && root.querySelector(".scroll");
    if (!position || !root || !scroll) return;
    scroll.scrollTop = position.top;
    const chips = root.querySelector(".chips");
    if (chips) chips.scrollLeft = position.left ?? 0;
  }, []);
  // Never open a previous query's snippet using the text now in the search box.
  const stale = h && (h.q !== q || h.repo !== historyRepo.value);
  const rows = h && !stale ? h.rows : [];

  // Chips: Recent repos first (the new-session picker's order), then by match count. The
  // server only facets repos under configured repository roots — temp/scratch clones get no chip.
  const chips = h
    ? [...h.repos].sort((a, b) => repoRank(a.repo) - repoRank(b.repo) || b.count - a.count || a.repo.localeCompare(b.repo))
    : [];

  const loadMore = async () => {
    if (!h || stale || !h.before || historyMore.value) return;
    historyMore.value = true;
    await refreshHistory({ before: h.before });
    historyMore.value = false;
  };
  const onScroll = (/** @type {import("./markup.js").ElementEvent} */ e) => {
    const el = e.target;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 600) void loadMore();
  };

  /** @param {HistoryRow} row */
  const renderRow = (row) => {
    const title = listTitle(row);
    // Search shows WHY it matched; browse shows how the session ended (or its summary).
    // Never echo the title as the sub-line.
    const rawSub = q && row.matchSnippet ? row.matchSnippet : row.lastAssistant || row.summary || "";
    const sub = rawSub && rawSub !== title ? rawSub : "";
    return html`
      <button type="button" class="row" key=${row.id} onClick=${() => rootRef.current && openHistoryRow(row, q, rootRef.current)}>
        <span
          class="dot"
          style=${`background:${row.isActive ? "var(--mint)" : "transparent"};box-shadow:inset 0 0 0 1.5px ${
            row.isActive ? "var(--mint)" : "rgba(180,180,180,0.55)"
          }`}
        ></span>
        <span class="grow">
          <span class="name">${title}<span class="repotag">${row.repo === "~" ? "home" : row.repo}</span></span>
          ${sub && html`<span class="sub">${q && row.matchSnippet ? highlightSnippet(sub, q, row.matchField) : sub}</span>`}
        </span>
        <span class="age">${formatAge(row.modified)}</span>
      </button>`;
  };

  // Browse mode groups by day (counts are of loaded rows; they fill in as you scroll).
  // Search results stay flat: relevance order isn't chronological.
  /** @type {{ label: string, rows: HistoryRow[] }[]} */
  const groups = [];
  if (!q) {
    for (const row of rows) {
      const label = dayLabel(row.modified, tick.value);
      let g = groups[groups.length - 1];
      if (!g || g.label !== label) groups.push((g = { label, rows: [] }));
      g.rows.push(row);
    }
  }

  return html`
    <div class="screen" ref=${rootRef}>
      <div class="listhead">
        <button class="iconbtn" onClick=${() => (showHistory.value = false)} aria-label="Back">‹</button>
        <h1 style="margin:0">history</h1>
      </div>
      <div class="histsearch">
        <input
          type="search"
          placeholder="search sessions…"
          value=${historyQuery.value}
          onInput=${(/** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e) => setHistoryQuery(e.currentTarget.value)}
        />
      </div>
      ${
        chips.length > 1 &&
        html`<div class="chips">
        <button class=${historyRepo.value === "" ? "chip on" : "chip"} onClick=${() => setHistoryRepo("")}>all</button>
        ${chips.map(
          (c) => html`<button
            key=${c.repo}
            class=${historyRepo.value === c.repo ? "chip on" : "chip"}
            onClick=${() => setHistoryRepo(historyRepo.value === c.repo ? "" : c.repo)}
          >
            ${c.repo === "~" ? "home" : c.repo}<span class="chipcount">${c.count}</span>
          </button>`,
        )}
      </div>`
      }
      <div class="scroll" onScroll=${onScroll}>
        ${
          historyError.value
            ? html`<button class="row" onClick=${() => refreshHistory()}>Couldn’t load results. Tap to retry.</button>`
            : (h === null || stale) && html`<div class="sub" style="padding:8px">${q ? "searching…" : "loading history…"}</div>`
        }
        ${!historyError.value && !stale && h !== null && rows.length === 0 && html`<div class="sub" style="padding:8px">${q ? "no matching sessions" : "no sessions"}</div>`}
        ${
          q
            ? rows.map(renderRow)
            : groups.map(
                (g) => html`
                <div class="group" key=${g.label}>
                  <div class="repo">${g.label}<span class="daycount">${g.rows.length}</span></div>
                  ${g.rows.map(renderRow)}
                </div>
              `,
              )
        }
        ${historyMore.value && html`<div class="sub" style="padding:8px">loading…</div>`}
      </div>
      <${SessionFailures} />
    </div>
  `;
}
