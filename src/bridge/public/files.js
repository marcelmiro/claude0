// docs/changed-files.md
import { useEffect, useRef, useState } from "preact/hooks";
import { parseDiffLines, narrowIndent } from "/diff-lines.js";
import { html } from "./markup.js";
import { connected, diffView, filesView, redesign, selectedId, transcript } from "./state.js";
import { slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { boundedSet } from "./data.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").BranchChanges} BranchChanges
 * @typedef {import("../../types").ChangedFile} ChangedFile
 * @typedef {import("../../types").ChangeTier} ChangeTier
 * @typedef {import("../../types").FileDiff} FileDiff
 * @typedef {import("../../types").SessionPr} SessionPr
 * @typedef {import("../../types").SessionPrs} SessionPrs
 * @typedef {{ error: true }} RequestFailed the bridge answered, but not with the body
 * @typedef {{ offline: true }} Unreachable the request never got an answer
 */

/** @type {Map<string, BranchChanges>} */
const changesDataCache = new Map(); // by session id
/** @type {Map<string, SessionPrs>} */
const prDataCache = new Map(); // by session id

// Any other status is muted.
/** @type {Record<string, string>} */
const STATUS_CLASS = { A: "st-a", M: "st-m", D: "st-d", R: "st-r" };

// The list is everything this BRANCH changed, your own edits and other sessions' included. Naming the
// baseline keeps "+248 −301" from reading as "the agent wrote all that".
/** @param {Pick<BranchChanges, "branch" | "base"> | null} d */
const baseline = (d) => (d && d.branch ? `${d.branch}${d.base && d.base !== d.branch ? ` vs ${d.base}` : ""}` : "");
// The namespace (`marcelmiro/`, `feature/`) and "vs main" are the same on nearly every branch, and
// take the width the ticket slug needs.
/** @param {BranchChanges | null} d */
const stripBaseline = (d) =>
  d && d.branch ? baseline({ ...d, branch: d.branch.slice(d.branch.lastIndexOf("/") + 1), base: d.base === "main" ? "" : d.base }) : "";

// Peach means "hasn't left this machine"; the landed tier is muted.
const TIER_META = {
  uncommitted: { label: "Uncommitted", tone: "t-live" },
  unpushed: { label: "Committed, not pushed", tone: "t-live" },
  pushed: { label: "On GitHub", tone: "t-landed" },
};

/** @param {ChangeTier} tier */
function tierHead(tier) {
  const m = TIER_META[tier.key];
  const n = tier.files.length;
  return html`<div class=${"tier-head " + m.tone}>
    <!-- The landed tier keeps the dot's SPACE but not its ink, so all three group labels
         start on the same column — otherwise "ON GITHUB" hangs left of the others. -->
    <span class=${"sync-dot" + (tier.key === "pushed" ? " dot-off" : "")}></span>
    <span class="tier-name">${m.label}</span>
    <span class="tier-n">${n} file${n === 1 ? "" : "s"}</span>
    <span class="tier-loc"><span class="cadd">+${tier.add}</span> <span class="cdel">−${tier.del}</span></span>
  </div>`;
}

// Null when everything is on GitHub.
/** @param {BranchChanges | null} d */
const syncChip = (d) => (!d || !d.tiers ? null : !d.pushed ? "never pushed" : d.unpushedCount ? `${d.unpushedCount} not pushed` : null);

/** @param {ChangedFile} f */
function fileLine(f) {
  const slash = f.path.lastIndexOf("/");
  const dir = slash >= 0 ? f.path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? f.path.slice(slash + 1) : f.path;
  return html`
    <span class=${"fl-badge " + (STATUS_CLASS[f.status] || "st-o")}>${f.status || "M"}</span>
    <span class="fl-path"><span class="fl-dir">${dir}</span><span class="fl-base">${base}</span></span>
    <span class="fl-stat">
      ${f.binary ? html`<span class="cbin">bin</span>` : html`${(f.add > 0 || !redesign.value) && html`<span class="cadd">+${f.add}</span>`} ${(f.del > 0 || !redesign.value) && html`<span class="cdel">−${f.del}</span>`}`}
    </span>`;
}

// Always at least one colored cell for a side that isn't zero.
/** @param {number} add @param {number} del */
function diffBar(add, del) {
  const total = add + del;
  let g = total ? Math.round((add / total) * 5) : 0;
  let r = total ? 5 - g : 0;
  if (add > 0 && g === 0) ((g = 1), (r = 4));
  if (del > 0 && r === 0) ((r = 1), (g = Math.min(g, 4)));
  const cells = [];
  for (let i = 0; i < 5; i++) cells.push(html`<span class=${"db " + (i < g ? "db-a" : i < g + r ? "db-d" : "db-o")}></span>`);
  return html`<span class="diffbar">${cells}</span>`;
}

