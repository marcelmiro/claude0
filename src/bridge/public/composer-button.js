/** The composer's one button: docs/portkey.md § Composer button. */
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { dtrace, micLevel } from "./dictation.js";

const CB_HOLD_MS = 260;
export const CB_ICONS = {
  mic: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </svg>`,
  clip: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9" />
  </svg>`,
  slash: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M15 4L9 20" /></svg>`,
};

/** @returns {el is HTMLElement} */
const isTextField = (/** @type {EventTarget | null | undefined} */ el) =>
  el instanceof HTMLElement && el.matches("textarea, input:not([type=checkbox]):not([type=file])");
function keepKeyboardDown() {
  const onFocus = (/** @type {FocusEvent} */ e) => {
    const t = e.target;
    if (!isTextField(t)) return;
    t.blur();
    dtrace("dictate-tap-focus", { el: `${t.tagName.toLowerCase()}.${t.className}` });
  };
  document.addEventListener("focusin", onFocus, true);
  setTimeout(() => document.removeEventListener("focusin", onFocus, true), 600);
}
/**
 * @param {{ face: string, cleaning: boolean, recLabel: string, canDictate: boolean, disabled: boolean, canClear: boolean,
 *   pins: string[], onDictate: () => void, onClear: () => void, onSkill: (name: string) => void, onAllSkills: () => void,
 *   onFiles: (files: File[]) => void }} props
 */
