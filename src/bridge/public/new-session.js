// The new-session picker: pick a repo and launch Claude in a new tmux window.
import { useRef, useEffect, useState } from "preact/hooks";
import { formatTimeAgo } from "/time-ago.js";
import { html } from "./markup.js";
import { error, launchNotice, pickerLaunch, sessions, showNewSession, tick } from "./state.js";
import { refreshRepos, repos } from "./repos.js";
import { NO_RESPONSE, slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { open, refreshSessions } from "./data.js";
import { useSwipeBack } from "./swipe-back.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").ActionReply} ActionReply
 * @typedef {import("../../types").NewSessionRequest} NewSessionRequest
 * @typedef {import("../../types").RepoEntry} RepoEntry
 * @typedef {{ base: RepoEntry, wts: RepoEntry[] }} RepoGroup a base checkout and its worktrees
 */

export function openNewSession() {
  if (pickerLaunch.value?.error) pickerLaunch.value = null; // a pending launch survives a reopen
  showNewSession.value = true;
  void refreshRepos();
}

/** @param {RepoEntry} repo */
export async function launchSession(repo) {
  // The /sessions/new request blocks until claude boots and its SessionStart hook
  // registers the new session id (~1-4s). The picker stays up meanwhile with the tapped
  // row pending (and every row locked, so a second tap can't launch twice), then opens
  // exactly that session — the id is minted here, so even a launch whose response was
  // lost to the network is found in the list by id. A failure stays on the row, where a
  // second tap retries.
  if (pickerLaunch.value && !pickerLaunch.value.error) return;
  error.value = "";
  launchNotice.value = null;
  pickerLaunch.value = { path: repo.path, label: launchLabel(repo) };
  const sessionId = crypto.randomUUID();
  try {
    const r = await fetch("/sessions/new", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(/** @satisfies {NewSessionRequest} */ ({ path: repo.path, name: repo.name, sessionId })),
      signal: slowTimeout(), // blocks until the new pane's prompt is live
    });
    /** @type {Partial<ActionReply>} */
    let data;
    try {
      data = await bridgeJson(r);
    } catch (err) {
      traceCatch(err);
      data = {};
    }
    if (!r.ok || data.ok === false) return launchFailed(repo, `launch failed: ${data.reason || r.status}`);
    await refreshSessions();
  } catch (err) {
    traceCatch(err);
    // The response was lost, not necessarily the launch: the bridge may have opened the
    // pane before the network dropped.
    await refreshSessions();
    if (!sessions.value.some((s) => s.id === sessionId)) {
      return launchFailed(repo, `${NO_RESPONSE} — it may still have launched; check Home before retrying`);
    }
  }
  pickerLaunch.value = null;
  if (showNewSession.value) {
    showNewSession.value = false;
    open(sessionId, { blank: true });
  } else {
    launchNotice.value = { label: launchLabel(repo), repo, sessionId };
  }
}
// The picker shows a failure on its row; if the picker was left meanwhile, Home shows it.
/** @param {RepoEntry} repo @param {string} reason */
function launchFailed(repo, reason) {
  pickerLaunch.value = { path: repo.path, label: launchLabel(repo), error: reason };
  if (!showNewSession.value) launchNotice.value = { label: launchLabel(repo), repo, error: reason };
}
/** @param {RepoEntry} repo */
function launchLabel(repo) {
  return repo.isWorktree ? `${repo.name} ${repo.branch === "detached" ? repo.path.split("/").pop() : repo.branch}` : repo.name;
}

