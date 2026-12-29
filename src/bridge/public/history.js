import { signal } from "@preact/signals";
import { useLayoutEffect, useRef } from "preact/hooks";
import { fmtDay } from "/time-ago.js";
import { html } from "./markup.js";
import { historySession, showHistory, tick } from "./state.js";
import { slowTimeout, traceNet } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { archivedSession, formatAge, listTitle, plural, repoRank, subLine } from "./session-format.js";
import { open } from "./data.js";
import { useSwipeBack } from "./swipe-back.js";
import { plainText } from "./exchanges.js";
import { SessionFailures } from "./send-failures.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").HistoryPayload} HistoryPayload
 * @typedef {import("../../types").HistoryRow} HistoryRow
 * @typedef {import("../../types").HitSpan} HitSpan
 */

/** @type {import("@preact/signals").Signal<(HistoryPayload & { q: string, repo: string }) | null>} */
const history = signal(null); // null = loading. Its q and repo, not the box's, are what its rows answer.
const historyQuery = signal("");
const historyRepo = signal(""); // "" = all
const historyMore = signal(false); // fetching the next page
const historySlow = signal(false); // the answer is taking long enough to say so
const historyError = signal(false);
/** @type {{ top: number, left: number | undefined } | null | undefined} */
let position; // kept here because History unmounts while Detail is open

