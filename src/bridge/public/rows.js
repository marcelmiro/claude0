// PROTOTYPE (branch prototype/wide-screens): the rows and the bar every list shares: the inbox,
// search and new session, beside the conversation or as the iPhone's pages.
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { html } from "./markup.js";
import { isDesk, openMenu, selectedId, sessionMenu, tick } from "./state.js";
import { homeSection, listTitle, plural, waitName } from "./session-format.js";
import { formatTimeAgo } from "/time-ago.js";
import { formatWakeIn } from "/wake-format.js";
import { workflowCount } from "./agents.js";
import { rowPress } from "./press.js";
import { SwipeActions } from "./swipe-actions.js";
import { noOpenPr, PrNumber } from "./pr.js";

/** @typedef {import("../../types").SessionRow} SessionRow */

const DAY = 86_400_000;
/** @param {SessionRow} s */
const isPending = (s) => !!s.pending && s.status !== "running";
/** Claude's own last line says nothing is left to do, and no PR is open. @param {SessionRow} s */
const isFinished = (s) => s.ask?.kind === "done" && !isPending(s) && !s.inbox?.woken && noOpenPr(s.id);
/** @param {string} repo */
export const repoLabel = (repo) => (repo === "~" ? "home" : repo);
/** @param {number | string} at */
export const age = (at) => formatTimeAgo(new Date(at).toISOString(), { now: tick.value }).replace(/ ago$/, "");

/**
 * The script a session left running, in Claude's own name for it without what comes after: "Wait for CI
 * on #67, then ask for a review" is "waiting for CI on #67". Mid-turn work gets none: most turns end within minutes.
 * @param {SessionRow} s
 */
const scriptOf = (s) => {
  const b = s.background;
  if (!s.pendingScripts || b?.kind !== "wait") return "";
  return waitName(b.label)
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/(,|;| then| and then) .*$/, "")
    .replace(/ to (finish|settle|complete|end|land)$/, "");
};

/** A block's note as words. The desk's can be a sentence already ("waiting on external"). @param {string} note */
const waitingOn = (note) => (/^waiting\b/i.test(note) ? note : `waiting on ${note}`);

/**
 * The one thing worth knowing of a session, after its repo. Colour says whose move it is:
 * peach stops Claude until the owner answers, none for the rest, what a reply ended by asking included.
 * @param {SessionRow} s
 * @returns {[text: string, tone?: "approve" | "answer" | "you" | "asks"]}
 */
function stateOf(s) {
  const ib = s.inbox;
  const section = homeSection(s);
  if (ib?.note) return [waitingOn(ib.note)];
  if (section === "parked") return [ib?.wakeAt ? `back in ${formatWakeIn(ib.wakeAt, Math.max(tick.value, Date.now()))}` : ""];
  if (section === "done") return [""];
  const said = s.ask;
  const asking = said?.kind === "ask" && s.status !== "running"; // mid-turn it is an older reply's
  const ask = said?.text.replace(/\s*\(I (recommend|lean)[^)]*\)\.?$/i, "");
  if (isPending(s)) {
    return s.pending === "approval" ? [ask || "Needs your approval", "approve"] : [ask || "Needs your answer", "answer"];
  }
  if (asking) return [ask ?? "", "asks"]; // before its background work, which needs nobody
  const b = s.background;
  if (b?.kind === "workflow" && b.progress) return [`${b.label} ${workflowCount(b.progress)}`];
  if (ib?.woken) return ["snooze ended", "you"];
  if (b?.kind === "agents") return [plural(b.count ?? 1, "agent")];
  return [scriptOf(s) || (section === "needs-you" && isFinished(s) ? "done" : "")];
}

/** Why a session is out of the way, for its header. @param {SessionRow} s */
export const awayState = (s) => (s.inbox?.section === "parked" ? stateOf(s)[0] || "blocked" : "archived");

/**
 * Two lines: the name and its age, then the repo, its state and its pull request. The words start at
 * one edge whatever the row is; what marks a row stands left of them.
 * @param {{ s: SessionRow }} props
 */
