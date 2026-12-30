// PROTOTYPE (branch prototype/wide-screens): the menus, on every device. One opens where it was asked for, its first
// action next to it, and the same press can go on onto a row and let go (docs/portkey.md § Menus). Drawn by hand,
// not by Preact: it is one gesture from press to release.

/**
 * @typedef {{ x: number, y: number }} Point
 * @typedef {{ id: string, short: string, label: string, run: () => void }} Choice
 * @typedef {{ id: string, label: string, on: boolean, run: () => void }} Setting
 * @typedef {{ models: Setting[], efforts: Setting[], about: string }} Settings
 * @typedef {object} Action
 * @property {string} id also its icon
 * @property {string} [key] the letter that runs it
 * @property {string} label
 * @property {boolean} [hold] runs only once it has been held until it fills
 * @property {string} [value] what it is now, at the row's end
 * @property {Choice[]} [choices] side by side in its own row
 * @property {(text: string) => void} [asks] opens "Waiting on …" and gets what was typed
 * @property {string} [was] what it waits on already
 * @property {Settings} [settings] opens the model and effort
 * @property {() => void} [run]
 * @typedef {ReturnType<typeof import("./pr.js").prList>[number] & { run: () => void }} PullRequest
 * @typedef {{ label: string, value: string, on: boolean, run: () => void }} Option
 * @typedef {object} Scene
 * @property {{ name: string, repo: string } | null} title whose menu it is, where the page doesn't say
 * @property {Action[]} actions the likeliest first
 * @property {PullRequest[]} [prs] shown instead
 * @property {{ label: string, options: () => Option[], changed: (then: () => void) => () => void }} [pick] shown instead: one of these is on. `changed`: calls `then` when they may be others, until what it returns is called
 * @property {string} [page] the action it opens at, with its choices or its page showing
 * @property {string} [holdWhy]
 * @property {string} [note]
 * @typedef {object} Host
 * @property {"finger" | "mouse" | "key"} by only a finger dims the page: it covers what it pressed
 * @property {"button" | "words" | "row" | "bubble" | "point"} kind what was pressed; "point": the pointer itself, by a right-click
 * @property {Element | null | undefined} pressed
 * @property {Point} touch
 * @property {boolean} down it still is pressed, and may slide onto a row
 * @property {string} [stand] by keyboard: the action it stands on
 * @property {() => void} closed the menu is on its way out
 *
 * @typedef {object} Cell what can be chosen
 * @property {HTMLElement} el
 * @property {string} [key] its letter
 * @property {boolean} [aside] the arrows pass it by
 * @property {boolean} [into] opens a page
 * @property {() => boolean} [now] whether it is the current one of its list
 * @property {() => void} run
 * @property {boolean} [hold]
 * @property {string} [word] "Hold to …"
 * @property {HTMLElement} [says] where it says why it has to be held, and fills; its own row unless set
 * @property {() => boolean} [off]
 * @property {boolean} [plain] no highlight
 * @property {boolean} [opens] a finger resting on it opens its choices
 * @property {boolean} [step] one of a scale a finger slides along
 * @property {HTMLElement} [around] what is lit for it, when that is more than itself
 * @typedef {object} Card
 * @property {HTMLElement} el
 * @property {HTMLElement} glow
 * @property {HTMLElement} list
 * @property {Cell[]} cells
 * @property {string} hang where it grows from
 * @property {string} [label]
 * @property {string} [of] the action whose page it is
 * @property {HTMLElement} [note]
 * @property {boolean} [turns] its order may turn round
 * @property {HTMLInputElement} [input]
 * @property {(cell: Cell | null) => void} [show]
 *
 * @typedef {object} Press the finger or button that is choosing
 * @property {number | null} id
 * @property {Cell | null} cell
 * @property {Cell | null} start
 * @property {boolean} opening it opened the menu and hasn't been lifted since
 * @property {boolean} asleep it has to move before it chooses
 * @property {boolean} out it began beside the menu
 * @property {boolean} byTouch
 * @property {Point} from
 * @property {number} since
 * @property {number} timer
 * @typedef {{ left: number, top: number, right: number, bottom: number, radii: number[], tint: boolean, small: boolean }} Spot
 */

const HOLD_MS = 500;
const OUT_MS = 150;
const TURN_MS = 170;
const DWELL_MS = 220; // a finger resting on Snooze opens its choices
const TOLD_MS = 4000;
const CLICK_MS = 300; // a right-click let go sooner chose nothing, even if it moved
const WAKE = 8; // px a finger moves before it starts to choose
const REACH = 12; // px beside the menu a sliding finger still chooses
const EDGE = 8;
const GAP = 8;
/** px the keyboard and its bar take: a guess per screen until iOS has said it once. */
let keyboardTall = innerWidth >= 900 ? 498 : 396;

const DOC = '<path d="M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5z"/>';
/** @type {Record<string, string>} */
const ICONS = {
  restore: '<path d="M9 5.5L4.5 10 9 14.5M4.5 10H15a4.5 4.5 0 0 1 0 9h-3.5"/>',
  archive:
    '<rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2"/><path d="M5 9v9a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18V9M10 13h4"/>',
  snooze: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  block: '<path d="M7 3.5h10M7 20.5h10M8 3.5v3c0 2.6 4 3.2 4 5.5s-4 2.9-4 5.5v3M16 3.5v3c0 2.6-4 3.2-4 5.5s4 2.9 4 5.5v3"/>',
  fork: '<circle cx="7" cy="5.5" r="2"/><circle cx="17" cy="5.5" r="2"/><circle cx="12" cy="18.5" r="2"/><path d="M7 7.5V9a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3V7.5M12 12v4.5"/>',
  files: DOC + '<path d="M12 8.5v5M9.5 11h5M9.5 16.5h5"/>',
  work: '<path d="M3.5 12h4l2.5-6.5 4.5 13 2.5-6.5h3.5"/>',
  model: '<path d="M4.5 8h8M17.5 8h2M4.5 16h2M11.5 16h8"/><circle cx="15" cy="8" r="2.5"/><circle cx="9" cy="16" r="2.5"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6A1.5 1.5 0 0 0 14 4.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
  rewind: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9M4.5 4.5V9H9"/>',
  "rewind-files": DOC + '<path d="M11 10.5l-2 2 2 2M9 12.5h4a2 2 0 0 1 0 4h-1"/>',
  again: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  edit: '<path d="M4.5 19.5l1-4L16 5a1.8 1.8 0 0 1 2.5 0l.5.5a1.8 1.8 0 0 1 0 2.5L8.5 18.5z"/>',
  pr: '<circle cx="6" cy="6" r="2.3"/><circle cx="6" cy="18" r="2.3"/><circle cx="18" cy="18" r="2.3"/><path d="M6 8.3v7.4M18 15.7V10a3 3 0 0 0-3-3h-4M13.5 4.5L11 7l2.5 2.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  back: '<path d="M14.5 5.5L8 12l6.5 6.5"/>',
  more: '<path d="M9 5.5l6.5 6.5L9 18.5"/>',
  remove: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
};

