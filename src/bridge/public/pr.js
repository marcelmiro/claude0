// PROTOTYPE (branch prototype/wide-screens): each session's pull requests: the header's links to them, the list of them
// (`prList`) wherever it is drawn, and what opens them (`showPrs`).
import { useEffect, useState } from "preact/hooks";
import { effect, signal } from "@preact/signals";
import { connected, filesView, openMenu, openSession, redesign, selectedId, sessions } from "./state.js";
import { landProps } from "./press.js";
import { openLink } from "./links.js";
import { notify } from "./feedback.js";
import { homeSection } from "./session-format.js";
import { linkDeadSince, slowTimeout } from "./net.js";
import { bridgeJson, saveBody, savedBody } from "./bridge-json.js";
import { isOpen, useBranchSize } from "./files.js";
import { traceCatch } from "./trace.js";
import { CHEVRON, html } from "./markup.js";

/**
 * @typedef {import("../../types").PrRead} PrRead
 * @typedef {import("../../types").SessionPr} SessionPr
 * @typedef {import("../../types").SessionPrs} SessionPrs
 */

const SAVED_KEY = "claude0-prs";
/** The last answers, for the next cold open: a number that came after its row would push what is beside it. @returns {{ sets: Record<string, SessionPrs>, reads: Record<string, PrRead> }} */
const saved = () => {
  try {
    return savedBody(localStorage.getItem(SAVED_KEY)) ?? { sets: {}, reads: {} };
  } catch (err) {
    traceCatch(err); // storage is blocked, or there is none
    return { sets: {}, reads: {} };
  }
};
const last = saved();
const prSets = signal(last.sets);
const prReads = signal(last.reads);

/** @param {{ repo: string, number: number }} p */
const keyOf = (p) => `${p.repo}#${p.number}`;
/** Oldest first: it has waited longest. @param {string | null} sid */
const openPrs = (sid) => {
  const open = (sid && prSets.value[sid]?.prs.filter(isOpen)) || [];
  const at = (/** @type {SessionPr} */ p) => prReads.value[keyOf(p)]?.createdAt;
  const known = open.every(at); // their dates come after them, and the numbers say nearly the same
  return open.sort((x, y) => (known ? `${at(x)}`.localeCompare(`${at(y)}`) : 0) || x.number - y.number);
};
/** The PR a session is named by: its oldest open one, else its checkout's once that has landed. @param {string | null} sid @returns {SessionPr | undefined} */
const prOf = (sid) => {
  const set = sid ? prSets.value[sid] : undefined;
  if (!set) return undefined;
  const { branch, prs } = set;
  return openPrs(sid)[0] ?? prs.find((p) => p.state === "merged" && "number" in branch && p.url === branch.url);
};
/** Every open PR, oldest first, then those that landed, the last first. @param {string} sid */
const listedPrs = (sid) => [...openPrs(sid), ...(prSets.value[sid]?.prs.filter((p) => p.state === "merged") ?? [])];
/**
 * The one the header shows. With only landed ones of other branches it is the last of them, unless its own branch has
 * changes, whose size stands there.
 * @param {string | null} sid @param {{ add: number, del: number } | null | undefined} size undefined until it is known
 */