/** What the open session's branch changes, kept up with the thread. The component using it is keyed by session. */
function useChanges() {
  const sid = selectedId.value;
  const rev = transcript.value && transcript.value.rev;
  const online = connected.value;
  // Detail keys the card by session, so a switch remounts it with the new session's list instead of
  // painting the previous one's for a frame.
  const [data, setData] = useState(() => (sid && changesDataCache.get(sid)) || null);
  const newest = useRef(0);
  useEffect(() => {
    if (!sid) return;
    const asked = Date.now();
    void (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/changes`, { signal: slowTimeout() });
        if (!r.ok) return;
        /** @type {BranchChanges} */
        const d = await bridgeJson(r);
        // One from before the thread's last change is still the best there is, until that one's lands.
        if (asked < newest.current) return;
        newest.current = asked;
        boundedSet(changesDataCache, sid, d);
        if (selectedId.value === sid) setData(d);
      } catch (err) {
        traceCatch(err);
        // Keep the last known list: an empty one HIDES the card, which reads as "the agent changed
        // nothing".
      }
    })();
  }, [sid, rev, online]);
  return data;
}
/**
 * The size of that: undefined until it is known, null when it changes nothing. Nor on the default branch: a checkout several
 * sessions share, whose uncommitted lines may be anyone's.
 */
export function useBranchSize() {
  const data = useChanges();
  if (!data) return undefined;
  if (!data.base || data.base === data.branch) return null;
  const add = data.files.reduce((n, f) => n + (f.add || 0), 0);
  const del = data.files.reduce((n, f) => n + (f.del || 0), 0);
  return add + del > 0 ? { add, del } : null;
}

// Totals only, no file preview: the list is ordered latest-modified, so its first three files are an
// arbitrary sample that reads as a summary. ONE action, opening the list.
export function ChangesCard() {
  const data = useChanges();
  const branchLine = stripBaseline(data);
  // On the default branch untracked files are scratch (throxy main: 7,398 of 7,536 under .plans/), so
  // they are counted apart. On a feature branch they're new work not yet committed (ADR 2).
  const onDefault = !!data && (!data.base || data.base === data.branch);
  const all = (data && data.files) || [];
  const untracked = onDefault ? all.filter((f) => f.untracked).length : 0;
  const files = untracked ? all.filter((f) => !f.untracked) : all;
  const openList = () => (filesView.value = true);
  // The card stays with no changes: it is this screen's only branch label.
  if (files.length === 0)
    return branchLine
      ? html`<div class="changes-card empty" role=${untracked ? "button" : undefined} onClick=${untracked ? openList : undefined}>
          <span class="cc-base">${branchLine}</span><span class="cc-count">${untracked ? `${untracked} untracked` : "No changes"}</span>
        </div>`
      : null;
  const totAdd = files.reduce((s, f) => s + f.add, 0);
  const totDel = files.reduce((s, f) => s + f.del, 0);
  const chip = syncChip(
    untracked && data && data.tiers
      ? {
          ...data,
          unpushedCount: new Set(
            data.tiers
              .filter((t) => t.key !== "pushed")
              .flatMap((t) => t.files)
              .filter((f) => !f.untracked)
              .map((f) => f.path),
          ).size,
        }
      : data,
  );
  // Not a <button>: WebKit (iOS Safari) refuses to render block/flex children inside one, collapsing
  // it to an empty padded box.
  return html`
    <div class="changes-card" role="button" tabindex="0" onClick=${openList}>
      ${branchLine && html`<div class="cc-branch">${branchLine}</div>`}
      <div class="cc-main">
        <span class="cc-count">${files.length} file${files.length === 1 ? "" : "s"}</span>
        <span class="cadd">+${totAdd}</span>
        <span class="cdel">−${totDel}</span>
        ${diffBar(totAdd, totDel)}
        <span class="cc-chev">→</span>
      </div>
      ${
        (chip || untracked > 0) &&
        html`<div class="cc-meta">
        ${chip && html`<span class="sync-chip"><span class="sync-dot"></span>${chip}</span>`}
        ${untracked > 0 && html`<span class="cc-untracked">${untracked} untracked</span>`}
      </div>`
      }
    </div>
  `;
}

const DIFF_COLLAPSE = 380;
// Keeps only git's trailing context, the enclosing function: line numbers are noise on a phone.
const HUNK_RANGE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@ ?/;
// In a wholly new or deleted file the gutter marks, row tints and hunk header only repeat the `A`/`D`
// badge, so it renders as a plain listing.
const isUniform = (/** @type {{ t: string }[]} */ lines) => {
  const kinds = new Set(lines.map((l) => l.t));
  return !kinds.has("ctx") && !(kinds.has("add") && kinds.has("del"));
};
export function DiffView() {
  const v = diffView.value;
  const [data, setData] = useState(/** @type {FileDiff | RequestFailed | Unreachable | null} */ (null));
  const [full, setFull] = useState(false);
  const sid = selectedId.value;
  const path = v ? v.path : null;
  const orig = v ? v.orig : null; // a rename's old path
  // A row opened from a tier carries that tier's range, so the patch is the one its LOC was measured
  // over. Without a range the diff is branch vs base.
  const from = v && v.from ? v.from : null;
  const to = v && v.to ? v.to : "";
  useEffect(() => {
    if (!path || !sid) return;
    setData(null);
    setFull(false);
    let stale = false;
    void (async () => {
      try {
        const range = from ? `&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : "";
        const q = `path=${encodeURIComponent(path)}${orig ? `&orig=${encodeURIComponent(orig)}` : ""}${range}`;
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/diff?${q}`, { signal: slowTimeout() });
        // Kept apart from a git answer, so a failed request never renders as "this file has no
        // changes".
        /** @type {FileDiff | { error: true }} */
        const d = r.ok ? await bridgeJson(r) : { error: true };
        if (!stale) setData(d);
      } catch (err) {
        traceCatch(err);
        if (!stale) setData({ offline: true });
      }
    })();
    return () => (stale = true);
  }, [path, orig, sid, from, to]);
  if (!v) return null;
  const diff = data && !("error" in data) && !("offline" in data) ? data : null;
  const parsed = diff && diff.patch ? narrowIndent(parseDiffLines(diff.patch)) : [];
  // A non-empty patch with no display lines is a metadata-only change (file mode, pure rename).
  const metaOnly = diff && diff.patch && parsed.length === 0;
  const ok = parsed.length > 0;
  const lines = parsed;
  const plain = ok && isUniform(lines);
  const body = plain ? lines.filter((l) => l.t !== "hunk") : lines;
  const shown = full ? body : body.slice(0, DIFF_COLLAPSE);
  // Until it loads, what the row it was opened from says, so nothing in the bar moves when it does.
  const { status, add, del } = { ...v, ...diff };
  // The basename alone is ambiguous (`app/[slug]/page.tsx` vs `app/s/page.tsx`).
  const slash = v.path.lastIndexOf("/");
  const dir = v.path.slice(0, Math.max(0, slash));
  const base = v.path.slice(slash + 1);
  const what = { A: "new", D: "deleted", R: "renamed" }[status ?? ""];
  return html`
    <div class="screen files-view diff-view">
      <div class="subagent-head">
        <button class="iconbtn" onClick=${() => (diffView.value = null)} aria-label="Back to changed files">‹</button>
        <span class="grow"
          ><span class="name">${base}</span
          ><span class="sub">${[dir, what].filter(Boolean).join(" · ")}${add != null && html` <span class="cadd">+${add}</span> <span class="cdel">−${del}</span>`}</span
          >${diff && diff.orig && html`<span class="sub dv-rename">renamed from ${diff.orig}</span>`}</span
        >
      </div>
      <div class="scroll" style="padding:0">
        ${!data && html`<div class="sub waits" style="padding:12px">loading…</div>`}
        ${data && "offline" in data && html`<div class="guard">Couldn't reach the bridge — diff not loaded.</div>`}
        ${data && "error" in data && html`<div class="guard">Couldn't load this file — it may have moved.</div>`}
        ${diff && diff.empty && html`<div class="guard">No changes vs ${diff.base || "the base branch"}.</div>`}
        ${metaOnly && html`<div class="guard">Metadata-only change (file mode or rename) — no content diff.</div>`}
        ${diff && diff.binary && html`<div class="guard">Binary file — not shown.</div>`}
        ${diff && diff.tooLarge && html`<div class="guard">Diff too large to preview.</div>`}
        ${
          ok &&
          html`<div class=${"diffbody" + (plain ? " plain" : "")}>
          ${shown.map((l, i) =>
            plain
              ? html`<div class="dl plain" key=${i}><span class="c">${l.s}</span></div>`
              : l.t === "hunk"
                ? html`<div class="dl hunk" key=${i}><span class="c">${l.s.replace(HUNK_RANGE, "")}</span></div>`
                : html`<div class=${"dl " + l.t} key=${i}>
                    <span class="g">${l.t === "add" ? "+" : l.t === "del" ? "−" : ""}</span>
                    <span class="c">${l.s}</span>
                  </div>`,
          )}
          ${
            !full &&
            body.length > DIFF_COLLAPSE &&
            html`<button class="loadfull" onClick=${() => setFull(true)}>Load full diff (${body.length} lines)</button>`
          }
        </div>`
        }
      </div>
    </div>
  `;
}

/** @param {string | null} sid */
function useSessionPrs(sid) {
  const rev = transcript.value && transcript.value.rev;
  const online = connected.value;
  const [d, setD] = useState(() => (sid && prDataCache.get(sid)) || null);
  useEffect(() => {
    setD((sid && prDataCache.get(sid)) || null);
    if (!sid) return;
    let stale = false;
    void (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/pr`, { signal: slowTimeout() });
        if (!r.ok) return;
        /** @type {SessionPrs} */
        const fresh = await bridgeJson(r);
        boundedSet(prDataCache, sid, fresh);
        if (!stale) setD(fresh);
      } catch (err) {
        traceCatch(err);
      }
    })();
    return () => (stale = true);
  }, [sid, rev, online]);
  return d && Array.isArray(d.prs) ? d : null;
}