// Fetched on open, with no SSE: an archive rarely changes while you look at it.
let historySeq = 0;
/** @param {{ offset?: number }} [opts] */
async function refreshHistory({ offset } = {}) {
  const seq = ++historySeq;
  historyError.value = false;
  const params = new URLSearchParams();
  const q = historyQuery.value.trim();
  if (q) params.set("q", q);
  const repo = historyRepo.value;
  if (repo) params.set("repo", repo);
  if (offset) params.set("offset", String(offset));
  const slow = setTimeout(() => seq === historySeq && !offset && (historySlow.value = true), 400);
  try {
    const r = await fetch(`/history?${params}`, { signal: slowTimeout() });
    if (!r.ok) throw new Error(String(r.status));
    /** @type {HistoryPayload} */
    const data = await bridgeJson(r);
    if (seq !== historySeq) return;
    if (offset && history.value) {
      // A session that gained a turn since the last page shifts the ones after it.
      const have = new Set(history.value.rows.map((row) => row.id));
      data.rows = [...history.value.rows, ...data.rows.filter((row) => !have.has(row.id))];
    }
    history.value = { ...data, q, repo };
  } catch (err) {
    traceCatch(err);
    if (seq === historySeq && !offset) historyError.value = true;
  } finally {
    clearTimeout(slow);
    if (seq === historySeq) historySlow.value = false;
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
  historyDebounce = setTimeout(() => refreshHistory(), 100);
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

/** @param {HistoryRow} row @param {NonNullable<typeof history.value>} list @param {HTMLElement} root */
function openHistoryRow(row, list, root) {
  position = { top: root.querySelector(".scroll")?.scrollTop ?? 0, left: root.querySelector(".chips")?.scrollLeft };
  historySession.value = archivedSession(row);
  const { q, repo, total, rows } = list;
  // docs/search.md § What was opened
  if (q)
    traceNet({ kind: "search", surface: "phone", at: new Date().toISOString(), q, repo, rank: rows.indexOf(row) + 1, total, id: row.id });
  open(row.id, { jump: q ? { id: row.id, query: q, passage: row.match?.passage } : null });
}

/** Without the markdown marks a one-line preview can't draw. @param {string} text */
const unmarked = (text) =>
  text
    .replace(/[*`]|#{2,}\s?/g, "")
    .replace(/\|(?:[\s:-]*\|)*/g, " ")
    .replace(/ {2,}/g, " ");

/** @param {string} text @param {HitSpan[] | undefined} hits */
function lit(text, hits = []) {
  let at = 0;
  const parts = hits.map(([from, to]) => {
    const before = text.slice(at, from);
    at = to;
    return html`${unmarked(before)}<span class="hl">${unmarked(text.slice(from, to))}</span>`;
  });
  return html`${parts}${unmarked(text.slice(at))}`;
}

/** @param {HistoryRow} row @param {string} q */
function rowSub(row, q) {
  const { branch, passage } = row.match ?? {};
  if (branch) return lit(row.branch, branch);
  if (passage) return lit(passage.text, passage.hits);
  return q ? subLine(row) : plainText(row.lastAssistant || "") || subLine(row);
}

export function History() {
  const h = history.value;
  const { rootRef } = useSwipeBack(() => (showHistory.value = false));
  useLayoutEffect(() => {
    const root = rootRef.current;
    const scroll = root && root.querySelector(".scroll");
    if (!position || !root || !scroll) return;
    scroll.scrollTop = position.top;
    const chips = root.querySelector(".chips");
    if (chips) chips.scrollLeft = position.left ?? 0;
  }, []);
  // A new list starts at its top; the one Back returns to keeps its place (above).
  const list = h && `${h.repo} ${h.q}`;
  const shown = useRef({ list, q: h?.q });
  useLayoutEffect(() => {
    const was = shown.current;
    if (was.list === list) return;
    shown.current = { list, q: h?.q };
    const scroll = rootRef.current?.querySelector(".scroll");
    if (scroll) scroll.scrollTop = 0;
    // A search reorders the chips; picking one doesn't.
    const strip = rootRef.current?.querySelector(".chips");
    if (strip && was.q !== h?.q) strip.scrollLeft = 0;
  }, [list]);
  const q = h?.q ?? "";
  const rows = h?.rows ?? [];
  // Another query's rows stay up until its own arrive, but don't grow.
  const stale = h && (q !== historyQuery.value.trim() || h.repo !== historyRepo.value);

  // The server counts only your own repos (`historyPayload`), so temp and scratch clones get no chip.
  // A search puts the repos it found most in first.
  // The picked one leads a search, or its new place could be off screen.
  const picked = historyRepo.value;
  const chips = [...(h?.repos ?? [])];
  if (picked && !chips.some((c) => c.repo === picked)) chips.push({ repo: picked, count: 0 });
  const lead = (/** @type {{ repo: string }} */ c) => Number(q !== "" && c.repo === picked);
  chips.sort(
    (a, b) => lead(b) - lead(a) || (q ? 0 : repoRank(a.repo) - repoRank(b.repo)) || b.count - a.count || a.repo.localeCompare(b.repo),
  );

  const loadMore = async () => {
    if (!h || stale || !h.next || historyMore.value) return;
    historyMore.value = true;
    await refreshHistory({ offset: h.next });
    historyMore.value = false;
  };
  const onScroll = (/** @type {import("./markup.js").ElementEvent} */ e) => {
    const el = e.target;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 600) void loadMore();
  };

  /** @param {HistoryRow} row */
  const renderRow = (row) => {
    const title = listTitle(row);
    const sub = rowSub(row, q);
    return html`
      <button type="button" class="row" key=${row.id} onClick=${() => h && rootRef.current && openHistoryRow(row, h, rootRef.current)}>
        <span
          class="dot"
          style=${`background:${row.isActive ? "var(--mint)" : "transparent"};box-shadow:inset 0 0 0 1.5px ${
            row.isActive ? "var(--mint)" : "rgba(180,180,180,0.55)"
          }`}
        ></span>
        <span class="grow">
          <span class="name">${row.name ? lit(title, row.match?.name) : title}<span class="repotag">${row.repo === "~" ? "home" : row.repo}</span></span>
          ${sub && html`<span class="sub">${sub}</span>`}
        </span>
        <span class="age">${formatAge(row.modified)}</span>
      </button>`;
  };

  // Search results stay flat: relevance order isn't chronological. The counts are of loaded rows, so
  // they grow as you scroll.
  /** @type {{ label: string, rows: HistoryRow[] }[]} */
  const groups = [];
  if (!q) {
    for (const row of rows) {
      const label = fmtDay(Date.parse(row.modified), tick.value);
      let g = groups[groups.length - 1];
      if (!g || g.label !== label) groups.push((g = { label, rows: [] }));
      g.rows.push(row);
    }
  }

  let count = "";
  if (historySlow.value || (!h && !historyError.value)) count = historyQuery.value.trim() ? "searching…" : "loading history…";
  else if (h && !historyError.value) count = h.total ? plural(h.total, "session") : q ? "no matching sessions" : "no sessions";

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
        (chips.length > 1 || picked) &&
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
      <div class="histcount">${count}</div>
      <div class="scroll" onScroll=${onScroll}>
        ${historyError.value && html`<button class="row" onClick=${() => refreshHistory()}>Couldn’t load results. Tap to retry.</button>`}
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