const headPr = (sid, size) => {
  if (!sid) return undefined;
  const none = size === null || prSets.value[sid]?.branch.state === "none";
  return prOf(sid) ?? (none ? listedPrs(sid)[0] : undefined);
};
/** GitHub answered for this session and it has no open PR: only then may it be called finished. @param {string} sid */
export const noOpenPr = (sid) => !!prSets.value[sid]?.complete && !openPrs(sid).length;
// --- loading ---
/** @template T @param {string} url @returns {Promise<T | null>} */
async function get(url) {
  try {
    const r = await fetch(url, { signal: slowTimeout() });
    return r.ok ? await bridgeJson(r) : null;
  } catch (err) {
    traceCatch(err);
    return null; // the last answer stays
  }
}
/** @type {Map<string, { turn: string, at: number }>} */
const loaded = new Map();
const FRESH_MS = 60_000;
const RETRY_MS = [1000, 3000, 10_000]; // then it waits for its minute
/** @type {Map<string, number>} tries in a row that failed */
const failed = new Map();
/** @param {import("../../types").SessionRow} s */
async function loadPrs(s) {
  const last = loaded.get(s.id);
  if (last && last.turn === s.lastTurn && Date.now() - last.at < FRESH_MS) return;
  loaded.set(s.id, { turn: s.lastTurn, at: Date.now() });
  /** @type {SessionPrs | null} */
  const set = await get(`/sessions/${encodeURIComponent(s.id)}/pr`);
  if (!set || !Array.isArray(set.prs)) return again(s);
  prSets.value = { ...prSets.value, [s.id]: set };
  const reads = await Promise.all(
    set.prs.filter(isOpen).map(async (p) => {
      /** @type {PrRead | null} */
      const r = await get(`/pr-read?repo=${encodeURIComponent(p.repo)}&number=${p.number}`);
      if (r) prReads.value = { ...prReads.value, [keyOf(r)]: r };
      return r;
    }),
  );
  if (reads.includes(null)) again(s);
  else failed.delete(s.id);
}
/** The stream can look open while every request fails. */
const online = () => connected.value && !linkDeadSince.value;
/** @param {import("../../types").SessionRow} s */
function again(s) {
  const wait = RETRY_MS[failed.get(s.id) ?? 0];
  if (!online()) loaded.delete(s.id); // reconnecting asks for it again
  if (!wait || !online()) return void failed.delete(s.id);
  failed.set(s.id, (failed.get(s.id) ?? 0) + 1);
  setTimeout(() => {
    loaded.delete(s.id);
    void loadPrs(sessions.value.find((x) => x.id === s.id) ?? s);
  }, wait);
}
async function load() {
  // The open session always, whatever its section: a parked one's PR must not vanish.
  const rows = sessions.value.filter((s) => s.id === selectedId.value || ["needs-you", "running"].includes(homeSection(s) ?? ""));
  rows.sort((a, b) => Number(b.id === selectedId.value) - Number(a.id === selectedId.value));
  await Promise.all(rows.map(loadPrs));
  const sets = Object.fromEntries(rows.flatMap(({ id }) => (prSets.value[id] ? [[id, prSets.value[id]]] : [])));
  const reads = Object.fromEntries(
    Object.values(sets).flatMap((set) => set.prs.flatMap((p) => (prReads.value[keyOf(p)] ? [[keyOf(p), prReads.value[keyOf(p)]]] : []))),
  );
  try {
    localStorage.setItem(SAVED_KEY, saveBody({ sets, reads }));
  } catch (err) {
    traceCatch(err);
  }
}
if (typeof document !== "undefined") {
  /** @type {number | undefined} */
  let timer;
  let seen = "";
  effect(() => {
    if (!redesign.value) return;
    if (!online()) return void (seen = ""); // what failed meanwhile is asked for again
    const now = `${selectedId.value} ${sessions.value.map((s) => s.id + s.lastTurn + s.status).join()}`;
    if (now === seen) return;
    seen = now;
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 150);
  });
  setInterval(() => redesign.value && !document.hidden && void load(), FRESH_MS);
}

/** The colour is only what it is, open or landed: what stands in its way is said in words (`stateOf`), since red read as closed. @param {SessionPr} p */
const toneOf = (p) => (p.state === "merged" || p.state === "draft" ? p.state : "");
/** @param {SessionPr} p */
const stateOf = (p) => {
  if (p.state === "draft") return "Draft";
  if (p.state === "merged") return "Merged";
  if (p.changesRequested) return "Changes requested";
  return prReads.value[keyOf(p)]?.conflicts ? "Conflicts" : "";
};
const ICON = html`<svg class="pr-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4" cy="3.5" r="1.75" /><circle cx="4" cy="12.5" r="1.75" /><circle cx="12" cy="12.5" r="1.75" /><path d="M4 5.25v5.5M12 10.75V6a2 2 0 0 0-2-2H8M9.5 2 7.5 4l2 2" /></svg>`;
/** What it does, without the commit prefix every title opens with. @param {string} title */
const subject = (title) => {
  const t = title.replace(/^\w+(\([^)]*\))?!?:\s*/, "");
  return t.charAt(0).toUpperCase() + t.slice(1);
};
/** @param {{ p: SessionPr, more: number }} props */
const Mark = ({ p, more }) =>
  html`<span class=${`prn ${toneOf(p)}`}>${ICON}${p.number}</span>${more > 0 && html`<span class="pr-more">+${more}</span>`}`;

/** On a row: the oldest open PR and how many more there are. @param {{ sid: string }} props */
export function PrNumber({ sid }) {
  const p = prOf(sid);
  return p ? html`<span class="fr-pr"><${Mark} p=${p} more=${openPrs(sid).length - 1} /></span>` : null;
}

/** @param {{ add: number, del: number } | undefined} read */
const size = (read) =>
  read &&
  html`<span class="pr-size"><span class="cadd">+${read.add.toLocaleString("en-US")}</span> <span class="cdel">−${read.del.toLocaleString("en-US")}</span></span>`;

const showFiles = () => (filesView.value = true);

const PR_WAIT_MS = 2000; // GitHub can be slow the first time a session is seen
/**
 * The iPhone's: the oldest open PR and how many more are open. One press: the PR, or the list when there are more.
 * @param {{ children: unknown }} props what stands right of it, held until it is known what comes before: that would push it along
 */
