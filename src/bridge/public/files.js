// Changed files (docs/changed-files.md): the detail's changes card, the files list, one
// file's diff, and the session's pull requests (the PR card and the list's PR lines).
import { useEffect, useState } from "preact/hooks";
import { parseDiffLines, narrowIndent } from "/diff-lines.js";
import { html } from "./markup.js";
import { connected, diffView, filesView, selectedId, transcript } from "./state.js";
import { slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { boundedSet } from "./data.js";
import { useSwipeBack } from "./swipe-back.js";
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
const changesDataCache = new Map(); // sessionId → last /changes payload (ChangesCard/FilesView)
/** @type {Map<string, SessionPrs>} */
const prDataCache = new Map(); // sessionId → last /pr payload (useSessionPrs)

// Git status letter → color class (A added, M modified, D deleted; else muted).
/** @type {Record<string, string>} */
const STATUS_CLASS = { A: "st-a", M: "st-m", D: "st-d", R: "st-r" };

// "branch vs base" — the baseline every changed-files surface is measured against. The list
// is everything this BRANCH changed vs its base (committed and uncommitted, your own earlier
// edits and any parallel session's included), not an attribution of what this session did.
// Saying so is what stops "+248 −301" reading as "the agent wrote all that".
/** @param {Pick<BranchChanges, "branch" | "base"> | null} d */
const baseline = (d) => (d && d.branch ? `${d.branch}${d.base && d.base !== d.branch ? ` vs ${d.base}` : ""}` : "");
// The thread strip's branch line: the leaf only, and the base only when it isn't main. The
// namespace (`marcelmiro/`, `feature/`) and "vs main" are the same on nearly every branch, so
// they distinguish nothing while eating the width the ticket slug needs (the file list's
// header keeps the full baseline); past that, CSS ellipsis.
/** @param {BranchChanges | null} d */
const stripBaseline = (d) =>
  d && d.branch ? baseline({ ...d, branch: d.branch.slice(d.branch.lastIndexOf("/") + 1), base: d.base === "main" ? "" : d.base }) : "";

// Group chrome for the sync chain (see syncTiers). The un-landed tiers are peach — peach means
// one thing here, "hasn't left this Mac" — and the landed one is muted: it's context, not news.
const TIER_META = {
  uncommitted: { label: "Uncommitted", tone: "t-live" },
  unpushed: { label: "Committed, not pushed", tone: "t-live" },
  pushed: { label: "On GitHub", tone: "t-landed" },
};

// A tier's header: what the group is, how many files, and how much code moved in THAT range —
// the "how much has changed but isn't pushed" number, per group rather than one branch total.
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

// The card's one-line answer to "has any of this left the Mac?", from the same /changes
// payload the totals come from. Null when everything is on GitHub — then the PR's own LOC
// keeps the slot, as it always has.
/** @param {BranchChanges | null} d */
const syncChip = (d) => (!d || !d.tiers ? null : !d.pushed ? "never pushed" : d.unpushedCount ? `${d.unpushedCount} not pushed` : null);

// One file's status badge + path (dir dimmed, filename bright) + LOC delta — shared by the
// changed-files card preview and the full list so both read identically.
/** @param {ChangedFile} f */
function fileLine(f) {
  const slash = f.path.lastIndexOf("/");
  const dir = slash >= 0 ? f.path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? f.path.slice(slash + 1) : f.path;
  return html`
    <span class=${"fl-badge " + (STATUS_CLASS[f.status] || "st-o")}>${f.status || "M"}</span>
    <span class="fl-path"><span class="fl-dir">${dir}</span><span class="fl-base">${base}</span></span>
    <span class="fl-stat">
      ${f.binary ? html`<span class="cbin">bin</span>` : html`<span class="cadd">+${f.add}</span> <span class="cdel">−${f.del}</span>`}
    </span>`;
}

// A 5-cell diffstat bar (GitHub-style): cells filled green for the additions proportion, red
// for deletions, dim for the remainder. Guarantees ≥1 colored cell when a side is non-zero.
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

// The changed-files strip at the END of the scrollable thread (not the fixed dock, so it costs
// no composer viewport). Totals only — no file preview: the list is ordered
// latest-modified, so the first three of a 144-file branch are an arbitrary sample that reads
// as a summary (three test files imply "tests only"). Tapping ANYWHERE opens the full list.
// Hidden entirely when the session changed nothing. Refetches on each new transcript revision,
// and again whenever the bridge comes back after a drop.
export function ChangesCard() {
  const sid = selectedId.value;
  const rev = transcript.value && transcript.value.rev;
  const online = connected.value;
  // Paint the last-known list for this session immediately (stale-while-revalidate);
  // the fetch below replaces it. Detail keys the card by session, so a switch remounts it
  // with the new session's list instead of painting the previous one's for a frame.
  const [data, setData] = useState(() => (sid && changesDataCache.get(sid)) || null);
  useEffect(() => {
    if (!sid) return;
    let stale = false;
    void (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/changes`, { signal: slowTimeout() });
        if (!r.ok) return;
        /** @type {BranchChanges} */
        const d = await bridgeJson(r);
        boundedSet(changesDataCache, sid, d);
        if (!stale) setData(d);
      } catch (err) {
        traceCatch(err);
        // Unreachable bridge (the normal state on a train). Keep the last known list rather
        // than replacing it with an empty one — an empty list HIDES the card, which reads as
        // "the agent changed nothing". The title row's connection pill already says why it's stale.
      }
    })();
    return () => (stale = true);
  }, [sid, rev, online]);
  const branchLine = stripBaseline(data);
  // On the default branch there's no branch work to measure, and a shared base checkout's
  // untracked files are scratch (throxy main: 7,398 of 7,536 under .plans/), so the card counts
  // them apart. A feature branch keeps them: there they're new work not yet committed (ADR 2).
  const onDefault = !!data && (!data.base || data.base === data.branch);
  const all = (data && data.files) || [];
  const untracked = onDefault ? all.filter((f) => f.untracked).length : 0;
  const files = untracked ? all.filter((f) => !f.untracked) : all;
  const openList = () => (filesView.value = true);
  // No changes: the card stays as the branch's home (the dock shows no branch).
  if (files.length === 0)
    return branchLine
      ? html`<div class="changes-card empty" role=${untracked ? "button" : undefined} onClick=${untracked ? openList : undefined}>
          <span class="cc-base">${branchLine}</span><span class="cc-count">${untracked ? `${untracked} untracked` : "No changes"}</span>
        </div>`
      : null;
  const totAdd = files.reduce((s, f) => s + f.add, 0);
  const totDel = files.reduce((s, f) => s + f.del, 0);
  // The strip has ONE action (open the list); the session's PRs are their own card under it
  // (PrCard), so a near-miss on a PR line never lands here.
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
  // A <div role=button>, NOT a <button>: WebKit (iOS Safari) refuses to render block/flex
  // children inside a <button>, collapsing it to an empty padded box. A div renders its block
  // children everywhere and still takes the click.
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

// Full-screen diff for one file — the branch-vs-base patch (committed + uncommitted), parsed
// by the shared /diff-lines.js and colored here. The header states the baseline it was
// measured against. A big diff collapses to the first 380 lines behind a "Load full diff" tap.
const DIFF_COLLAPSE = 380;
// Strips `@@ -1,4 +1,6 @@` off a hunk header, keeping only git's trailing context (the
// enclosing function). Line numbers are noise on a phone; the function name is the one bit of
// "where am I" worth the row.
const HUNK_RANGE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@ ?/;
// A wholly-new or wholly-deleted file has no context lines and only one kind of change, so the
// gutter marks, row tints and hunk header are constants — three channels spent restating the
// `A`/`D` badge already in the header, at the cost of contrast and 14px of width. Such a file
// renders as a plain listing instead.
const isUniform = (/** @type {{ t: string }[]} */ lines) => {
  const kinds = new Set(lines.map((l) => l.t));
  return !kinds.has("ctx") && !(kinds.has("add") && kinds.has("del"));
};
export function DiffView() {
  const v = diffView.value;
  const [data, setData] = useState(/** @type {FileDiff | RequestFailed | Unreachable | null} */ (null));
  const [wrap, setWrap] = useState(false);
  const [full, setFull] = useState(false);
  const { rootRef } = useSwipeBack(() => (diffView.value = null), [v ? v.path : null]);
  const sid = selectedId.value;
  const path = v ? v.path : null;
  const orig = v ? v.orig : null; // old path of a rename → the route diffs both endpoints
  // A row opened from a tier carries that tier's range, so the patch shown is the one its LOC
  // was measured over. A row without a range gets the branch-vs-base diff.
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
        // A failed REQUEST is not a git answer: keep the two apart so an unreachable bridge
        // never renders as "this file has no changes".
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
  // Re-indent to 2 spaces per level: a 4-space file at depth 5 spends 20 of ~45 phone columns
  // before the first character. Leading whitespace only, levels preserved — see narrowIndent.
  const parsed = diff && diff.patch ? narrowIndent(parseDiffLines(diff.patch)) : [];
  // A non-empty patch that strips to zero display lines is a metadata-only change (file
  // mode, pure rename) — render a notice, not a blank body.
  const metaOnly = diff && diff.patch && parsed.length === 0;
  const ok = parsed.length > 0;
  const lines = parsed;
  const plain = ok && isUniform(lines);
  // A plain listing has no hunk headers to show — a new file's single `@@` row would be a
  // lone piece of diff chrome above otherwise ordinary code.
  const body = plain ? lines.filter((l) => l.t !== "hunk") : lines;
  const shown = full ? body : body.slice(0, DIFF_COLLAPSE);
  // For a tier diff the ref pair ("origin/feat…HEAD") is noise — the group's own name is what
  // says the patch is scoped, and it's the name the reader just tapped under.
  const scope = v.tier ? TIER_META[v.tier].label : baseline(diff) || "—";
  const sub = diff ? `${scope} · +${diff.add} −${diff.del}` : path;
  // The basename alone is ambiguous in any repo with repeated leaf names (`app/[slug]/page.tsx`
  // vs `app/s/page.tsx`), so the header carries the directory too — dimmed and truncating, the
  // same treatment the file list uses.
  const slash = v.path.lastIndexOf("/");
  const dir = slash >= 0 ? v.path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? v.path.slice(slash + 1) : v.path;
  return html`
    <div class="screen files-view diff-view" ref=${rootRef}>
      <div class="subagent-head">
        <button class="iconbtn" onClick=${() => (diffView.value = null)} aria-label="Back to session">‹</button>
        <span class="grow"
          ><span class="fl-path dv-name"
            >${
              diff && diff.status ? html`<span class=${"fl-badge " + (STATUS_CLASS[diff.status] || "st-o")}>${diff.status}</span>` : ""
            }<span class="fl-dir">${dir}</span><span class="fl-base">${base}</span></span
          ><span class="sub">${sub}</span
          >${diff && diff.orig && html`<span class="sub dv-rename">renamed from ${diff.orig}</span>`}</span
        >
        ${
          ok &&
          html`<button
          class=${"hdrtoggle" + (wrap ? " on" : "")}
          aria-pressed=${wrap ? "true" : "false"}
          onClick=${() => setWrap(!wrap)}
        >
          wrap
        </button>`
        }
      </div>
      <div class="scroll" style="padding:0">
        ${!data && html`<div class="sub" style="padding:12px">loading…</div>`}
        ${data && "offline" in data && html`<div class="guard">Couldn't reach the bridge — diff not loaded.</div>`}
        ${data && "error" in data && html`<div class="guard">Couldn't load this file — it may have moved.</div>`}
        ${diff && diff.empty && html`<div class="guard">No changes vs ${diff.base || "the base branch"}.</div>`}
        ${metaOnly && html`<div class="guard">Metadata-only change (file mode or rename) — no content diff.</div>`}
        ${diff && diff.binary && html`<div class="guard">Binary file — not shown.</div>`}
        ${diff && diff.tooLarge && html`<div class="guard">Diff too large to preview.</div>`}
        ${
          ok &&
          html`<div class=${"diffbody" + (wrap ? " wrap" : "") + (plain ? " plain" : "")}>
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

// The session's PRs, across repos (core/session-prs.ts, docs/changed-files.md) — the
// exits from this glance surface to the real review surface (docs/adr/0001, 0005).
/** @param {string | null} sid */
function useSessionPrs(sid) {
  // Same stale-while-revalidate and refetch triggers as ChangesCard: the last-known set paints
  // instantly, the fetch replaces it (the /pr route rebuilds the set from the transcript each
  // time; only GitHub state is up to a minute old).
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
        // Unreachable bridge — the surrounding surfaces already report it; stay silent here.
      }
    })();
    return () => (stale = true);
  }, [sid, rev, online]);
  return d && Array.isArray(d.prs) ? d : null;
}

/** @param {SessionPr} p */
const isOpen = (p) => p.state === "open" || p.state === "draft";
// The number's colour is the PR's state, so a plain open PR needs no word. A word shows only
// when it changes the next step (failing checks, changes requested) or names a state the
// colour alone doesn't (draft, closed, merged). Checks running and approved are left out:
// both mean "nothing to do yet".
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
        : p.failing
          ? ["failing", "prl-bad"]
          : p.changesRequested
            ? ["changes req.", "prl-bad"]
            : null;
// Every title opens with its conventional-commit prefix (`feat(scope): `): kept, but dimmed,
// so the words that tell PRs apart lead.
/** @param {string} t */
const titleParts = (t) => {
  const m = /^(\w+(?:\([^)]*\))?!?:\s*)(.*)$/.exec(t);
  return m ? html`<span class="prl-cc">${m[1]}</span>${m[2]}` : t;
};
// One line per PR: [repo] #N, the title's start, the status word. Repos name every line once
// any line is in another repo than the session's — named on some lines only, the bare ones
// read as ambiguous.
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

// The thread's PR card, right under the changes card. Its own card, not lines inside the
// strip: the strip keeps its one action, and a tap between PR lines lands on nothing. Open PRs
// only (the measured branch's first); merged ones show once nothing is open — then they're the
// news (landed: close the session), on the same card so nothing jumps when the last one merges.
export function PrCard() {
  const d = useSessionPrs(selectedId.value);
  if (!d || !d.prs.length) return null;
  const open = d.prs.filter(isOpen);
  const merged = d.prs.filter((p) => p.state === "merged");
  // A failed lookup can hide an open PR: then the merged ones aren't the whole story.
  if (!open.length && d.complete === false) return null;
  const shown = open.length ? open : merged.length === 1 ? merged : [];
  if (!shown.length && !merged.length) return null;
  return html`<div class="pr-card" aria-label="Pull requests">
    ${shown.map((p) => html`<${PrLine} p=${p} showRepo=${repoShown(shown, d.repo)} key=${p.url} />`)}
    ${!shown.length && html`<div class="prl prl-inert"><span class="prl-merged">all ${merged.length} PRs merged</span></div>`}
  </div>`;
}

// Top of the changed-files list: the measured branch's state when it has no PR — not pushed,
// or pushed without one (a link to GitHub's form) — then every PR, open before landed.
/** @param {{ sid: string | null }} props */
function ListPrs({ sid }) {
  const d = useSessionPrs(sid);
  if (!d) return null;
  const b = d.branch;
  return html`
    ${
      b.state === "local-only" &&
      // Absence would read as "no PR exists" when the truth is "this work has never left your Mac".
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

// Full changed-files list pushed over the detail (the card's "view all" target). Same
// session-scoped /changes source, latest-modified first; tapping a row opens that file's diff.
export function FilesView() {
  const open = filesView.value;
  const rev = transcript.value && transcript.value.rev;
  const [data, setData] = useState(/** @type {BranchChanges | RequestFailed | Unreachable | null} */ (null));
  const online = connected.value;
  const { rootRef } = useSwipeBack(() => (filesView.value = false), [open]);
  const sid = selectedId.value;
  // Never carry one session's file list into another — reset to the new session's
  // cached list (shared with ChangesCard). Declared before the fetch effect so it
  // runs first when `sid` changes.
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
        // Unreachable bridge: hold the last known list (see ChangesCard) and say so only
        // when there's nothing to hold.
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
  /** @param {ChangedFile} f @param {ChangeTier | null} tier */
  const row = (f, tier) => html`<div
    class="changerow"
    role="button"
    tabindex="0"
    key=${(tier ? tier.key : "") + f.path}
    onClick=${() => (diffView.value = { path: f.path, orig: f.orig, ...(tier ? { from: tier.from, to: tier.to, tier: tier.key } : {}) })}
  >
    ${fileLine(f)}
  </div>`;
  return html`
    <div class="screen files-view" ref=${rootRef}>
      <div class="subagent-head">
        <button class="iconbtn" onClick=${() => (filesView.value = false)} aria-label="Back to session">‹</button>
        <!-- Grouped: the baseline alone. Summing the tiers would DOUBLE-COUNT a file that was
             pushed and then edited again — it legitimately appears in two groups — and the
             group headers already carry the honest per-range counts. -->
        <span class="grow"
          ><span class="name">Changed files</span>${
            changes &&
            html`<span class="sub"
            >${grouped ? baseline(changes) : `${files.length}${baseline(changes) ? ` · ${baseline(changes)}` : ""}`}</span
          >`
          }</span
        >
      </div>
      <div class="scroll">
        <${ListPrs} sid=${sid} />
        ${!data && html`<div class="sub" style="padding:8px">loading…</div>`}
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