const clamp = (/** @type {number} */ n, /** @type {number} */ low, /** @type {number} */ high) => Math.max(low, Math.min(high, n));
/** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} cls @param {(string | Node | false | undefined)[]} kids */
function h(tag, cls, ...kids) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const k of kids) if (k) el.append(k);
  return el;
}
/** @param {string} name @param {string} [cls] */
function icon(name, cls = "") {
  const el = h("span", `pm-icon ${cls}`);
  el.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ""}</svg>`;
  return el;
}
/** @param {string} cls @param {(string | Node | false | undefined)[]} kids */
function button(cls, ...kids) {
  const el = h("button", cls, ...kids);
  el.type = "button";
  el.setAttribute("role", "menuitem");
  return el;
}
/** Its letter, shown where there is a keyboard (`html.keys`). @param {string | undefined} key */
const letter = (key) => key && h("kbd", "", key.toUpperCase());
/** Where something rests in its card, whatever the card's motion shows meanwhile. @param {HTMLElement} el @param {HTMLElement} card */
function boxOf(el, card) {
  let x = 0;
  let y = 0;
  /** @type {Element | null} */
  let n = el;
  while (n instanceof HTMLElement && n !== card) {
    x += n.offsetLeft;
    y += n.offsetTop;
    n = n.offsetParent;
  }
  return { x, y, w: el.offsetWidth, h: el.offsetHeight };
}

/** The part of what was pressed that stays lit; null when it can't be seen. @param {Host} host @returns {Spot | null} */
function litSpot({ kind, pressed: el }) {
  if (!el?.isConnected || kind === "point") return null;
  const r = el.getBoundingClientRect();
  if (kind === "words") {
    // The words, not the touch area, which reaches over the title above.
    const words = document.createRange();
    words.selectNodeContents(el);
    const t = words.getBoundingClientRect();
    return {
      left: t.left - 6,
      right: Math.min(t.right, r.right) + 6,
      top: t.top - 1,
      bottom: t.bottom + 1,
      radii: [9, 9, 9, 9],
      tint: true,
      small: true,
    };
  }
  let { top, bottom } = r;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (getComputedStyle(p).overflowY === "visible") continue;
    const c = p.getBoundingClientRect();
    top = Math.max(top, c.top);
    bottom = Math.min(bottom, c.bottom);
  }
  top = Math.max(0, top);
  bottom = Math.min(innerHeight, bottom);
  if (bottom - top < 8) return null;
  if (kind === "row") {
    // Beside the conversation a row has a shape of its own, and shows it when it is the open one.
    const own = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    const inset = own ? 0 : EDGE;
    const round = own || 14;
    return { left: r.left + inset, right: r.right - inset, top, bottom, radii: [round, round, round, round], tint: true, small: false };
  }
  if (kind === "bubble") {
    const s = getComputedStyle(el);
    const radii = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius];
    return { left: r.left, right: r.right, top, bottom, radii: radii.map((v) => parseFloat(v) || 0), tint: false, small: false };
  }
  const x = (r.left + r.right) / 2;
  const y = (top + bottom) / 2;
  const wide = clamp(r.width / 2, 18, 22);
  const tall = clamp((bottom - top) / 2 + 4, 14, 18);
  return { left: x - wide, right: x + wide, top: y - tall, bottom: y + tall, radii: [tall, tall, tall, tall], tint: true, small: true };
}
/** The dimmed page, with a hole where it was pressed: the app's own row shows through, so nothing is copied or moved. @param {Spot | null} spot */
function shadeOf(spot) {
  let hole = "";
  if (spot) {
    const { left: l, top: t, right: r, bottom: b } = spot;
    const [p = 0, q = 0, s = 0, u = 0] = spot.radii.map((n) => Math.min(n, (r - l) / 2, (b - t) / 2));
    const arc = (/** @type {number} */ n, /** @type {number} */ x, /** @type {number} */ y) => `A${n} ${n} 0 0 1 ${x} ${y}`;
    hole = `M${l + p} ${t}H${r - q}${arc(q, r, t + q)}V${b - s}${arc(s, r - s, b)}H${l + u}${arc(u, l, b - u)}V${t + p}${arc(p, l + p, t)}Z`;
  }
  const el = h("div", "pm-shade");
  el.innerHTML = `<svg viewBox="0 0 ${innerWidth} ${innerHeight}" fill-opacity="${spot?.small ? 0.3 : 0.5}">
    <path fill-rule="evenodd" d="M0 0H${innerWidth}V${innerHeight}H0Z${hole}"/>
    ${hole && `<path class="pm-plug" d="${hole}"/>`}${spot?.tint ? `<path class="pm-tint" d="${hole}"/>` : ""}</svg>`;
  return el;
}

/** A spring written out as keyframes of transform and opacity, so it runs off the main thread. @param {HTMLElement} el @param {number} from @param {boolean} still */
function grow(el, from, still) {
  if (still) return el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
  const damping = 0.86;
  const w = (2 * Math.PI) / 0.21;
  const wd = w * Math.sqrt(1 - damping * damping);
  const end = 6 / (damping * w);
  const frames = Array.from({ length: 25 }, (_, i) => {
    const t = (end * i) / 24;
    const at = i === 24 ? 1 : 1 - Math.exp(-damping * w * t) * (Math.cos(wd * t) + ((damping * w) / wd) * Math.sin(wd * t));
    return { transform: `scale(${(from + (1 - from) * at).toFixed(4)})`, opacity: clamp(at * 1.8, 0, 1) };
  });
  return el.animate(frames, { duration: end * 1000 });
}
/** Leaves from wherever its motion has got to. @param {HTMLElement} el @param {number} to @param {boolean} still */
function shrink(el, to, still) {
  const { transform, opacity } = getComputedStyle(el);
  const from = { transform: transform === "none" ? "scale(1)" : transform, opacity };
  for (const a of el.getAnimations()) a.cancel();
  const gone = { transform: still ? from.transform : `scale(${to})`, opacity: 0 };
  return el.animate([from, gone], { duration: still ? 120 : OUT_MS, easing: "cubic-bezier(0.3, 0.5, 0.4, 1)", fill: "forwards" });
}

/** The open one's keys. @type {{ key: (e: KeyboardEvent) => boolean, has: (letter: string) => boolean, hold: (e: KeyboardEvent) => void } | null} */
let keysOf = null;
/** @param {KeyboardEvent} e @returns {boolean} handled: while a menu is open every key is, but what is being typed in it */
export const menuKey = (e) => keysOf?.key(e) ?? false;
/** Whether ⌘ with this key is one of its letters, which then does what the letter does: ⌘M would put the window away. @param {KeyboardEvent} e */
export const menuTakes = (e) => e.metaKey && !e.shiftKey && (keysOf?.has(e.key.toLowerCase()) ?? false);
/** The key that opened it goes on being held, for the row it stands on. @param {KeyboardEvent} e */
export const holdLit = (e) => keysOf?.hold(e);

/** @param {Scene} scene @param {Host} host @returns {() => void} closes it */
export function openPressMenu(scene, host) {
  const byFinger = host.by === "finger";
  const calmly = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const still = calmly || !byFinger; // a mouse or a key wants it there, not coming
  const spot = litSpot(host);
  const stage = h("div", `pm-stage${calmly ? " pm-still" : ""}`, byFinger && shadeOf(spot));
  const ears = new AbortController();
  const safe = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--safe-bottom")) || 0;
  let keys = Math.max(0, innerHeight - (visualViewport?.height ?? innerHeight)); // px the keyboard covers
  const keysBefore = keys;
  /** Being typed in when the menu opened: it gets the cursor back, and so the keyboard stays. */
  const typing =
    document.activeElement?.matches("textarea, input") && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  /** The first card's: its pages stay on the same side of what was pressed, as wide. */
  let above = false;
  let rootWide = 0;
  /** @type {Press | null} */
  let press = null;
  let last = host.touch;
  let draft = scene.actions.find((a) => a.asks)?.was ?? ""; // what stands after "Waiting on"
  /** Chosen, and run by the event iOS counts as a tap: only that one raises the keyboard or opens a link. @type {(() => void) | null} */
  let due = null;
  let byClick = false; // it was a tap, so a click follows
  /** The row saying why it has to be held. @type {HTMLElement | null} */
  let told = null;
  let toldTimer = 0;
  /** The row showing its choices. @type {HTMLElement | null} */
  let unfolded = null;
  let ended = false; // this touch was the menu's: no click may follow it
  let down = host.down;
  const opened = performance.now();
  /** What the highlight is on. @type {Cell | null} */
  let lit = null;
  /** A key filling a row. @type {{ cell: Cell, code: string, since: number, timer: number } | null} */
  let keyed = null;
  let direct = scene.page ?? ""; // the page it was opened at: leaving that one closes it
  /** Where the mouse was last seen: the browser says it moved when only the page under it did. @type {Point | null} */
  let rested = host.by === "mouse" ? host.touch : null;
  let hovering = false;
  let closing = false;
  let settingsTouched = false;

  // --- the cards ---
  /** @param {string} cls @param {Cell[]} cells @param {(Node | false | undefined)[]} kids @param {Partial<Card>} [how] @returns {Card} */
  function put(cls, cells, kids, how = {}) {
    const glowing = h("div", "pm-glow");
    const list = h("div", "pm-list", ...kids);
    const el = h("div", `pm-card ${cls}`, glowing, list);
    el.setAttribute("role", how.input ? "dialog" : "menu");
    if (how.label) el.setAttribute("aria-label", how.label);
    stage.append(el);
    const made = { el, glow: glowing, list, cells, hang: "", ...how };
    place(made);
    return made;
  }
  /** The lowest a card this tall may start, over a keyboard. @param {number} tall @param {number} covered */
  const room = (tall, covered) => Math.max(EDGE, innerHeight - covered - EDGE - tall);
  /** Beside what was pressed: under it, or over it with the order turned round, so the first action stays next to it. @param {Card} c */
  function place(c) {
    const { el, list } = c;
    if (c.of && rootWide) el.style[c.input ? "width" : "minWidth"] = `${rootWide}px`;
    const w = el.offsetWidth;
    let tall = el.offsetHeight;
    // The keyboard comes and goes with the page that has a field: the others stand where they would without it.
    const floor = innerHeight - Math.max(safe, keysBefore) - EDGE;
    const at = host.touch;
    const near = spot ?? { left: at.x, right: at.x, top: at.y, bottom: at.y };
    const under = near.bottom + GAP;
    let top = under;
    if (c.input) {
      const covered = byFinger && !document.documentElement.classList.contains("keys") ? Math.max(keyboardTall, keys) : keys;
      const beside = () => Math.min(above ? near.top - GAP - tall : under, room(tall, covered));
      top = beside();
      // It covers its row, or the keyboard does: it then says the name itself.
      const hides = (top < near.bottom && top + tall > near.top) || near.bottom > innerHeight - covered;
      if (scene.title && host.kind !== "point" && (!spot || hides)) {
        list.prepend(nameLine(scene.title));
        tall = el.offsetHeight;
        top = beside();
        stage.classList.add("pm-plugged");
      }
    } else if (host.kind === "point") {
      top = Math.max(EDGE, Math.min(at.y, floor - tall));
    } else if (!spot?.small) {
      /** @param {number} low @param {number} high */
      const fit = (low, high) =>
        low + tall <= floor ? { top: low, over: false } : high - tall >= EDGE ? { top: high - tall, over: true } : null;
      // Beside the finger when what was pressed is taller than the screen.
      const best = fit(under, near.top - GAP) ?? fit(at.y + 28, at.y - 28) ?? { top: EDGE, over: false };
      top = best.top;
      above = best.over;
      if (above && c.turns) list.append(...[...list.children].reverse());
    }
    if (!c.input && !c.of) rootWide = w;
    if (!c.input && top + tall > floor) {
      el.style.maxHeight = `${floor - top}px`;
      el.classList.add("pm-scrolls");
    }
    const middle = spot && host.kind !== "row" ? (spot.left + spot.right) / 2 : at.x;
    const leftward = host.kind === "point" ? at.x + w > innerWidth - EDGE : middle > innerWidth / 2;
    const left = clamp(leftward ? near.right - w : near.left, Math.min(EDGE, near.left), innerWidth - EDGE - w);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    const x = spot?.small ? middle - left : clamp(at.x - left, 0, w);
    const y = spot?.small ? (spot.top + spot.bottom) / 2 - top : above ? tall : 0;
    c.hang = `${x}px ${y}px`;
    el.style.transformOrigin = c.hang;
  }
  /** Another card in this one's place: the same box takes its size, and what is in it changes. @param {() => Card} build */
  function turn(build) {
    const old = card;
    const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = old.el;
    glow(null);
    unfolded = null;
    stage.classList.remove("pm-plugged");
    old.input?.blur();
    card = build();
    const { el, list, input } = card;
    old.el.remove();
    if (input) input.focus({ preventScroll: true });
    else if (old.input) typing?.focus({ preventScroll: true });
    if (still) return;
    const px = (/** @type {number} */ n) => `${n}px`;
    const size = { width: px(el.offsetWidth), height: px(el.offsetHeight), overflow: "hidden" };
    list.style.width = px(list.offsetWidth); // its words don't wrap anew on the way
    const from = { left: px(left), top: px(top), width: px(width), height: px(height), overflow: "hidden" };
    el.animate([from, size], { duration: TURN_MS, easing: "cubic-bezier(0.3, 0.7, 0.2, 1)" }).onfinish = () => (list.style.width = "");
    list.animate([{ opacity: 0 }, { opacity: 0, offset: 0.3 }, { opacity: 1 }], { duration: TURN_MS });
    const gone = old.list;
    gone.inert = true;
    gone.classList.add("pm-gone");
    gone.style.width = px(width);
    el.append(gone);
    gone.animate([{ opacity: 1 }, { opacity: 0 }], { duration: TURN_MS / 2, fill: "forwards" }).onfinish = () => gone.remove();
  }
  function close() {
    if (closing) return;
    closing = true;
    if (keysOf === ownKeys) keysOf = null;
    dropPress();
    letKey();
    clearTimeout(toldTimer);
    card.input?.blur();
    stage.classList.remove("pm-on");
    shrink(card.el, spot?.small ? 0.5 : 0.85, still);
    setTimeout(() => {
      stage.remove();
      if (pressed) pressed.style.webkitUserSelect = selectable;
      setTimeout(() => ears.abort(), down ? 1500 : 0); // a finger still down has its touchend to come
    }, OUT_MS + 10);
    host.closed();
  }
  /** @param {(() => void) | undefined} run */
  const done = (run) => () => (close(), run?.());

  // --- what is in them ---
  /** @param {{ name: string, repo: string }} title */
  const nameLine = (title) => h("p", "pm-name", title.name, h("i", "", title.repo));
  /** @param {Settings} m */
  const settingsNow = (m) => [m.models, m.efforts].flatMap((all) => all.find((o) => o.on)?.label ?? []).join(" · ");
  /** @param {Action} a @param {Choice[]} choices @param {Cell[]} cells */
  function choiceRow(a, choices, cells) {
    const box = h("div", "pm-chips");
    const el = h(
      "div",
      "pm-row",
      a.hold && h("span", "pm-fill"),
      icon(a.id),
      h("span", "pm-label", a.label),
      icon("more", "pm-more"),
      letter(a.key),
      h("span", "pm-why"),
      box,
    );
    el.dataset.item = a.id;
    el.setAttribute("role", "menuitem");
    const open = () => el.classList.contains("pm-open");
    for (const o of choices) {
      const chip = button("pm-chip", o.short);
      chip.setAttribute("aria-label", o.label);
      box.append(chip);
      cells.push({ el: chip, off: () => !open(), hold: a.hold, says: el, word: a.label.toLowerCase(), run: done(o.run) });
    }
    cells.push({ el, key: a.key, opens: true, off: open, run: () => unfold(el) });
    return el;
  }
  /** @param {Action} a @param {Cell[]} cells */
  function actionRow(a, cells) {
    if (a.choices) return choiceRow(a, a.choices, cells);
    const { asks, settings } = a;
    const opens = asks || settings;
    const hold = !!a.hold && !opens;
    const value = settings && settingsTouched ? settingsNow(settings) : a.value;
    const el = button(
      `pm-row${hold ? " pm-named" : ""}`,
      hold && h("span", "pm-fill"),
      icon(a.id),
      h("span", "pm-label", a.label),
      value && h("span", `pm-value${a.id === "work" ? " pm-running" : ""}`, value),
      opens && icon("more", "pm-more"),
      hold && h("span", "pm-hold", "Hold"),
      letter(a.key),
      hold && h("span", "pm-why"),
    );
    el.dataset.item = a.id;
    const run = asks ? () => turn(() => askCard(a, asks)) : settings ? () => turn(() => settingsCard(a, settings)) : done(a.run);
    cells.push({ el, key: a.key, into: !!opens, hold, run });
    return el;
  }
  /** From a page to what it came out of. */
  function back() {
    direct = "";
    turn(rootCard);
  }
  function rootCard() {
    /** @type {Cell[]} */
    const cells = [];
    /** @type {Node[]} */
    const kids = [];
    if (scene.title && !spot && host.kind !== "point") kids.push(nameLine(scene.title));
    // What acts on the session, or is safe, comes first, the rest after a line.
    const second = (/** @type {Action} */ a) =>
      host.kind === "bubble" ? !!a.hold : !["restore", "archive", "snooze", "block", "fork"].includes(a.id);
    scene.actions.forEach((a, i) => {
      const before = scene.actions[i - 1];
      if (before && second(a) && !second(before)) kids.push(h("hr", "pm-rule"));
      kids.push(actionRow(a, cells));
    });
    const note = scene.note ? h("p", "pm-note", scene.note) : undefined;
    if (note) kids.push(note);
    return put("", cells, kids, { note, turns: !!spot && byFinger, label: scene.title?.name ?? "Actions" });
  }
  function firstCard() {
    if (scene.prs) return prCard(scene.prs);
    if (scene.pick) return pickCard(scene.pick);
    const a = scene.actions.find((x) => x.id === scene.page);
    return a?.asks ? askCard(a, a.asks) : a?.settings ? settingsCard(a, a.settings) : rootCard();
  }
  /** @param {string} label @param {string} value */
  const optionRow = (label, value) =>
    button("pm-row", icon("check", "pm-check"), h("span", "pm-label", label), value && h("span", "pm-value", value));
  /** @param {NonNullable<Scene["pick"]>} pick */
  function pickCard({ label, options }) {
    const cells = options().map((o) => {
      const el = optionRow(o.label, o.value);
      el.classList.toggle("pm-current", o.on);
      return { el, now: () => o.on, run: done(o.run) };
    });
    return put(
      "",
      cells,
      cells.map((c) => c.el),
      { label },
    );
  }
  /** The answer that brings the rest can come once it is open. @param {NonNullable<Scene["pick"]>} pick */
  function follow({ options, changed }) {
    let drawn = JSON.stringify(options());
    const stop = changed(() => {
      const now = JSON.stringify(options());
      if (closing || now === drawn) return;
      drawn = now;
      const shown = !!lit;
      if (press) letGo(press);
      if (press) press.cell = press.start = null;
      const old = card;
      card = firstCard();
      old.el.remove();
      if (shown) standIn();
    });
    ears.signal.addEventListener("abort", stop);
  }
  /** @param {PullRequest[]} prs */
  function prCard(prs) {
    /** @type {Cell[]} */
    const cells = [];
    /** @type {Node[]} */
    const kids = [];
    const span = (/** @type {string} */ cls, /** @type {(string | Node | false | undefined)[]} */ ...inner) => h("span", cls, ...inner);
    const lines = (/** @type {number} */ n) => n.toLocaleString("en-US");
    prs.forEach((p, i) => {
      const key = i < 9 ? String(i + 1) : "";
      const merged = p.tone === "merged";
      if (merged && i > 0 && prs[i - 1]?.tone !== "merged") kids.push(h("p", "pm-name pm-merged", "Merged"));
      const size = p.size && span("", span("cadd", `+${lines(p.size.add)}`), " ", span("cdel", `−${lines(p.size.del)}`));
      const inner = merged
        ? [span("pm-label pr-line", p.title), span("pm-value", p.ref)]
        : [span("pm-label", span("pr-title", p.title), span("pr-meta", span("", p.ref), size, !!p.state && span("", p.state)))];
      const el = button(
        `pm-row ${merged ? "pm-landed" : "pm-pr"} ${p.tone}`,
        icon("pr"),
        ...inner,
        merged ? h("kbd", "", key) : letter(key),
      );
      cells.push({ el, key, run: done(p.run) });
      kids.push(el);
    });
    return put("pm-wide", cells, kids, { label: "Pull requests" });
  }
  /** @param {Action} a @param {(text: string) => void} asks */
  function askCard(a, asks) {
    const input = h("input", "pm-input");
    Object.assign(input, { type: "text", placeholder: "who or what?", autocomplete: "off", enterKeyHint: "done", value: draft });
    input.setAttribute("autocapitalize", "none");
    input.setAttribute("aria-label", "Waiting on");
    const out = button("pm-row pm-back", icon("back"));
    out.setAttribute("aria-label", "Back");
    const line = h("div", "pm-line", out, h("span", "", "Waiting on"), input);
    const go = button(
      "pm-row pm-go",
      a.hold && h("span", "pm-fill"),
      h("span", "pm-label", a.hold ? `Hold to ${a.label.toLowerCase()}` : a.label),
      h("span", "pm-why"),
    );
    /** @type {Cell} */
    const cell = { el: go, plain: true, hold: a.hold, run: done(() => asks(input.value)) };
    const typed = () => {
      draft = input.value;
      go.classList.toggle("pm-ready", !!draft.trim());
    };
    typed();
    input.addEventListener("input", typed);
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      if (!draft.trim()) return; // without a reason, only the button does it
      if (a.hold) tell(cell);
      else cell.run();
    });
    const words = { el: line, plain: true, run: () => input.focus({ preventScroll: true }) };
    const cells = [cell, { el: out, plain: true, run: back }, words];
    return put("pm-block", cells, [line, go], { input, label: a.label, of: a.id });
  }
  /** @param {Action} a @param {Settings} m */
  function settingsCard(a, m) {
    const head = button("pm-row pm-head", icon("back"), h("span", "pm-label", a.label));
    const thumb = h("div", "pm-thumb");
    const efforts = h("div", "pm-efforts", thumb);
    const hint = h("kbd", "", "E");
    const scale = h("div", "pm-scale", efforts, hint);
    thumb.style.width = `calc((100% - 4px) / ${m.efforts.length})`;
    /** @param {Setting[]} all @param {Setting} o @returns {() => void} */
    const pick = (all, o) => () => {
      if (!o.on) {
        for (const other of all) other.on = other === o;
        settingsTouched = true;
        o.run();
      }
      show(null);
    };
    /** @type {(Cell & { now: () => boolean })[]} */
    const models = m.models.map((o, i) => {
      const key = String(i + 1);
      const el = optionRow(o.label, "");
      el.append(h("kbd", "", key));
      return { el, key, now: () => o.on, run: pick(m.models, o) };
    });
    /** @type {(Cell & { now: () => boolean })[]} */
    const steps = m.efforts.map((o) => {
      const el = button("pm-effort", o.label);
      return { el, key: "e", around: scale, step: true, now: () => o.on, run: pick(m.efforts, o) };
    });
    efforts.append(...steps.map((c) => c.el));
    /** The effort's thumb follows a finger that slides, and goes back if it leaves. @param {Cell | null} cell */
    const show = (cell) => {
      for (const c of models) c.el.classList.toggle("pm-current", c.now());
      const at = cell?.step ? steps.findIndex((c) => c === cell) : steps.findIndex((c) => c.now());
      steps.forEach((c, i) => {
        c.el.classList.toggle("pm-current", c.now());
        c.el.classList.toggle("pm-on", i === at);
      });
      thumb.style.opacity = at < 0 ? "0" : "1"; // Claude hasn't said which it runs on
      thumb.style.transform = `translateX(${Math.max(0, at) * 100}%)`;
      hint.textContent = cell?.step && !cell.now?.() ? "↵" : "E"; // moved to, and not picked yet
    };
    show(null);
    const kids = [head, ...models.map((c) => c.el), scale, h("p", "pm-note", m.about)];
    return put("pm-models", [{ el: head, aside: true, run: back }, ...models, ...steps], kids, { show, label: a.label, of: a.id });
  }

  // --- what they say back ---
  /** @param {HTMLElement} row */
  function unfold(row) {
    fold();
    unfolded = row;
    row.classList.add("pm-open");
  }
  function fold() {
    unfolded?.classList.remove("pm-open");
    unfolded = null;
  }
  /** @param {Cell} cell */
  function tell(cell) {
    quiet();
    told = cell.says ?? cell.el;
    const holdWhy = scene.holdWhy ?? "";
    const why = cell.word ? `Hold to ${cell.word}. ${holdWhy}`.trim() : holdWhy;
    told.querySelector(".pm-why")?.replaceChildren(why);
    told.classList.add("pm-warned");
    if (why) told.classList.add("pm-told");
    card.note?.classList.add("pm-lit");
    toldTimer = setTimeout(quiet, TOLD_MS);
  }
  function quiet() {
    clearTimeout(toldTimer);
    told?.classList.remove("pm-told", "pm-warned");
    card.note?.classList.remove("pm-lit");
    told = null;
  }
  /** @param {Cell | null} cell */
  function glow(cell) {
    const g = card.glow;
    lit = cell;
    if (!cell || cell.plain) return g.classList.remove("pm-shown");
    const b = boxOf(cell.around ?? cell.el, card.el);
    const jump = !g.classList.contains("pm-shown");
    if (jump) g.style.transition = "none";
    g.style.width = `${b.w}px`;
    g.style.height = `${b.h}px`;
    g.style.transform = `translate(${b.x}px, ${b.y}px)`;
    if (jump) void g.offsetWidth;
    g.style.transition = "";
    g.classList.add("pm-shown");
  }

  // --- the finger and the mouse ---
  /** @param {Point} p @param {number} [by] */
  function inside({ x, y }, by = 0) {
    const { offsetLeft: l, offsetTop: t, offsetWidth: w, offsetHeight: tall } = card.el;
    return x >= l - by && x <= l + w + by && y >= t - by && y <= t + tall + by;
  }
  const onSpot = (/** @type {Point} */ { x, y }) => !!spot && x >= spot.left && x <= spot.right && y >= spot.top && y <= spot.bottom;
  /** @param {Point} p @param {number} reach @returns {Cell | null} */
  function hit(p, reach) {
    const { el, cells } = card;
    const x = p.x - el.offsetLeft;
    const y = p.y - el.offsetTop;
    if (x < -reach || x > el.offsetWidth + reach || y < 0 || y > el.offsetHeight) return null;
    const cx = clamp(x, 8, el.offsetWidth - 8);
    const cy = y + el.scrollTop;
    const at = cells.find((c) => {
      if (c.off?.()) return false;
      const b = boxOf(c.el, el);
      return cx >= b.x && cx < b.x + b.w && cy >= b.y && cy < b.y + b.h;
    });
    return at ?? null;
  }
  /** The mouse over it, nothing pressed. @param {Point} p */
  function hover(p) {
    const moved = rested && (p.x !== rested.x || p.y !== rested.y);
    rested = p;
    if (!moved) return;
    const cell = hit(p, 0);
    if (cell === lit || (!cell && !hovering)) return; // beside the menu it leaves the keys' highlight alone
    hovering = !!cell;
    glow(cell);
    card.show?.(cell);
  }
  /** What the finger may choose here: once the menu stands, only the row it came down on, or another step of its scale. @param {Press} p @param {Point} at */
  function under(p, at) {
    const cell = hit(at, p.opening ? REACH : 0);
    return p.opening || cell === p.start || (cell?.step && p.start?.step) ? cell : null;
  }
  /** @param {Press} p @param {Cell | null} cell */
  function aim(p, cell) {
    if (cell === p.cell) return;
    letGo(p);
    p.cell = cell;
    glow(cell);
    card.show?.(cell);
    if (!cell) return;
    cell.el.classList.add("pm-down");
    if (cell.hold) {
      p.since = performance.now();
      fillOf(cell).classList.add("pm-holding");
      p.timer = setTimeout(() => {
        press = null;
        ended = true;
        cell.run();
      }, HOLD_MS);
    } else if (cell.opens)
      p.timer = setTimeout(() => {
        letGo(p);
        glow(null);
        unfold(cell.el);
        // The finger rests on a choice it hasn't chosen: it has to move first.
        Object.assign(p, { cell: null, asleep: true, from: last });
      }, DWELL_MS);
  }
  /** What fills: the whole row of a choice, which the finger doesn't cover. @param {Cell} cell */
  const fillOf = (cell) => (cell.says?.querySelector(":scope > .pm-fill") ? cell.says : cell.el);
  /** @param {Press} p */
  function letGo(p) {
    clearTimeout(p.timer);
    if (!p.cell) return;
    p.cell.el.classList.remove("pm-down");
    fillOf(p.cell).classList.remove("pm-holding");
  }
  function dropPress() {
    if (!press) return;
    letGo(press);
    press = null;
    card.el.classList.remove("pm-away");
  }
  /** Nothing is chosen any more. */
  function calm() {
    dropPress();
    glow(null);
    card.show?.(null);
  }
  /** @param {Press} p @param {Point} at */
  function slide(p, at) {
    last = at;
    if (p.asleep && Math.hypot(at.x - p.from.x, at.y - p.from.y) < WAKE) return;
    p.asleep = false;
    if (p.out) return;
    const cell = under(p, at);
    aim(p, cell);
    card.el.classList.toggle("pm-away", p.opening && !cell && !inside(at, 36) && !onSpot(at));
  }
  /** @param {Press} p @param {Point} at */
  function lift(p, at) {
    if (!p.asleep && !p.out) aim(p, under(p, at));
    const { cell, asleep, out, opening } = p;
    const held = performance.now() - p.since;
    dropPress();
    const dragged = opening && host.by === "mouse";
    if (asleep || (dragged && performance.now() - opened < CLICK_MS)) return;
    if (!cell) {
      calm();
      if ((out || opening) && !inside(at) && !(opening && onSpot(at))) close();
    } else if (!cell.hold) {
      due = cell.run;
      byClick = !opening;
      if (dragged) flush();
      else setTimeout(flush, 120); // for a finger that slid: no click follows it
    } else if (held >= HOLD_MS) cell.run();
    else {
      glow(null);
      tell(cell);
    }
  }
  function flush() {
    const run = due;
    due = null;
    if (!run || closing) return;
    run();
    if (!closing) glow(null);
  }

  // --- the keys ---
  /** What the arrows move over: the times of Snooze, and the steps of a scale, stand in one line. */
  function lines() {
    /** @type {Map<number, Cell[]>} */
    const at = new Map();
    for (const c of card.cells) {
      if (c.aside || c.off?.()) continue;
      const { y } = boxOf(c.el, card.el);
      at.set(y, [...(at.get(y) ?? []), c]);
    }
    return [...at].sort(([a], [b]) => a - b).map(([, line]) => line);
  }
  /** The current one, else the first. @param {Cell[]} cells */
  const best = (cells) => cells.find((c) => c.now?.()) ?? cells[0];
  /** @param {Cell | undefined} cell */
  function stand(cell) {
    if (!cell) return;
    if (unfolded && cell.says !== unfolded) fold();
    glow(cell);
    card.show?.(cell);
    if (card.el.classList.contains("pm-scrolls")) cell.el.scrollIntoView({ block: "nearest" });
  }
  /** On the row of an action, or in what it has just opened. @param {string} id */
  const standAt = (id) => stand(card.cells.find((c) => c.el.dataset.item === id));
  const standIn = () => stand(unfolded ? card.cells.find((c) => c.says === unfolded) : card.input ? undefined : best(lines().flat()));
  /** @param {Cell} cell @param {KeyboardEvent} e */
  function pressBy(cell, e) {
    if (cell.hold) return holdBy(cell, e);
    cell.run();
    if (cell.now) close();
    else if (!closing && (cell.opens || cell.into)) standIn();
  }
  /** With ⌘ down a Mac never reports the release of a letter, so that one only says what to do. @param {Cell} cell @param {KeyboardEvent} e */
  function holdBy(cell, e) {
    if (!e.metaKey) return holdKey(cell, e.code);
    stand(cell);
    tell(cell);
  }
  /** @param {Cell} cell @param {string} code the key, whose release ends it */
  function holdKey(cell, code) {
    letKey();
    stand(cell);
    fillOf(cell).classList.add("pm-holding");
    const timer = setTimeout(() => {
      letKey();
      cell.run();
    }, HOLD_MS);
    keyed = { cell, code, since: performance.now(), timer };
  }
  function letKey() {
    if (!keyed) return;
    clearTimeout(keyed.timer);
    fillOf(keyed.cell).classList.remove("pm-holding");
    keyed = null;
  }
  /** Out of what is open in it, else of the menu. */
  function leave() {
    const page = unfolded?.dataset.item ?? card.of;
    if (!page || page === direct) return close();
    if (unfolded) fold();
    else back();
    standAt(page);
  }
  /** @param {KeyboardEvent} e @returns {boolean} */
  function key(e) {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const letters = !card.input || e.ctrlKey;
    /** @param {string} name @param {string} vim */
    const is = (name, vim) => k === name || (letters && k === vim);
    const left = letters && is("ArrowLeft", "h");
    const right = letters && is("ArrowRight", "l");
    quiet();
    if (k === "Escape") return (leave(), true);
    if (card.input) {
      const go = card.cells[0];
      if (left && card.of !== direct) leave();
      else if (k === "Enter" && go && draft.trim()) pressBy(go, e); // without a reason, only the button does it
      return left || k === "Enter";
    }
    const all = lines();
    const at = all.findIndex((line) => !!lit && line.includes(lit));
    const line = all[at] ?? [];
    const step = is("ArrowDown", "j") ? 1 : is("ArrowUp", "k") ? -1 : 0;
    if (step) {
      const next = clamp(at < 0 && step < 0 ? all.length - 1 : at + step, 0, all.length - 1);
      if (next !== at) stand(best(all[next] ?? []));
    } else if (left || right) {
      const beside = lit && line[line.indexOf(lit) + (right ? 1 : -1)];
      const page = unfolded?.dataset.item ?? card.of;
      if (beside) stand(beside);
      else if (left && page && page !== direct && !lit?.step) leave();
      else if (right && (lit?.opens || lit?.into)) pressBy(lit, e);
    } else if (k === "Enter" || k === " ") {
      if (lit) pressBy(lit, e);
    } else if (!e.ctrlKey) {
      const cell = best(card.cells.filter((c) => c.key === k && !c.off?.()));
      if (cell?.step) {
        // Each press goes on to the next, round to the first. None is picked on the way: Enter does that.
        const steps = card.cells.filter((c) => c.step);
        stand(steps[(steps.indexOf(lit?.step ? lit : cell) + 1) % steps.length]);
      } else if (cell) pressBy(cell, e);
    }
    return true;
  }
  const ownKeys = {
    key,
    has: (/** @type {string} */ letter) => !card.input && card.cells.some((c) => c.key === letter),
    hold: (/** @type {KeyboardEvent} */ e) => {
      if (lit?.hold) holdBy(lit, e);
    },
  };
  keysOf = ownKeys;

  /** @template {keyof DocumentEventMap} K @param {K} type @param {(e: DocumentEventMap[K]) => void} fn */
  const hear = (type, fn) => document.addEventListener(type, fn, { capture: true, passive: false, signal: ears.signal });
  const at = (/** @type {{ clientX: number, clientY: number }} */ p) => ({ x: p.clientX, y: p.clientY });
  /** @param {PointerEvent} e */
  const ours = (e) => (press && !closing && (press.id ?? e.pointerId) === e.pointerId ? press : null);
  hear("pointerdown", (e) => {
    if (closing || !(e.target instanceof Element) || !stage.contains(e.target)) return;
    down = true;
    ended = false;
    if (e.target.closest(".pm-input")) return;
    flush();
    if (closing) return;
    dropPress();
    quiet();
    last = at(e);
    const out = !inside(last);
    const start = out ? null : hit(last, 0);
    press = { id: e.pointerId, cell: null, start, opening: false, asleep: false, out, byTouch: false, from: last, since: 0, timer: 0 };
    if (out) return;
    if (unfolded && start?.says !== unfolded) fold();
    aim(press, start);
  });
  hear("pointermove", (e) => {
    const p = ours(e);
    if (!p) return void (e.pointerType === "mouse" && !press && !closing && hover(at(e)));
    p.id = e.pointerId;
    slide(p, at(e));
  });
  hear("pointerup", (e) => {
    down = false;
    const p = ours(e);
    if (!p) return;
    ended = true;
    lift(p, at(e));
  });
  hear("pointercancel", (e) => {
    const p = ours(e);
    if (p?.opening)
      p.byTouch = true; // iOS took the long press for a scroll: its touches still come
    else if (p) calm();
  });
  hear("touchmove", (e) => {
    if (!stage.isConnected) return;
    e.stopPropagation(); // a page or a row under the menu would follow the finger
    if (e.cancelable && !(e.target instanceof Element && e.target.closest(".pm-scrolls, .pm-input"))) e.preventDefault();
    const p = e.touches[0];
    if (p && press?.byTouch && !closing) slide(press, at(p));
  });
  hear("touchend", (e) => {
    down = false;
    const p = e.changedTouches[0];
    if (p && press?.byTouch && !closing) {
      ended = true;
      lift(press, at(p));
    }
    if (ended && due && byClick) return void (ended = false);
    if (ended && e.cancelable) e.preventDefault();
    ended = false;
    flush();
  });
  hear("touchcancel", () => {
    down = false;
    ended = false;
    if (press && !closing) calm();
  });
  hear("click", (e) => {
    if (due) return flush();
    if (closing || e.detail !== 0 || !(e.target instanceof Node) || !stage.contains(e.target)) return; // 0: a screen reader's press
    const { target } = e;
    const cell = card.cells.find((c) => !c.off?.() && c.el.contains(target));
    if (cell?.hold) tell(cell);
    else cell?.run();
  });
  hear("keyup", (e) => {
    if (e.code !== keyed?.code) return;
    const { cell, since } = keyed;
    letKey();
    if (performance.now() - since >= HOLD_MS) cell.run();
    else tell(cell);
  });
  addEventListener("blur", letKey, { signal: ears.signal });
  // A button pressed would take the cursor out of the field, and on an iPhone its keyboard with it.
  hear("mousedown", (e) => {
    if ((!byFinger || typing) && e.target instanceof Element && stage.contains(e.target) && !e.target.closest(".pm-input"))
      e.preventDefault();
  });
  stage.addEventListener("contextmenu", (e) => e.preventDefault());
  document.addEventListener(
    "keyboard", // index.html: the height left above it
    (e) => {
      keys = e instanceof CustomEvent && typeof e.detail === "number" ? innerHeight - e.detail : 0;
      if (keys && card.input) keyboardTall = keys;
      const most = room(card.el.offsetHeight, keys);
      if (card.input && !closing && card.el.offsetTop > most) card.el.style.top = `${most}px`;
    },
    { signal: ears.signal },
  );

  // iOS goes on to select the text under a long press.
  const pressed = host.pressed instanceof HTMLElement ? host.pressed : null;
  const selectable = pressed?.style.webkitUserSelect ?? "";
  if (pressed) pressed.style.webkitUserSelect = "none";
  document.body.append(stage);
  let card = firstCard();
  const choosing = card.cells.find((c) => c.opens && c.el.dataset.item === direct);
  if (choosing) unfold(choosing.el);
  void stage.offsetWidth;
  stage.classList.add("pm-on");
  grow(card.el, spot?.small ? 0.8 : 0.85, still);
  card.input?.focus({ preventScroll: true });
  if (scene.pick) follow(scene.pick);
  if (host.stand) standAt(host.stand);
  else if (host.by === "key" && (direct || scene.prs || scene.pick)) standIn();
  if (host.down)
    press = {
      id: null,
      cell: null,
      start: null,
      opening: true,
      asleep: true,
      out: false,
      byTouch: false,
      from: host.touch,
      since: 0,
      timer: 0,
    };
  return close;
}