// New-session picker: Recent first (the thumb is already at the top after +), then every
// repo A–Z, names only. A repo's name launches its base checkout in one tap; its trailing
// count opens the worktrees (newest commit first), each launchable. The one warning is a
// base checkout off main/master — a session started there lands on someone's branch.
// Search: every word must match; a query the repo name answers alone keeps worktrees
// folded ("pulse"), otherwise worktrees match on repo + branch + folder + short sha ("pulse
// wh", "second-ask") under their repo. Results rank name-prefix, then Recent, then A–Z;
// Return launches a lone target, or the top repo when its name starts a one-word query.
export function NewSession() {
  const list = repos.value;
  const close = () => (showNewSession.value = false);
  const { rootRef } = useSwipeBack(close);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(/** @returns {Set<string>} */ () => new Set());
  const [announce, setAnnounce] = useState("");
  const headRef = useRef(/** @type {HTMLHeadingElement | null} */ (null));
  const launch = pickerLaunch.value;
  const busy = !!launch && !launch.error;

  // Screen readers land on the heading; leaving returns focus to Home's + button.
  useEffect(() => {
    headRef.current?.focus({ preventScroll: true });
    return () =>
      setTimeout(() => {
        const button = document.querySelector('[aria-label="New session"]');
        if (button instanceof HTMLElement) button.focus({ preventScroll: true });
      }, 0);
  }, []);

  /** @type {RepoGroup[]} */
  const groups = [];
  for (const r of list || []) {
    if (!r.isWorktree) groups.push({ base: r, wts: [] });
    else groups.at(-1)?.wts.push(r);
  }
  for (const g of groups) g.wts.sort((a, b) => (b.committedAt || 0) - (a.committedAt || 0));
  const sortKey = (/** @type {string} */ n) => n.replace(/^[^a-z0-9]+/i, ""); // ".dotfiles" sorts under d
  const all = [...groups].sort((a, b) => sortKey(a.base.name).localeCompare(sortKey(b.base.name)));
  const recent = groups.filter((g) => g.base.recent != null).sort((a, b) => (a.base.recent ?? 0) - (b.base.recent ?? 0));

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (/** @type {string} */ text) => words.every((w) => text.toLowerCase().includes(w));
  /** @type {(RepoGroup & { hits: RepoEntry[], baseHit: boolean })[]} */
  const results = [];
  /** @type {RepoEntry[]} */
  const targets = [];
  if (words.length) {
    for (const g of groups) {
      const baseHit = hit(g.base.name);
      const wtHits = baseHit ? [] : g.wts.filter((w) => hit(`${g.base.name} ${w.branch} ${dirName(w.path)} ${shortSha(w)}`));
      if (!baseHit && !wtHits.length) continue;
      results.push({ ...g, hits: wtHits, baseHit });
    }
    const q0 = words[0] ?? "";
    /** @param {RepoGroup} g */
    const tier = (g) => (g.base.name.toLowerCase().startsWith(q0) ? 0 : g.base.recent != null ? 1 : 2);
    /** @param {RepoGroup} g */
    const rec = (g) => (g.base.recent != null ? g.base.recent : Infinity);
    results.sort((a, b) => tier(a) - tier(b) || rec(a) - rec(b) || a.base.name.localeCompare(b.base.name));
    for (const g of results) targets.push(...(g.baseHit ? [g.base] : g.hits));
  }
  const enterTarget =
    targets.length === 1 ||
    (targets[0] && !targets[0].isWorktree && words.length === 1 && targets[0].name.toLowerCase().startsWith(words[0] ?? ""))
      ? targets[0]
      : null;

  const summary = !words.length
    ? ""
    : targets.length
      ? `${targets.length} match${targets.length === 1 ? "" : "es"}${enterTarget ? `, return opens ${launchLabel(enterTarget)}` : ""}`
      : `no repo or branch matches ${query.trim()}`;
  useEffect(() => {
    const t = setTimeout(() => setAnnounce(summary), 400); // one announcement per typing pause
    return () => clearTimeout(t);
  }, [summary]);

  /** @param {RepoGroup} g */
  const toggle = (g) => {
    const opening = !open.has(g.base.path);
    setOpen((prev) => {
      const next = new Set(prev);
      opening ? next.add(g.base.path) : next.delete(g.base.path);
      return next;
    });
    // Bring the opened worktrees into view, but never scroll their repo row off the top.
    if (opening) {
      setTimeout(() => {
        const wl = document.getElementById(wtListId(g.base));
        const sc = wl?.closest(".scroll");
        if (!wl || !sc || !wl.previousElementSibling || !wl.lastElementChild) return;
        const view = sc.getBoundingClientRect();
        const below = wl.lastElementChild.getBoundingClientRect().bottom - view.bottom;
        const headroom = wl.previousElementSibling.getBoundingClientRect().top - view.top;
        if (below > 0) sc.scrollBy({ top: Math.min(below + 8, headroom) });
      }, 60);
    }
  };

  // The first match of each query word in bold.
  const hl = (/** @type {string} */ text) => {
    if (!words.length) return text;
    const on = new Array(text.length).fill(false);
    const lower = text.toLowerCase();
    for (const w of words) {
      const i = lower.indexOf(w);
      if (i !== -1) on.fill(true, i, i + w.length);
    }
    const parts = [];
    for (let i = 0; i < text.length;) {
      let j = i;
      while (j < text.length && on[j] === on[i]) j++;
      parts.push(on[i] ? html`<b>${text.slice(i, j)}</b>` : text.slice(i, j));
      i = j;
    }
    return parts;
  };
  /** @param {RepoEntry} r */
  const rowState = (r) => (launch && launch.path === r.path ? launch : null);
  const errLine = (/** @type {{ error?: string }} */ st) =>
    html`<span class="nssub nserr"><span class="vh">, </span>${st.error} — tap to retry</span>`;
  const spinner = html`<span class="nsspin" role="img" aria-label="launching"></span>`;

  /** @param {RepoEntry} w @param {string} pre */
  const wtRow = (w, pre) => {
    const st = rowState(w);
    const label =
      w.branch === "detached"
        ? html`${hl(dirName(w.path))}<span class="nsdim"> detached</span>`
        : html`${pre && html`<span class="vh">${pre}</span>`}${hl(w.branch.slice(pre.length))}`;
    return html`
      <button type="button" class="nswt" key=${w.path} disabled=${busy && !st} onClick=${() => launchSession(w)}>
        <span class="nstext"><span class="nsname">${label}</span>${st?.error && errLine(st)}</span>
        ${
          st && !st.error
            ? spinner
            : w.committedAt &&
              html`<span class="nsage"><span class="vh">, committed </span>${formatTimeAgo(w.committedAt, { now: tick.value })}<span class="vh"> ago</span></span>`
        }
      </button>
    `;
  };
  /** @param {RepoEntry} b @param {RepoEntry[]} wts */
  const wtList = (b, wts) => {
    const pre = sharedPrefix(wts);
    return html`<div class="nswts" role="group" id=${wtListId(b)} aria-label=${`${b.name} worktrees`}>
      ${pre && html`<div class="nswtpre" aria-hidden="true">${pre}</div>`}${wts.map((w) => wtRow(w, pre))}
    </div>`;
  };
  // `disclose`: the All list's rows carry the worktree count; Recent and results don't.
  /** @param {RepoGroup} g @param {boolean} disclose */
  const baseRow = (g, disclose) => {
    const b = g.base;
    const st = rowState(b);
    const opened = disclose && open.has(b.path);
    const total = g.wts.length;
    return html`
      <div class=${"nsrow" + (opened ? " open" : "")} key=${b.path}>
        <button type="button" class="nsmain" disabled=${busy && !st} onClick=${() => launchSession(b)}>
          <span class="nsname">${hl(b.name)}</span>
          ${
            st?.error
              ? errLine(st)
              : b.branch &&
                b.branch !== "main" &&
                b.branch !== "master" &&
                html`<span class="nssub nswarn"><span class="vh">, </span>on ${b.branch}</span>`
          }
        </button>
        ${
          st && !st.error
            ? spinner
            : disclose &&
              total > 0 &&
              html`<button
              type="button"
              class="nsdisc"
              aria-expanded=${opened}
              aria-controls=${wtListId(b)}
              aria-label=${`${total} worktree${total === 1 ? "" : "s"} in ${b.name}`}
              onClick=${() => toggle(g)}
            >
              ${total}<svg width="8" height="13" viewBox="0 0 8 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 1.5l5 5-5 5" /></svg>
            </button>`
        }
      </div>
      ${opened && wtList(b, g.wts)}
    `;
  };

  return html`
    <div class="screen newsession" ref=${rootRef}>
      <div class="listhead">
        <button class="iconbtn" onClick=${close} aria-label="Back">‹</button>
        <h1 tabindex="-1" ref=${headRef}>new session</h1>
      </div>
      <div class="histsearch">
        <input
          type="search"
          enterkeyhint="go"
          aria-label="Search repos and branches"
          placeholder="search repos and branches…"
          autocapitalize="none"
          autocorrect="off"
          spellcheck=${false}
          value=${query}
          onInput=${(/** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e) => setQuery(e.currentTarget.value)}
          onKeyDown=${(/** @type {KeyboardEvent} */ e) => {
            if (e.key === "Enter" && enterTarget) {
              e.preventDefault();
              void launchSession(enterTarget);
            }
          }}
        />
      </div>
      <main class="scroll nsscroll">
        <div class="vh" role="status" aria-live="polite">${busy ? `launching ${launch.label}…` : announce}</div>
        <div class="vh" role="alert">${launch?.error ? `${launch.error}, ${launch.label}. Tap it again to retry.` : ""}</div>
        ${error.value && error.value !== NO_RESPONSE && html`<div class="err">${error.value}</div>`}
        ${list === null && html`<div class="nsload" role="img" aria-label="loading repos"></div>`}
        ${list && list.length === 0 && html`<div class="nsempty">No repos found</div>`}
        ${
          words.length > 0 &&
          list &&
          (results.length
            ? html`<h2 class="repo">results</h2>
              <div class="nsgroup">${results.map((g) => html`${baseRow(g, false)}${g.hits.length > 0 && wtList(g.base, g.hits)}`)}</div>`
            : html`<div class="nsempty">No repo or branch matches<br /><b>“${query.trim()}”</b></div>`)
        }
        ${
          !words.length &&
          list &&
          list.length > 0 &&
          html`${
            recent.length > 0 &&
            html`<h2 class="repo">recent</h2>
            <div class="nsgroup">${recent.map((g) => baseRow(g, false))}</div>`
          }
          <h2 class="repo nsallcap">all</h2>
          <div class="nsgroup">${all.map((g) => baseRow(g, true))}</div>`
        }
      </main>
    </div>
  `;
}
// The leading path segment ("marcelmiro/") every named branch in a group shares, shown once
// above the group instead of on each row; "" when fewer than two rows share one.
/** @param {RepoEntry[]} wts */
function sharedPrefix(wts) {
  const named = wts.filter((w) => w.branch !== "detached");
  const first = named[0]?.branch.match(/^[^/]+\//)?.[0];
  return named.length > 1 && first && named.every((w) => w.branch.startsWith(first)) ? first : "";
}
const dirName = (/** @type {string} */ p) => p.split("/").filter(Boolean).pop() || p;
/** @param {RepoEntry} r */
const shortSha = (r) => (r.head || "").slice(0, 7);
/** @param {RepoEntry} base */
const wtListId = (base) => `wts-${base.path.replace(/[^a-zA-Z0-9]/g, "-")}`;
