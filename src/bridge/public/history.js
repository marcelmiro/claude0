// History: the windowless archive, browsed by day or searched.
import { signal } from "@preact/signals";
import { html } from "./markup.js";
import { historySession, showHistory, tick } from "./state.js";
import { slowTimeout } from "./net.js";
import { formatAge, listTitle, repoRank } from "./session-format.js";
import { open } from "./data.js";
import { useSwipeBack } from "./swipe-back.js";

const history = signal(null); // /history payload {rows, before, repos} | null = loading
const historyQuery = signal(""); // search box text (debounced into refreshHistory)
const historyRepo = signal(""); // active repo chip ("" = all)
const historyMore = signal(false); // a page-append fetch is in flight

// Fetch-on-open by design (no SSE): an archive doesn't change while you look at it,
// and the actions that DO change it (archive/restore) already refetch.
let historySeq = 0; // supersede stale responses while typing
async function refreshHistory(opts = {}) {
  const seq = ++historySeq;
  const params = new URLSearchParams();
  const q = historyQuery.value.trim();
  if (q) params.set("q", q);
  if (historyRepo.value) params.set("repo", historyRepo.value);
  if (opts.before) params.set("before", String(opts.before));
  try {
    const r = await fetch(`/history?${params}`, { signal: slowTimeout() });
    if (!r.ok) return;
    const data = await r.json();
    if (seq !== historySeq) return; // a newer query/page fetch superseded this one
    history.value = opts.before && history.value ? { ...data, rows: [...history.value.rows, ...data.rows] } : data;
  } catch {
    /* keep whatever page we already show; the offline banner covers connectivity */
  }
}

let historyDebounce;
function setHistoryQuery(q) {
  historyQuery.value = q;
  clearTimeout(historyDebounce);
  historyDebounce = setTimeout(() => refreshHistory(), 250);
}

function setHistoryRepo(repo) {
  historyRepo.value = repo;
  refreshHistory();
}

export function openHistory() {
  showHistory.value = true;
  history.value = null;
  historyQuery.value = "";
  historyRepo.value = "";
  refreshHistory();
}

// Tap a History row. Live rows just open their session. Archived rows may be older
// than discovery's 24h sweep and thus absent from sessions.value — stash a
// session-shaped stand-in so Detail can render the header + restore bar; the
// transcript itself is fetched by id and needs no discovery entry.
function openHistoryRow(row) {
  historySession.value = row.isActive
    ? null
    : {
        id: row.id,
        repo: row.repo,
        branch: row.branch,
        name: row.name,
        label: listTitle(row),
        status: "archived",
        restorable: row.restorable,
        summary: row.summary,
        modified: row.modified,
        lastTurn: row.modified,
      };
  open(row.id);
}

// Day bucket label for History browse mode: today / yesterday / "fri 18 jul".
function dayLabel(iso, now) {
  const d = new Date(iso);
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(new Date(now)) - startOf(d)) / 86400000);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).toLowerCase().replace(/,/g, "");
}

// Snippet text with the first query word that appears in it wrapped for highlight —
// the "why did this row match" cue. Built as elements, never raw HTML.
function highlightSnippet(snippet, query) {
  const words = (query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const lower = snippet.toLowerCase();
  for (const w of words) {
    const i = lower.indexOf(w);
    if (i === -1) continue;
    return html`${snippet.slice(0, i)}<span class="hl">${snippet.slice(i, i + w.length)}</span>${snippet.slice(i + w.length)}`;
  }
  return snippet;
}

// History: the windowless archive. Browse = day-grouped by recency with infinite
// scroll; search = one flat relevance-ranked page with match snippets. Repo chips
// narrow either mode. Rows open the (read-only) thread; restore lives in its dock.
export function History() {
  const h = history.value;
  const q = historyQuery.value.trim();
  const { rootRef } = useSwipeBack(() => (showHistory.value = false));
  const rows = h ? h.rows : [];

  // Chips: Recent repos first (the new-session picker's order), then by match count. The
  // server only facets repos under configured repository roots — temp/scratch clones get no chip.
  const chips = h
    ? [...h.repos].sort((a, b) => repoRank(a.repo) - repoRank(b.repo) || b.count - a.count || a.repo.localeCompare(b.repo))
    : [];

  const loadMore = async () => {
    if (!h || !h.before || historyMore.value) return;
    historyMore.value = true;
    await refreshHistory({ before: h.before });
    historyMore.value = false;
  };
  const onScroll = (e) => {
    const el = e.target;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 600) loadMore();
  };

  const renderRow = (row) => {
    const title = listTitle(row);
    // Search shows WHY it matched; browse shows how the session ended (or its summary).
    // Never echo the title as the sub-line.
    const rawSub = q && row.matchSnippet ? row.matchSnippet : row.lastAssistant || row.summary || "";
    const sub = rawSub && rawSub !== title ? rawSub : "";
    return html`
      <button type="button" class="row" key=${row.id} onClick=${() => openHistoryRow(row)}>
        <span
          class="dot"
          style=${`background:${row.isActive ? "var(--mint)" : "transparent"};box-shadow:inset 0 0 0 1.5px ${
            row.isActive ? "var(--mint)" : "rgba(180,180,180,0.55)"
          }`}
        ></span>
        <span class="grow">
          <span class="name">${title}<span class="repotag">${row.repo === "~" ? "home" : row.repo}</span></span>
          ${sub && html`<span class="sub">${q && row.matchSnippet ? highlightSnippet(sub, q) : sub}</span>`}
        </span>
        <span class="age">${formatAge(row.modified)}</span>
      </button>`;
  };

  // Browse mode groups by day (counts are of loaded rows; they fill in as you scroll).
  // Search results stay flat: relevance order isn't chronological.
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
          onInput=${(e) => setHistoryQuery(e.target.value)}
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
        ${h === null && html`<div class="sub" style="padding:8px">loading history…</div>`}
        ${h !== null && rows.length === 0 && html`<div class="sub" style="padding:8px">${q ? "no matches in titles, prompts or transcript ends" : "no sessions"}</div>`}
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
    </div>
  `;
}
