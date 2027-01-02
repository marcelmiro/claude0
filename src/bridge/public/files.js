// docs/changed-files.md
import { useEffect, useRef, useState } from "preact/hooks";
import { parseDiffLines, narrowIndent } from "/diff-lines.js";
import { html } from "./markup.js";
import { connected, diffView, filesView, selectedId, transcript } from "./state.js";
import { PageHead } from "./pages.js";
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
 * @typedef {{ error: true }} RequestFailed the bridge answered, but not with the body
 * @typedef {{ offline: true }} Unreachable the request never got an answer
 */

/** @type {Map<string, BranchChanges>} */
const changesDataCache = new Map(); // by session id

// Any other status is muted.
/** @type {Record<string, string>} */
const STATUS_CLASS = { A: "st-a", M: "st-m", D: "st-d", R: "st-r" };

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
    <span class="tier-name">${m.label}</span>
    <span class="tier-n">${n} file${n === 1 ? "" : "s"}</span>
    <span class="tier-loc"><span class="cadd">+${tier.add}</span> <span class="cdel">−${tier.del}</span></span>
  </div>`;
}

/** @param {ChangedFile} f */
function fileLine(f) {
  const slash = f.path.lastIndexOf("/");
  const dir = slash >= 0 ? f.path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? f.path.slice(slash + 1) : f.path;
  return html`
    <span class=${"fl-badge " + (STATUS_CLASS[f.status] || "st-o")}>${f.status || "M"}</span>
    <span class="fl-path"><span class="fl-dir">${dir}</span><span class="fl-base">${base}</span></span>
    <span class="fl-stat">
      ${f.binary ? html`<span class="cbin">bin</span>` : html`${f.add > 0 && html`<span class="cadd">+${f.add}</span>`} ${f.del > 0 && html`<span class="cdel">−${f.del}</span>`}`}
    </span>`;
}

/** What the open session's branch changes, kept up with the thread. The component using it is keyed by session, or closed by opening another. */
function useChanges() {
  const sid = selectedId.value;
  const rev = transcript.value && transcript.value.rev;
  const online = connected.value;
  /** @type {{ data: BranchChanges | null, failed: "" | "error" | "offline" }} */
  const blank = { data: (sid && changesDataCache.get(sid)) || null, failed: "" };
  // With its session, so that one's list never shows in another, not even for a frame.
  const [got, setGot] = useState({ sid, ...blank });
  const newest = useRef(0);
  useEffect(() => {
    if (!sid) return;
    const asked = Date.now();
    /** @param {Partial<typeof blank>} what */
    const show = (what) =>
      selectedId.value === sid &&
      asked >= newest.current &&
      setGot((was) => ({ ...(was.sid === sid ? was : { sid, ...blank }), failed: "", ...what }));
    void (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/changes`, { signal: slowTimeout() });
        if (!r.ok) return void show({ failed: "error" });
        /** @type {BranchChanges} */
        const data = await bridgeJson(r);
        // One from before the thread's last change is still the best there is, until that one's lands.
        if (asked < newest.current) return;
        newest.current = asked;
        boundedSet(changesDataCache, sid, data);
        show({ data });
      } catch (err) {
        traceCatch(err);
        show({ failed: "offline" });
      }
    })();
  }, [sid, rev, online]);
  return got.sid === sid ? got : blank;
}
/**
 * What they add up to: undefined until it is known, null when it changes nothing. Nor on the default branch: a checkout several
 * sessions share, whose uncommitted lines may be anyone's.
 * Not the sum of the tiers: a file pushed and then edited again is in two of them.
 */
const sizeOf = (/** @type {BranchChanges | null} */ data) => {
  if (!data) return undefined;
  if (!data.base || data.base === data.branch) return null;
  const add = data.files.reduce((n, f) => n + (f.add || 0), 0);
  const del = data.files.reduce((n, f) => n + (f.del || 0), 0);
  return add + del > 0 ? { add, del } : null;
};
export const useBranchSize = () => sizeOf(useChanges().data);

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
      <${PageHead}
        title=${base}
        sub=${html`${[dir, what].filter(Boolean).join(" · ")}${add != null && html` <span class="cadd">+${add}</span> <span class="cdel">−${del}</span>`}`}
        back=${() => (diffView.value = null)}
        to="changed files"
      >${diff && diff.orig && html`<span class="sub dv-rename">renamed from ${diff.orig}</span>`}<//>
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

/** @param {SessionPr} p */
export const isOpen = (p) => p.state === "open" || p.state === "draft";

/** @param {{ prs: import("./markup.js").Markup }} props `prs`: the session's pull requests (`PrRows`) */
export function FilesView({ prs }) {
  const { data, failed } = useChanges();
  if (!filesView.value) return null;
  const changes = failed === "error" ? null : data;
  const files = (changes && changes.files) || [];
  const tiers = (changes && changes.tiers) || [];
  const grouped = tiers.length > 0;
  const lines = sizeOf(changes);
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
      <${PageHead}
        title="Changed files"
        sub=${lines && html`<span class="cadd">+${lines.add.toLocaleString("en-US")}</span> <span class="cdel">−${lines.del.toLocaleString("en-US")}</span>`}
        back=${() => (filesView.value = false)}
      />
      <div class="scroll">
        ${prs}
        ${!data && !failed && html`<div class="sub waits" style="padding:8px">loading…</div>`}
        ${!data && failed === "offline" && html`<div class="guard">Couldn't reach the bridge — list not loaded.</div>`}
        ${failed === "error" && html`<div class="guard">No live repo for this session.</div>`}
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
