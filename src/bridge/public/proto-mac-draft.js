// PROTOTYPE (branch prototype/mac-draft-note) — throwaway, never merge.
// Question: how should portkey show the Mac's unsent draft under the "stashed for good"
// model (a phone send stashes it; "use" copies it, above any typed text)?
// Two structurally different variants on the real session screen, switchable via
// ?variant=B|D; mock Mac-box states via ?md=<state>. A top bar flips both
// (← → variant, ↑ ↓ state). Params are read once at load (push.js strips the query).
import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { composerPrefill, selectedId, transcript } from "./state.js";

export const VARIANTS = [
  ["B", "One-line chip, tap to expand"],
  ["D", "Bubble at thread end"],
];
const PLAN =
  "Plan for the retry work:\n- move the budget into the device record\n- cap at 5 per hour\n- log every drop with the device id\n\nthen write the migration and run it on staging first, report the counts before touching prod";
const MOCKS = {
  real: undefined, // whatever the fixture session carries
  none: null,
  draft: { text: "skip #1. how would you do #2? and keep the retry budget per device, not global", stashed: false, shell: false, cuttable: true },
  long: { text: PLAN, stashed: false, shell: false, cuttable: true },
  shell: { text: "git push --force-with-lease", stashed: false, shell: true, cuttable: true },
  both: { text: "skip #1. how would you do #2?", stashed: true, shell: false, cuttable: true },
  paste: { text: "here's the trace [Pasted text #1 +48 lines] what's failing?", stashed: false, shell: false, cuttable: true },
  tall: { text: PLAN + "\n\n" + PLAN, stashed: false, shell: false, cuttable: false },
  stash: { text: "", stashed: true, shell: false, cuttable: true },
};
const STATES = Object.keys(MOCKS);

const q = new URLSearchParams(location.search);
const saved = JSON.parse(sessionStorage.getItem("proto-md") || "{}");
export const variant = signal(q.get("variant") || saved.variant || "B");
export const mdState = signal(q.get("md") || saved.md || "draft");
const composerText = signal("");
// The Mac-draft text "use" copied, per session (kept across reloads). The indicator stays
// hidden for that text until the composer is emptied or the Mac draft changes, so editing
// the copy never brings it back mid-typing.
const usedBy = signal(JSON.parse(localStorage.getItem("proto-md-used") || "{}"));
let landed = false; // the copied text has been seen in the composer since "use"
function setUsed(text) {
  const m = { ...usedBy.value };
  if (text) m[selectedId.value] = text;
  else delete m[selectedId.value];
  usedBy.value = m;
  localStorage.setItem("proto-md-used", JSON.stringify(m));
}

function persist() {
  sessionStorage.setItem("proto-md", JSON.stringify({ variant: variant.value, md: mdState.value }));
}
persist();

function liveComposerValue() {
  const el = document.querySelector(".composer textarea");
  return el ? el.value : composerText.value;
}
// Prefills and the clear button assign .value with no input event, so re-read after each
// render too (a tick later, once the composer's own effects have written it).
function syncComposer() {
  const v = liveComposerValue();
  if (v !== composerText.value) composerText.value = v;
  const used = usedBy.value[selectedId.value];
  if (used && v.trim()) landed = true;
  else if (used && landed && !v.trim()) { landed = false; setUsed(""); }
}
document.addEventListener("input", (e) => {
  if (e.target instanceof HTMLTextAreaElement) syncComposer();
}, true);
function useComposerSync() {
  useEffect(() => {
    const id = setTimeout(syncComposer, 30);
    return () => clearTimeout(id);
  });
}

function flat(s) {
  return s.replace(/\s+/g, "");
}

/** The Mac draft to show: the mock for ?md, else the fixture's. Null when nothing shows. */
export function shownDraft() {
  const mock = MOCKS[mdState.value];
  const md = mock === undefined ? transcript.value && transcript.value.macDraft : mock;
  if (!md || !md.text) return null; // stash-only and empty: the phone shows nothing
  if (usedBy.value[selectedId.value] === md.text) return null;
  return md;
}