/** @param {SessionPr} p */
export const isOpen = (p) => p.state === "open" || p.state === "draft";
// The number's colour is the PR's state. A word shows only when it changes the next step or names a
// state the colour doesn't; checks running and approved both mean "nothing to do yet".
/** @type {Record<SessionPr["state"], string>} */
const NUM_TONE = { open: "prl-open", draft: "prl-dim", merged: "prl-merged", closed: "prl-dim" };
/** @param {SessionPr} p */
const prStatus = (p) =>
  p.state === "merged"
    ? ["merged", "prl-merged"]
    : p.state === "closed"
      ? ["closed", "prl-dim"]
      : p.state === "draft"
        ? ["draft", "prl-dim"]
        : p.changesRequested
          ? ["changes req.", "prl-bad"]
          : null;
// Dims the conventional-commit prefix, so the words that tell PRs apart lead.
/** @param {string} t */
const titleParts = (t) => {
  const m = /^(\w+(?:\([^)]*\))?!?:\s*)(.*)$/.exec(t);
  return m ? html`<span class="prl-cc">${m[1]}</span>${m[2]}` : t;
};
// Every line or none: a line without a repo beside ones that name theirs reads as ambiguous.
/** @param {SessionPr[]} prs @param {string} repo */
const repoShown = (prs, repo) => prs.some((p) => p.repo !== repo);
/** @param {{ p: SessionPr, showRepo: boolean }} props */
function PrLine({ p, showRepo }) {
  const st = prStatus(p);
  return html`<a class="prl" href=${p.url} target="_blank" rel="noreferrer">
    <span class="prl-ref">${showRepo && html`<span class="prl-repo">${p.repo.split("/")[1]} </span>`}<span class=${NUM_TONE[p.state]}>#${p.number}</span></span>
    <span class="prl-title">${titleParts(p.title)}</span>
    ${st && html`<span class=${"prl-st " + st[1]}>${st[0]}</span>`}
  </a>`;
}