export function Row({ s }) {
  const section = homeSection(s);
  const ib = s.inbox;
  const [state, tone] = stateOf(s);
  const stop = tone === "approve" || tone === "answer";
  const live = section === "needs-you" || section === "running";
  const sel = selectedId.value === s.id;
  const unread = live && s.unread && !sel;
  const finished = state === "done";
  const since = ib?.since ?? tick.value;
  const old = section === "needs-you" && !finished && tick.value - since >= 3 * DAY;
  return html`<div class="swipe"><button
    type="button"
    data-id=${s.id}
    class=${["frow", section, stop && `stop ${tone}`, unread && "new", finished && "fin", sel && "sel", sessionMenu.value?.id === s.id && "menu", ib?.group && "fam", ib?.group?.id === s.id && "origin"].filter(Boolean).join(" ")}
    style=${ib?.group && { "--fam": ib.group.color }}
    ...${rowPress(s)}
    onContextMenu=${(/** @type {Event} */ e) => (e.preventDefault(), openMenu(s))}
  >
    <span class="fr-top"><span class="fr-title">${listTitle(s)}</span>${(section !== "parked" || ib?.note) && html`<span class=${`fr-age${old ? " hot" : ""}`}>${age(since)}</span>`}</span>
    <span class="fr-sub">
      <span class="fr-text">${repoLabel(s.repo)}${state && html` · <span class=${`fr-state ${tone ?? ""}`}>${state}</span>`}</span>
      ${live && html`<${PrNumber} sid=${s.id} />`}
    </span>
  </button><${SwipeActions} s=${s} /></div>`;
}

/** Any other thing a list holds, in the same two lines. @param {{ title: unknown, sub?: unknown, end?: unknown, sel?: boolean, late?: boolean | null, onClick: () => void }} props `late`: it answers what was typed before, so Return passes it over */
export const PlainRow = ({ title, sub, end, sel, late, onClick }) =>
  html`<button type="button" class=${`frow plain${sel ? " sel" : ""}${late ? " late" : ""}`} onClick=${onClick}>
    <span class="fr-top"><span class="fr-title">${title}</span>${end && html`<span class="fr-age">${end}</span>`}</span>
    ${sub && html`<span class="fr-sub"><span class="fr-text">${sub}</span></span>`}
  </button>`;

export const CROSS = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" /></svg>`;

/**
 * @typedef {{ key: string, label: string, placeholder: string, value: string, set: (q: string) => void, enter?: () => void }} Field
 *   what the bar's one input is typing into; `enter`: when it isn't "open the first row"
 */

/**
 * The top of every list, one field that never moves: touching it searches, + turns it into the
 * picker's, × brings the inbox back. It is one input throughout, so iOS keeps its keyboard up.
 * @param {{ field: Field, open: boolean, onSearch?: () => void, onLeave?: () => void, onNew?: () => void, onClose: () => void, children?: unknown }} props
 */
export function ListBar({ field, open, onSearch, onLeave, onNew, onClose, children }) {
  const inList = useRef(false); // the last press was on the bar's buttons or the rows under it, which need the list as it is
  useEffect(() => {
    /** @param {PointerEvent} e */
    const pressed = (e) =>
      (inList.current =
        e.target instanceof Element && !e.target.closest(".fsearch") && !!e.target.closest(".rail, .home, .smenu, .smenu-back, .pm-stage"));
    document.addEventListener("pointerdown", pressed, true);
    return () => document.removeEventListener("pointerdown", pressed, true);
  }, []);
  const box = useRef(/** @type {HTMLInputElement | null} */ (null));
  // With the draw, not a frame later: by then the cursor may have been put elsewhere.
  useLayoutEffect(() => {
    if (open && isDesk) box.current?.focus();
    if (!open) box.current?.blur();
  }, [open, field.key]);
  return html`<div class="fbar">
    <label class="fsearch">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></svg>
      <input
        ref=${box}
        type="text"
        enterkeyhint="go"
        aria-label=${field.label}
        placeholder=${field.placeholder}
        autocapitalize="none"
        autocorrect="off"
        spellcheck=${false}
        value=${field.value}
        onFocus=${() => !open && onSearch?.()}
        onBlur=${() =>
          setTimeout(() => {
            // Still the active element: only the window lost the focus.
            const at = document.activeElement;
            if (open && !inList.current && at !== box.current && !at?.closest(".rail, .home, .smenu, .pm-stage")) onLeave?.();
          }, 0)}
        onInput=${(/** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e) => field.set(e.currentTarget.value)}
        onKeyDown=${(/** @type {import("./markup.js").ElementEvent<KeyboardEvent, HTMLInputElement>} */ e) => {
          if (e.isComposing || (e.key !== "Enter" && e.key !== "ArrowDown")) return;
          e.preventDefault();
          if (e.key === "Enter" && field.enter) return field.enter();
          const rows = e.currentTarget.closest(".rail, .screen")?.querySelectorAll(".frow:not(.late), .nsmain") ?? [];
          const row = [...rows].find((r) => !r.closest("[inert]")); // not of the inbox under the results
          if (!(row instanceof HTMLElement)) return;
          if (e.key === "ArrowDown") row.focus();
          else if (field.value.trim()) row.click();
        }}
      />
    </label>
    ${children}
    ${
      open
        ? html`<button class="iconbtn" onClick=${onClose} aria-label="Back to sessions">
          ${CROSS}
        </button>`
        : html`<button class="iconbtn" onClick=${onNew} aria-label="New session">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
        </button>`
    }
  </div>`;
}
