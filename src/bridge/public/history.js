import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { useFade } from "./pages.js";
import { fmtDay } from "/time-ago.js";
import { CHEVRON, html } from "./markup.js";
import { historySession, redesign, selectedId, sessions, showHistory, tick, wide } from "./state.js";
import { slowTimeout, traceNet } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { archivedSession, formatAge, homeRows, listTitle, plural, repoRank } from "./session-format.js";
import { open } from "./data.js";
import { plainText } from "./exchanges.js";
import { SessionFailures } from "./send-failures.js";
import { traceCatch } from "./trace.js";
import { age, PlainRow, repoLabel, Row } from "./rows.js";
import { enablePush, pushEligible } from "./push.js";

/**
 * @typedef {import("../../types").HistoryPayload} HistoryPayload
 * @typedef {import("../../types").HistoryRow} HistoryRow
 * @typedef {import("../../types").HitSpan} HitSpan
 */

/** @typedef {HistoryPayload & { q: string, repo: string }} Shown */
const history = signal(/** @type {Shown | null} */ (null)); // null = loading. Its q and repo, not the box's, are what its rows answer.
/** The newest answer to an empty search, so search opens with it: the list, and the repos to pick from. @type {Shown | null} */
let everything = null;
const historyQuery = signal("");
const historyRepo = signal(""); // "" = all
const historyMore = signal(false); // fetching the next page
const historySlow = signal(false); // the answer is taking long enough to say so
const historyError = signal(false);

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
    if (!q && !repo && !offset) everything = history.value;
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

/** Before it is asked for: the bridge's first read of every session takes seconds. */
export const preloadHistory = () => void refreshHistory();

export function openHistory() {
  clearTimeout(historyDebounce);
  showHistory.value = true;
  history.value = everything;
  historyQuery.value = "";
  historyRepo.value = "";
  void refreshHistory();
}

/** The cursor left the search: with nothing asked there is nothing to come back to. */
export function leaveSearch() {
  if (!historyQuery.value.trim() && !historyRepo.value) showHistory.value = false;
}

/** @param {HistoryRow} row @param {Shown} list */
function openHistoryRow(row, list) {
  historySession.value = archivedSession(row);
  const { q, repo, total, rows } = list;
  // docs/search.md § What was opened
  if (q)
    traceNet({ kind: "search", surface: "phone", at: new Date().toISOString(), q, repo, rank: rows.indexOf(row) + 1, total, id: row.id });
  open(row.id, { jump: q ? { id: row.id, query: q, passage: row.match?.passage } : null });
}