// Its own card, so a tap that misses a PR line lands on nothing. Merged PRs show once nothing is open:
// the work has landed.
export function PrCard() {
  const d = useSessionPrs(selectedId.value);
  if (!d || !d.prs.length) return null;
  const open = d.prs.filter(isOpen);
  const merged = d.prs.filter((p) => p.state === "merged");
  // A failed lookup can hide an open PR, so don't show only the merged ones.
  if (!open.length && d.complete === false) return null;
  const shown = open.length ? open : merged.length === 1 ? merged : [];
  if (!shown.length && !merged.length) return null;
  return html`<div class="pr-card" aria-label="Pull requests">
    ${shown.map((p) => html`<${PrLine} p=${p} showRepo=${repoShown(shown, d.repo)} key=${p.url} />`)}
    ${!shown.length && html`<div class="prl prl-inert"><span class="prl-merged">all ${merged.length} PRs merged</span></div>`}
  </div>`;
}

/** @param {{ sid: string | null }} props */
function ListPrs({ sid }) {
  const d = useSessionPrs(sid);
  if (!d) return null;
  const b = d.branch;
  return html`
    ${
      b.state === "local-only" &&
      // Without this row it would read as "no PR exists" when the work has never left the machine.
      html`<div class="pr-row pr-inert">
      <span class="pr-chip pr-closed">local</span>
      <span class="pr-text">${b.branch} isn't pushed yet</span>
    </div>`
    }
    ${
      b.state === "no-pr" &&
      html`<a class="pr-row" href=${b.compareUrl} target="_blank" rel="noreferrer">
      <span class="pr-chip pr-draft">no pr</span>
      <span class="pr-text">Open a pull request for ${b.branch}</span>
      <span class="pr-out">↗</span>
    </a>`
    }
    ${d.prs.length > 0 && html`<div class="pr-list">${d.prs.map((p) => html`<${PrLine} p=${p} showRepo=${repoShown(d.prs, d.repo)} key=${p.url} />`)}</div>`}
  `;
}