export function PrLink({ children }) {
  const sid = selectedId.value;
  const branch = useBranchSize();
  const p = headPr(sid, branch);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setLate(true), PR_WAIT_MS);
    return () => clearTimeout(id);
  }, []);
  const answered = !!sid && !!prSets.value[sid];
  const several = !!sid && listedPrs(sid).length > 1;
  const link = p
    ? html`<button class="navitem pr" aria-haspopup=${several && "menu"} aria-label=${several ? "Pull requests" : "Pull request"} ...${several ? landProps(showPrs) : { onClick: showPrs }}><${Mark} p=${p} more=${openPrs(sid).length - 1} /></button>`
    : answered && branch && html`<button class="navitem pr" aria-label="Changed files" onClick=${showFiles}>${size(branch)}</button>`;
  return html`${link}${(p || late || (answered && branch !== undefined)) && children}`;
}
/** The open session's only pull request, on GitHub, or the list of them. */
export function showPrs() {
  const s = openSession();
  if (!s) return;
  const [first, ...others] = listedPrs(s.id);
  if (!first) notify("No pull request yet");
  else if (others.length) openMenu(s, { page: "prs" });
  else openLink(first.url);
}

/**
 * At the header's right, in two lines: the oldest open PR, and under it its size, what stands in its
 * way and how many more are open or landed. One press for the whole of it: the PR, or the list when there are more.
 * Before there is one, what the branch changes, at the very right.
 */
export function PrBlock() {
  const sid = selectedId.value;
  const branch = useBranchSize();
  const p = headPr(sid, branch);
  if (!sid || !p)
    return sid && branch && prSets.value[sid]
      ? html`<button class="prb alone" onClick=${showFiles}><span class="prb-top">${size(branch)}</span></button>`
      : null;
  const others = listedPrs(sid).filter((x) => x.url !== p.url);
  const landed = isOpen(p) ? others.filter((x) => !isOpen(x)).length : 0;
  const more = [others.length - landed && `${others.length - landed} more`, landed && `${landed} merged`].filter(Boolean);
  const state = stateOf(p);
  const body = html`<span class="prb-top"><${Mark} p=${p} more=${0} /><span class="prb-title">${subject(p.title)}</span></span>
    <span class="prb-sub">${size(prReads.value[keyOf(p)])}${state && html`<span>${state.toLowerCase()}</span>`}${more.map((m, i) => html`<span>${m}${i === more.length - 1 && html` ${CHEVRON}`}</span>`)}</span>`;
  return others.length
    ? html`<button class="prb" aria-haspopup="menu" aria-label=${`${others.length + 1} pull requests`} ...${landProps(showPrs)}>${body}</button>`
    : html`<a class="prb" href=${p.url} target="_blank" rel="noreferrer">${body}</a>`;
}

/** What a list of them says of each, in its order, whoever draws it. @param {string | null} sid */
export function prList(sid) {
  const prs = sid ? listedPrs(sid) : [];
  const several = new Set(prs.map((p) => p.repo)).size > 1; // else the header has already said it
  return prs.map((p) => {
    const read = prReads.value[keyOf(p)];
    return {
      url: p.url,
      title: subject(p.title),
      ref: `${several ? `${p.repo.split("/")[1] ?? p.repo} ` : ""}#${p.number}`,
      ...(read && { size: { add: read.add, del: read.del } }),
      state: stateOf(p).toLowerCase(),
      tone: toneOf(p),
    };
  });
}

/** Over the changed files: the open ones, else the last that landed, each opening on GitHub. More that landed are one line, which opens the list. */
export function PrRows() {
  const all = prList(selectedId.value);
  const open = all.filter((p) => p.tone !== "merged").length;
  const shown = open + 1 >= all.length ? all : all.slice(0, open || 1);
  const rest = all.length - shown.length;
  return html`<div class="prrows">
    ${shown.map(
      (p) =>
        html`<a class=${`prrow ${p.tone}`} href=${p.url} target="_blank" rel="noreferrer" key=${p.url}>${ICON}${
          p.tone === "merged"
            ? html`<span class="pr-line">${p.title}</span><span class="pr-ref">${p.ref}</span>`
            : html`<span><span class="pr-title">${p.title}</span><span class="pr-meta"><span>${p.ref}</span>${size(p.size)}${p.state && html`<span>${p.state}</span>`}</span></span>`
        }</a>`,
    )}
    ${rest > 0 && html`<button class="prrow merged" aria-haspopup="menu" ...${landProps(showPrs)}>${ICON}<span class="pr-line">${rest} ${open ? "" : "more "}merged ${CHEVRON}</span></button>`}
  </div>`;
}