/** What it was about: how its last reply opens, unless that is data. @param {string | undefined} reply */
const gist = (reply) => (reply && !/^\s*[[{]/.test(reply) ? html`<span class="gist"> · ${reply.replace(/[*`#>]/g, "").trim()}</span>` : "");

/** The list bar's field while it searches. @returns {import("./rows.js").Field} */
export const searchField = () => ({
  key: "search",
  label: "Search sessions",
  placeholder: "Search",
  value: showHistory.value ? historyQuery.value : "",
  set: setHistoryQuery,
});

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

/** Where the search words were, when not in the name. @param {HistoryRow} row */
function found(row) {
  const { branch, passage } = row.match ?? {};
  if (branch) return lit(row.branch, branch);
  return passage && lit(passage.text, passage.hits);
}

/**
 * A search puts the repos it found most in first.
 * @param {HistoryPayload["repos"]} repos @param {string} q
 */
const byUse = (repos, q) =>
  [...repos].sort((a, b) => (q ? 0 : repoRank(a.repo) - repoRank(b.repo)) || b.count - a.count || a.repo.localeCompare(b.repo));

const repoMenu = signal(/** @type {{ top: number, right: number } | null} */ (null)); // where it hangs, while it is open

/** In the search bar: which repo to search. */
export function RepoFilter() {
  const repo = historyRepo.value;
  const button = useRef(/** @type {HTMLButtonElement | null} */ (null));
  useEffect(() => () => void (repoMenu.value = null), []);
  const toggle = () => {
    const r = button.current?.getBoundingClientRect();
    repoMenu.value = repoMenu.value || !r ? null : { top: r.bottom + 2, right: innerWidth - r.right };
  };
  return html`<button
      ref=${button}
      class=${`repofilter${repo ? " on" : ""}`}
      aria-label=${`Repo: ${repo ? repoLabel(repo) : "all"}`}
      aria-haspopup="menu"
      aria-expanded=${!!repoMenu.value}
      onMouseDown=${keepCursor}
      onClick=${toggle}
    ><span>${repo ? repoLabel(repo) : "All repos"}</span>${CHEVRON}</button>
    ${repoMenu.value && html`<div class="smenu-back clear" onClick=${closeRepos}></div><${RepoMenu} at=${repoMenu.value} />`}`;
}
/** The cursor, and with it iOS's keyboard, stays in the search field. @param {Event} e */
const keepCursor = (e) => e.preventDefault();
function closeRepos() {
  repoMenu.value = null;
  const field = document.querySelector(".fsearch input");
  if (document.documentElement.classList.contains("keys") && field instanceof HTMLElement) field.focus();
}

/** @param {{ at: { top: number, right: number } }} props */
function RepoMenu({ at }) {
  const repo = historyRepo.value;
  const counted = byUse((history.value ?? everything)?.repos ?? [], history.value?.q ?? "");
  const missing = repo && !counted.some((r) => r.repo === repo); // nothing in it matches: it must still say so
  const sheet = useFade();
  useEffect(() => {
    if (document.documentElement.classList.contains("keys")) {
      const current = sheet.current?.querySelector(".current");
      if (current instanceof HTMLElement) current.focus();
    }
  }, []);
  /** @param {string} name @param {string} label @param {number} [count] */
  const row = (name, label, count) => html`<button
    role="menuitemradio"
    aria-checked=${repo === name}
    class=${`smenu-row${repo === name ? " current" : ""}`}
    key=${name}
    onMouseDown=${keepCursor}
    onClick=${() => (setHistoryRepo(name), closeRepos())}
  ><span class="smenu-label">${label}</span>${count != null && html`<i>${count}</i>`}</button>`;
  return html`<div class="smenu repos" role="menu" aria-label="Repo" ref=${sheet} style=${`top:${at.top}px;right:${at.right}px;--top:${at.top}px`}>
    ${row("", "All repos")}
    ${missing && row(repo, repoLabel(repo), 0)}
    ${counted.map((r) => row(r.repo, repoLabel(r.repo), r.count))}
  </div>`;
}

/** @param {KeyboardEvent} e @returns {boolean} handled */
export function repoMenuKey(e) {
  if (!repoMenu.value) return false;
  const rows = [...document.querySelectorAll(".smenu.repos .smenu-row")];
  const dir = /^(j|ArrowDown)$/.test(e.key) ? 1 : /^(k|ArrowUp)$/.test(e.key) ? -1 : 0;
  const next = rows[Math.max(0, Math.min(rows.length - 1, rows.findIndex((r) => r === document.activeElement) + dir))];
  if (dir && next instanceof HTMLElement) next.focus();
  else if (e.key === "Escape" || e.key === "h") closeRepos();
  else if (e.key === "Enter" || e.key === " ") return false; // the row's own
  return true;
}

export function History() {
  const h = history.value;
  const scroller = useRef(/** @type {HTMLDivElement | null} */ (null));
  const list = h && `${h.repo} ${h.q}`;
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0; // a new list starts at its top
  }, [list]);
  const q = h?.q ?? "";
  const rows = h?.rows ?? [];
  // Another query's rows stay up until its own arrive, but don't grow.
  const typed = historyQuery.value.trim();
  const stale = h && (q !== typed || h.repo !== historyRepo.value);

  // The server counts only your own repos (`historyPayload`), so temp and scratch clones get no chip.
  const chips = byUse(h?.repos ?? [], q);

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
    const sub = found(row) || (q ? row.branch : plainText(row.lastAssistant || "") || row.branch);
    return html`
      <button type="button" class=${wide.value && selectedId.value === row.id ? "row sel" : "row"} key=${row.id} onClick=${() => h && openHistoryRow(row, h)}>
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

  if (redesign.value) {
    // What the inbox holds answers at once by name; the server then adds every other session that matches.
    const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
    const says = (/** @type {string} */ text) => words.length > 0 && words.every((w) => text.toLowerCase().includes(w));
    const only = historyRepo.value;
    const named = homeRows(sessions.value).filter((s) => (!only || s.repo === only) && says(`${listTitle(s)} ${repoLabel(s.repo)}`));
    const rest = rows.filter((r) => !named.some((s) => s.id === r.id));
    /** @param {HistoryRow} row */
    const line = (row) => {
      const where = found(row);
      return html`<${PlainRow}
        key=${row.id}
        title=${row.name ? lit(listTitle(row), row.match?.name) : listTitle(row)}
        end=${age(row.modified)}
        sel=${selectedId.value === row.id}
        late=${stale}
        sub=${html`${repoLabel(row.repo)}${where ? html` · ${where}` : gist(row.lastAssistant)}`}
        onClick=${() => h && openHistoryRow(row, h)}
      />`;
    };
    const note = historyError.value
      ? ""
      : h === null || historySlow.value
        ? "Searching…"
        : !stale && !rows.length && !named.length
          ? "Nothing found"
          : "";
    return html`<div class="screen listpage">
      <div class="scroll" ref=${scroller} onScroll=${onScroll}>
        ${pushEligible.value && says("turn on notifications") && html`<div class="fgroup"><${PlainRow} title="Turn on notifications" onClick=${() => void enablePush()} /></div>`}
        ${named.length > 0 && html`<div class="fgroup">${named.map((s) => html`<${Row} s=${s} key=${s.id} />`)}</div>`}
        ${
          q
            ? rest.length > 0 &&
              html`<div class="fgroup">${named.length > 0 && html`<div class="fhead">Other sessions</div>`}${rest.map(line)}</div>`
            : groups.map((g) => html`<div class="fgroup" key=${g.label}><div class="fhead">${g.label}</div>${g.rows.map(line)}</div>`)
        }
        ${historyError.value && html`<${PlainRow} title="Couldn’t load results. Try again" onClick=${() => refreshHistory()} />`}
        ${note && html`<div class="fnote">${note}</div>`}
      </div>
      <${SessionFailures} />
    </div>`;
  }

  let count = "";
  if (historySlow.value || (!h && !historyError.value)) count = typed ? "searching…" : "loading history…";
  else if (h && !historyError.value) count = h.total ? plural(h.total, "session") : q ? "no matching sessions" : "no sessions";

  return html`
    <div class="screen">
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
      <div class="histcount">${count}</div>
      <div class="scroll" ref=${scroller} onScroll=${onScroll}>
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