/** @param {{ prs?: import("./markup.js").Markup }} props `prs`: the session's pull requests, as the header draws them */
export function FilesView({ prs }) {
  const open = filesView.value;
  const rev = transcript.value && transcript.value.rev;
  const [data, setData] = useState(
    /** @returns {BranchChanges | RequestFailed | Unreachable | null} */ () =>
      (selectedId.value && changesDataCache.get(selectedId.value)) || null,
  );
  const online = connected.value;
  const sid = selectedId.value;
  // Declared before the fetch effect so it runs first when `sid` changes: one session's list must
  // never show in another.
  useEffect(() => setData((sid && changesDataCache.get(sid)) || null), [sid]);
  useEffect(() => {
    if (!open || !sid) return;
    let stale = false;
    void (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/changes`, { signal: slowTimeout() });
        if (!r.ok) {
          if (!stale) setData({ error: true });
          return;
        }
        /** @type {BranchChanges} */
        const d = await bridgeJson(r);
        boundedSet(changesDataCache, sid, d);
        if (!stale) setData(d);
      } catch (err) {
        traceCatch(err);
        if (!stale) setData((prev) => (prev && "files" in prev ? prev : { offline: true }));
      }
    })();
    return () => (stale = true);
  }, [open, sid, rev, online]);
  if (!open) return null;
  const changes = data && !("error" in data) && !("offline" in data) ? data : null;
  const files = (changes && changes.files) || [];
  const tiers = (changes && changes.tiers) || [];
  const grouped = tiers.length > 0;
  const lines = useBranchSize();
  /** @param {ChangedFile} f @param {ChangeTier | null} tier */
  const row = (f, tier) => html`<div
    class="changerow"
    role="button"
    tabindex="0"
    key=${(tier ? tier.key : "") + f.path}
    onClick=${() => (diffView.value = { path: f.path, orig: f.orig, status: f.status, add: f.add, del: f.del, ...(tier ? { from: tier.from, to: tier.to, tier: tier.key } : {}) })}
  >
    ${fileLine(f)}
  </div>`;
  return html`
    <div class="screen files-view">
      <div class="subagent-head">
        <button class="iconbtn" onClick=${() => (filesView.value = false)} aria-label="Back to session">‹</button>
        <!-- Grouped: the baseline alone. Summing the tiers would DOUBLE-COUNT a file that was
             pushed and then edited again — it legitimately appears in two groups — and the
             group headers already carry the honest per-range counts. -->
        <span class="grow"
          ><span class="name">Changed files</span>${
            changes &&
            html`<span class="sub"
            >${prs ? lines && html`<span class="cadd">+${lines.add.toLocaleString("en-US")}</span> <span class="cdel">−${lines.del.toLocaleString("en-US")}</span>` : grouped ? baseline(changes) : `${files.length}${baseline(changes) ? ` · ${baseline(changes)}` : ""}`}</span
          >`
          }</span
        >
      </div>
      <div class="scroll">
        ${prs ?? html`<${ListPrs} sid=${sid} />`}
        ${!data && html`<div class="sub waits" style="padding:8px">loading…</div>`}
        ${data && "offline" in data && html`<div class="guard">Couldn't reach the bridge — list not loaded.</div>`}
        ${data && "error" in data && html`<div class="guard">No live repo for this session.</div>`}
        ${changes && files.length === 0 && !grouped && html`<div class="guard">No file changes yet.</div>`}
        ${
          grouped
            ? tiers.map(
                (t) => html`<div class=${"tier " + TIER_META[t.key].tone} key=${t.key}>
                ${tierHead(t)}
                <div class="tier-body">${t.files.map((f) => row(f, t))}</div>
              </div>`,
              )
            : files.map((f) => row(f, null))
        }
      </div>
    </div>
  `;
}