/** null: "use" is offered; "Mac only": it can't be; "": not now (shell + typed text). */
function blocked(md) {
  if (/\[(Pasted text|Image) #\d+/.test(md.text) || !md.cuttable) return "Mac only";
  if (md.shell && composerText.value.trim()) return "";
  return null;
}

/** "use": the Mac draft goes above whatever is typed, as its own paragraph. */
function useDraft(md) {
  const cur = liveComposerValue();
  const text = (md.shell ? "!" : "") + md.text + (cur.trim() ? "\n\n" + cur : "");
  landed = false;
  setUsed(md.text);
  composerPrefill.value = { text, sessionId: selectedId.value };
}

function UseSlot({ md, cls, after }) {
  const why = blocked(md);
  if (why === null) return html`<button class=${cls} onClick=${(e) => { e.stopPropagation(); useDraft(md); if (after) after(); }}>use</button>`;
  return why ? html`<span class="pmd-why">${why}</span>` : null;
}

function DraftText({ md, text }) {
  const t = text === undefined ? md.text : text;
  return md.shell ? html`<span class="pmd-bang">!</span> ${t}` : t;
}

// B — one line above the composer: tag, the draft, "use" at the thumb. Tapping anywhere on
// the row opens the whole draft in place (6 lines, scrolls); "use" stays put.
function VariantB({ md }) {
  const open = expanded.value;
  return html`<div class=${"pmd-b" + (open ? " open" : "")} onClick=${() => (expanded.value = !open)}>
    <span class="pmd-tag">mac</span>
    <div class="pmd-b-text"><${DraftText} md=${md} /></div>
    <${UseSlot} md=${md} cls="pmd-use" after=${() => (expanded.value = false)} />
  </div>`;
}
const expanded = signal(false);

// D — the draft sits in the thread below the live status, above the changes card: a
// solid-outline card (dashed means queued) at a fixed width so "use" never moves, MAC
// DRAFT at its right. Clamped to 4 screen lines; "… +N lines" opens the rest.
const D_CLAMP = 4;
export function ProtoThreadDraft() {
  useComposerSync();
  const body = useRef(null);
  const [hidden, setHidden] = useState(0);
  const md = variant.value === "D" ? shownDraft() : null;
  const open = dOpen.value;
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || open) return setHidden(0);
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
    setHidden(Math.max(0, Math.round((el.scrollHeight - el.clientHeight) / lh)));
  }, [md && md.text, open]);
  if (!md) return null;
  return html`<div class=${md.shell ? "bang-cmd pmd-d" : "bubble pmd-d"}>
    <div ref=${body} class=${"pmd-d-body" + (open ? " open" : "")}><${DraftText} md=${md} /></div>
    ${hidden > 0 && html`<div class="bang-more pmd-d-more" onClick=${() => (dOpen.value = true)}>… +${hidden} lines</div>`}
    <div class="pmd-d-tag">
      <${UseSlot} md=${md} cls="pmd-d-use" />
      <span class="pmd-d-label">mac draft</span>
    </div>
  </div>`;
}
const dOpen = signal(false);

/** Above-composer slot. */
export function ProtoMacDraft() {
  useComposerSync();
  const md = shownDraft();
  if (!md) return null;
  if (variant.value === "B") return html`<${VariantB} md=${md} />`;
  return null;
}

function cycle(list, cur, d) {
  const i = list.indexOf(cur);
  return list[(i + d + list.length) % list.length];
}
function step(kind, d) {
  if (kind === "v") variant.value = cycle(VARIANTS.map((v) => v[0]), variant.value, d);
  else mdState.value = cycle(STATES, mdState.value, d);
  expanded.value = false;
  dOpen.value = false;
  persist();
}
document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (t instanceof HTMLElement && (t.matches("input, textarea") || t.isContentEditable)) return;
  if (e.key === "ArrowLeft") step("v", -1);
  else if (e.key === "ArrowRight") step("v", 1);
  else if (e.key === "ArrowUp") step("s", -1);
  else if (e.key === "ArrowDown") step("s", 1);
});

/** The prototype switcher — top centre (the bottom is the composer). Not part of the design. */
export function ProtoBar() {
  const name = (VARIANTS.find((v) => v[0] === variant.value) || [])[1] || "";
  return html`<div class="pmd-bar">
    <div><button onClick=${() => step("v", -1)}>‹</button><span>${variant.value} · ${name}</span><button onClick=${() => step("v", 1)}>›</button></div>
    <div><button onClick=${() => step("s", -1)}>‹</button><span>mac box: ${mdState.value}</span><button onClick=${() => step("s", 1)}>›</button></div>
  </div>`;
}