export function ComposerButton({
  face,
  cleaning,
  recLabel,
  canDictate,
  disabled,
  canClear,
  pins,
  onDictate,
  onClear,
  onSkill,
  onAllSkills,
  onFiles,
}) {
  const [menu, setMenu] = useState(/** @type {null | "drag" | "tap"} */ (null)); // "drag": lifting picks a row; "tap": rows are tapped
  const [active, setActive] = useState(/** @type {string | null | undefined} */ (null));
  const [muted, setMuted] = useState(false);
  const [armed, setArmed] = useState(/** @type {{ x: number, y: number } | null} */ (null)); // lifted on Attach, waiting for the tap that opens the picker
  const wrapRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  // Set straight on the element: a re-render per frame would redraw the whole composer.
  useEffect(() => micLevel.subscribe((v) => wrapRef.current && wrapRef.current.style.setProperty("--lvl", v.toFixed(3))), []);
  const menuRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const fileRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const switchRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const g = useRef(
    /** @type {{ x0: number, y0: number, t0: number, type: string, on: string, moved: boolean, opened: boolean, focused: Element | null, timer?: number } | null} */ (
      null
    ),
  );
  const live = face !== "idle";
  const inert = disabled && !live;
  const center = () => {
    const el = wrapRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, r };
  };
  // With the keyboard up iOS pans the page, and a menu above the button would run off the visible top.
  // While it pans, iOS reports visualViewport.offsetTop equal to the page scroll, so the visible top
  // in getBoundingClientRect's frame is pageTop - scrollY. The fixed layer can have its own frame.
  useLayoutEffect(() => {
    const m = menuRef.current;
    if (!m) return;
    const c = center();
    if (!c || !m.parentElement) return;
    const { r } = c;
    const layer = m.parentElement.getBoundingClientRect();
    const vv = window.visualViewport;
    const visTop = (vv ? vv.pageTop - window.scrollY : 0) + 8;
    m.classList.toggle("dense", m.offsetHeight > r.top - 10 - visTop);
    m.style.left = Math.max(6, r.left - 2) - layer.left + "px";
    m.style.top = Math.max(visTop, r.top - 10 - m.offsetHeight) - layer.top + "px";
  }, [menu]);
  const close = () => {
    setMenu(null);
    setActive(null);
    setMuted(false);
  };
  // The hidden switch gives the haptic tick when a swipe up slides its thumb: iOS ticks only for a
  // real switch moved by the finger, never a scripted click. This re-arms it.
  const resetSwitch = () => setTimeout(() => switchRef.current && (switchRef.current.checked = false), 80);
  function open() {
    const s = g.current;
    if (!s || s.opened || live) return;
    s.opened = true;
    clearTimeout(s.timer);
    setMenu("drag");
  }
  // `before`: what had focus at pointerdown. A dictate tap closes the keyboard: left up, iOS laid the
  // page out as if it were down, so it covered half the thread. iOS also raises it on a dictate tap
  // now and then (cause unconfirmed), hence keepKeyboardDown.
  /** @param {Element | null} [before] */
  function tap(before) {
    if (!(live || canDictate)) return setMenu("tap");
    if (isTextField(before)) before.blur();
    keepKeyboardDown();
    onDictate();
  }
  // x, y: where the finger lifted, in the fixed layer's frame.
  function fire(/** @type {string} */ act, x = 0, y = 0) {
    if (act === "clear") onClear();
    // iOS opens a file picker only from a tap, never from a drag.
    else if (act === "attach") setArmed({ x, y });
    else if (act === "all") onAllSkills();
    else onSkill(act);
  }
  // Where the menu comes to rest, ignoring the open animation's transform: hit-testing the drawn rows
  // (elementFromPoint) let them move under the finger, and a quick flick fired the wrong row.
  function menuBox() {
    const m = menuRef.current;
    if (!m || !m.parentElement) return null;
    const layer = m.parentElement.getBoundingClientRect();
    const left = layer.left + m.offsetLeft;
    const top = layer.top + m.offsetTop;
    return { m, left, top, right: left + m.offsetWidth, bottom: top + m.offsetHeight };
  }
  /** @param {number} x @param {number} y */
  function rowAt(x, y) {
    const box = menuBox();
    if (!box) return null;
    const { m, left, top } = box;
    for (const r of m.querySelectorAll("[data-act]:not(.off)")) {
      if (!(r instanceof HTMLElement)) continue;
      const rl = left + m.clientLeft + r.offsetLeft;
      const rt = top + m.clientTop + r.offsetTop;
      if (x >= rl && x < rl + r.offsetWidth && y >= rt && y < rt + r.offsetHeight) return r;
    }
    return null;
  }
  /** @param {import("./markup.js").ElementEvent<PointerEvent>} e */
  function onPointerDown(e) {
    e.preventDefault(); // keeps the textarea focused, so the keyboard stays up for the menu
    if (inert || menu === "tap") return;
    if (e.pointerType !== "touch") wrapRef.current?.setPointerCapture(e.pointerId); // touch is captured implicitly
    g.current = {
      x0: e.clientX,
      y0: e.clientY,
      t0: performance.now(),
      type: e.pointerType,
      on: e.target.tagName,
      moved: false,
      opened: false,
      focused: document.activeElement,
    };
    g.current.timer = setTimeout(open, CB_HOLD_MS);
  }
  /** @param {PointerEvent} e */
  function onPointerMove(e) {
    const s = g.current;
    if (!s) return;
    const dx = e.clientX - s.x0;
    const dy = e.clientY - s.y0;
    if (!s.moved && Math.hypot(dx, dy) > 10) s.moved = true;
    // Any upward lean, not near-vertical: the rows sit up and to the right, so a flick at a pin leans
    // right.
    if (!s.opened && s.moved && dy < 0) open();
    if (!s.opened || !menuRef.current) return;
    const row = rowAt(e.clientX, e.clientY);
    setActive(row ? row.dataset.act : null);
    const m = menuBox();
    const near = !!m && e.clientX >= m.left - 16 && e.clientX <= m.right + 16 && e.clientY >= m.top - 16 && e.clientY <= m.bottom + 16;
    const c = center();
    setMuted(!row && !near && !!c && Math.hypot(e.clientX - c.x, e.clientY - c.y) >= 36);
  }
  /** @param {PointerEvent} e */
  function onPointerUp(e) {
    resetSwitch();
    const s = g.current;
    g.current = null;
    if (!s) return;
    clearTimeout(s.timer);
    if (!s.opened) return s.moved ? undefined : tap(s.focused);
    const row = rowAt(e.clientX, e.clientY);
    close();
    if (!row) return;
    const layer = row.closest(".cblayer")?.getBoundingClientRect();
    if (!layer) return;
    fire(row.dataset.act ?? "", e.clientX - layer.left, e.clientY - layer.top);
  }
  function onPointerCancel() {
    resetSwitch();
    if (g.current) clearTimeout(g.current.timer);
    g.current = null;
    close();
  }
  // On iOS a gesture's pointerup sometimes seems never to arrive: the hold timer then opens the menu
  // with no finger down, and its full-screen layer swallows every later touch. A fresh tap on the
  // layer closes it, on click and not pointerdown: with the layer gone by then, the tap's click can
  // land on Send.
  function rescue() {
    const s = g.current;
    dtrace(
      "cbmenu-rescue",
      s
        ? {
            heldMs: Math.round(performance.now() - s.t0),
            type: s.type,
            on: s.on,
            moved: s.moved,
            switchOn: !!(switchRef.current && switchRef.current.checked),
          }
        : { gesture: false },
    );
    onPointerCancel();
  }
  /** @param {string} act */
  function tapRow(act) {
    close();
    if (act === "attach") fileRef.current && fileRef.current.click();
    else if (act) fire(act);
  }
  const rows = [
    { act: canClear ? "clear" : "", cls: canClear ? "danger" : "danger off", icon: "✕", label: "Clear" },
    null,
    { act: "attach", icon: CB_ICONS.clip, label: "Attach" },
    null,
    { act: "all", icon: "⋯", label: "All skills" },
    ...[...pins].reverse().map((p) => ({ act: p, cls: "skill", icon: CB_ICONS.slash, label: p })),
  ];
  const faceEl =
    face === "rec" ? recLabel : face === "busy" || face === "warm" ? html`<span class="spin"></span>` : canDictate ? CB_ICONS.mic : "＋";
  const label = live
    ? face === "busy"
      ? "Transcribing"
      : face === "warm"
        ? "Starting the mic"
        : "Stop dictating"
    : canDictate
      ? "Dictate; hold for more"
      : "Attach, clear and skills";
  return html`
    <div
      ref=${wrapRef}
      class="cbwrap"
      onPointerDown=${onPointerDown}
      onPointerMove=${onPointerMove}
      onPointerUp=${onPointerUp}
      onPointerCancel=${onPointerCancel}
      onContextMenu=${(/** @type {Event} */ e) => e.preventDefault()}
    >
      <button
        class=${"cbtn " + face + (cleaning && face === "idle" ? " cleaning" : "") + (menu ? " open" : "")}
        disabled=${inert}
        aria-label=${label}
        onClick=${(/** @type {MouseEvent} */ e) => e.detail === 0 && !inert && tap() /* keyboard / VoiceOver activation */}
      >
        ${faceEl}
      </button>
      <input ref=${switchRef} class="cbswitch" type="checkbox" switch tabindex="-1" aria-hidden="true" />
      <input
        ref=${fileRef}
        type="file"
        multiple
        style="display:none"
        onChange=${(/** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e) => {
          const files = [...(e.currentTarget.files || [])];
          e.currentTarget.value = ""; // allows picking the same file again
          if (files.length) onFiles(files);
        }}
      />
    </div>
    ${
      menu &&
      html`<div class="cblayer" onClick=${menu === "drag" ? rescue : undefined}>
      <div class=${menu === "tap" ? "cbscrim" : "cbdim"} onPointerDown=${menu === "tap" ? close : undefined}></div>
      <div ref=${menuRef} class=${"cbmenu" + (muted ? " muted" : "")} role="menu">
        ${rows.map((r, i) =>
          r
            ? html`<button
                key=${r.label}
                role="menuitem"
                class=${"cbrow" + (r.cls ? ` ${r.cls}` : "") + (active && r.act === active ? " on" : "")}
                data-act=${r.act}
                onClick=${menu === "tap" ? () => tapRow(r.act) : undefined}
              >
                <span class="ic">${r.icon}</span><span class="nm">${r.label}</span>
              </button>`
            : html`<div class="cbsep" key=${`sep${i}`}></div>`,
        )}
      </div>
    </div>`
    }
    ${
      armed &&
      html`<div class="cblayer">
      <div class="cbscrim" onPointerDown=${() => setArmed(null)}></div>
      <button
        class="cbarmed"
        style=${`left:${Math.min(Math.max(armed.x, 90), innerWidth - 90)}px;top:${armed.y}px`}
        onClick=${() => {
          setArmed(null);
          if (fileRef.current) fileRef.current.click();
        }}
      >
        ${CB_ICONS.clip}<span>Attach</span>
      </button>
    </div>`
    }
  `;
}
