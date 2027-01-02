// What can be done to a session and to a message, by finger, mouse or
// keyboard. press-menu.js draws it, where it was asked for.
import { effect, untracked } from "@preact/signals";
import { MODEL_OPTS } from "/models.js";
import {
  openSession,
  filesView,
  menuStep,
  menuText,
  openMenu,
  selectedId,
  sessionMenu,
  sessions,
  showAgents,
  transcript,
} from "./state.js";
import { archiveSession, blockSession, configured, forkSession, rewind, setConfig, snoozeSession, canPutBack, putBack } from "./actions.js";
import { backgroundWork, hasWork } from "./agents.js";
import { copyText } from "./clipboard.js";
import { notify } from "./feedback.js";
import { openLink } from "./links.js";
import { prList } from "./pr.js";
import { holdLit, openPressMenu } from "./press-menu.js";
import { openFind } from "./find.js";
import { isAway, listTitle, losesWork } from "./session-format.js";
import { stripAttachmentPrefix } from "/message-text.js";
import { configLabel, EFFORT_OPTS, SNOOZE_PRESETS } from "./sheets.js";
import { repoLabel } from "./rows.js";

/**
 * @typedef {import("../../types").SessionRow} SessionRow
 * @typedef {import("./press-menu.js").Action} Action
 * @typedef {import("./press-menu.js").Host} Host
 */

/** The last press, which the menu opens at. @type {Host["touch"] & Pick<Host, "by" | "down"> & { on: Element | null, right: boolean }} */
const press = { x: 0, y: 0, on: null, down: false, by: "mouse", right: false };
if (typeof document !== "undefined") {
  for (const type of /** @type {const} */ (["pointerup", "touchend", "touchcancel"]))
    document.addEventListener(type, () => (press.down = false), true);
  document.addEventListener("keydown", () => (press.by = "key"), true);
  document.addEventListener("contextmenu", (e) => (press.right = e.isTrusted), true);
  document.addEventListener(
    "pointerdown",
    (e) => {
      const on = e.target instanceof Element ? e.target : null;
      const by = e.pointerType === "touch" ? "finger" : "mouse";
      Object.assign(press, { x: e.clientX, y: e.clientY, on, down: true, by, right: false });
      // iOS goes on to select text under a long press, and the menu is there by then: it took the whole page.
      document.documentElement.classList.toggle("noselect", by === "finger" && !!on?.closest(".swipe"));
    },
    true,
  );
}
/** By keyboard, as if `el` had been pressed. @param {Element | null | undefined} el */
export function pressOn(el) {
  const r = el?.getBoundingClientRect();
  if (el && r) Object.assign(press, { x: r.left + r.width / 2, y: r.top + r.height / 2, on: el, down: false, by: "key", right: false });
}
/** @param {Host["kind"]} kind @param {Host["pressed"]} pressed @param {() => void} closed @returns {Host} */
const hostOf = (kind, pressed, closed) => ({
  by: press.by,
  kind: press.by === "mouse" && press.right ? "point" : kind,
  pressed,
  touch: { x: press.x, y: press.y },
  down: press.down && press.by !== "key",
  closed,
});

/** @type {Record<import("../../types").WakePreset, string>} */
const SNOOZE_WORDS = { "1h": "1 hour", "4h": "4 hours", tomorrow: "Tomorrow", "3d": "3 days", "7d": "7 days" };
/** What stops when it is archived, snoozed or blocked. @param {SessionRow} s */
const stopsWhat = (s) =>
  s.status === "running"
    ? "Claude is still working, and this stops it."
    : s.pending
      ? "Claude is waiting for your answer, and this closes it."
      : "Something still runs in the background, and this stops it.";
/** What was typed after "Waiting on …". @param {string} text */
const reasonOf = (text) => text.trim().replace(/^waiting (on|for)\s+/i, "");
const settingsOf = () => {
  const t = configured();
  return {
    models: MODEL_OPTS.map((o) => ({
      id: o.key,
      label: o.label,
      on: o.key === t?.model,
      run: () => void setConfig({ model: o.key }),
    })),
    efforts: EFFORT_OPTS.map((o) => ({ id: o.key, label: o.label, on: o.key === t?.effort, run: () => void setConfig({ effort: o.key }) })),
    about: ABOUT,
  };
};
const ABOUT = "New sessions get it too, except Ultra.\nA new model rereads the conversation.";

/** The likeliest first. @param {SessionRow} s @returns {Action[]} */
function actionsOf(s) {
  const here = selectedId.value === s.id;
  const section = s.inbox?.section;
  const inInbox = !!section && section !== "done";
  const bg = backgroundWork(here ? transcript.value : null);
  /** @param {(s: SessionRow) => boolean} stops @param {(s: SessionRow) => unknown} run */
  const guarded = (stops, run) => () => {
    const now = sessions.peek().find((x) => x.id === s.id) ?? s;
    // It started working while the menu was open: ask again, for a hold this time.
    if (!stops(s) && stops(now)) setTimeout(() => openMenu(now));
    else run(now);
  };
  /** @type {(Action | false)[]} */
  const all = [
    canPutBack(s) && { id: "restore", key: "u", label: "Restore", run: () => void putBack(s) },
    (section ? inInbox : s.status !== "archived") && {
      id: "archive",
      key: "e",
      label: "Archive",
      hold: losesWork(s),
      run: guarded(losesWork, archiveSession),
    },
    inInbox && {
      id: "snooze",
      key: "s",
      label: "Snooze",
      hold: losesWork(s),
      choices: SNOOZE_PRESETS.map(([id, short]) => ({
        id,
        short,
        label: SNOOZE_WORDS[id],
        run: guarded(losesWork, (x) => snoozeSession(x, id)),
      })),
    },
    inInbox && {
      id: "block",
      key: "b",
      label: "Block",
      hold: losesWork(s),
      was: s.inbox?.note,
      asks: (text) => guarded(losesWork, (x) => blockSession(x, reasonOf(text)))(),
    },
    { id: "fork", key: "f", label: "Fork", run: () => void forkSession(s) },
    here && { id: "find", keys: "⌘F", label: "Find", run: openFind },
    here && { id: "files", key: "g", label: "Changed files", run: () => (filesView.value = true) },
    here &&
      hasWork(bg) && {
        id: "work",
        key: "w",
        label: "Background work",
        value: bg.active > 0 ? `${bg.active} running` : "",
        run: () => (showAgents.value = true),
      },
    // Claude takes no command while it waits for an answer.
    here &&
      !!s.paneId &&
      !s.pending && { id: "model", key: "m", label: "Model and effort", value: configLabel(configured()), settings: settingsOf() },
    { id: "copy", key: "y", label: "Copy session ID", run: () => void copyText(s.id) },
  ];
  return all.flatMap((a) => a || []);
}

/** The page that is there, and not one on its way out. @param {string} selector */
const onPage = (selector) => document.querySelector(`.page:not([inert]) ${selector}`);
/** @param {SessionRow} s @param {() => void} closed */
function openSessionMenu(s, closed) {
  const { page, row } = menuStep.value;
  const itsRow = `[data-id="${CSS.escape(s.id)}"]`;
  const pressed = press.on?.closest(itsRow);
  const holdWhy = stopsWhat(s);
  if (page === "prs") {
    const prs = prList(s.id).map((p) => ({ ...p, run: () => openLink(p.url) }));
    return openPressMenu({ title: null, actions: [], prs }, hostOf("words", onPage(":is(.navitem.pr, .prb, button.prrow)"), closed));
  }
  const here = !pressed && selectedId.value === s.id;
  const title = here ? null : { name: listTitle(s), repo: repoLabel(s.repo) };
  const host = here ? hostOf("button", onPage(".morebtn"), closed) : hostOf("row", pressed ?? onPage(itsRow), closed);
  return openPressMenu({ title, actions: actionsOf(s), page, holdWhy }, { ...host, stand: row });
}

/** @param {NonNullable<typeof menuText.value>} m @param {() => void} closed */
function openMessage(m, closed) {
  const s = openSession();
  const status = s?.status;
  const mine = !m.assistant && !m.copyOnly;
  const busy = status === "running" || status === "waiting";
  const away = !s || isAway(s); // no Claude to take it back
  const was = mine && (m.upCount ?? 0) > 0;
  const can = was && !busy && !away;
  /** @param {import("../../types").RewindRequest["mode"]} mode */
  const to = (mode) => () => void rewind(m, mode);
  const note =
    m.note ?? (mine && busy ? "It can be edited once Claude has stopped." : was && away ? "Restore the session to edit from here." : "");
  /** @type {Action[]} */
  const actions = [
    ...(m.can ?? []).map((i) => ({ ...i, run: () => void i.run() })),
    ...(m.text
      ? [{ id: "copy", key: "y", label: "Copy", run: () => void copyText(m.assistant ? m.text : stripAttachmentPrefix(m.text)) }]
      : []),
    ...(can ? [{ id: "rewind", key: "e", label: "Edit from here", hold: true, run: to("conversation") }] : []),
    ...(can && m.canCode ? [{ id: "rewind-files", key: "f", label: "Edit, and undo file changes", hold: true, run: to("both") }] : []),
  ];
  return openPressMenu(
    { title: null, actions, note, holdWhy: can ? "It removes everything after this message." : "" },
    hostOf("bubble", press.on?.closest(".bubble"), closed),
  );
}

/** Shows `open`'s menu for as long as `asked` holds something. @template T @param {import("@preact/signals").Signal<T | null>} asked @param {(what: T, closed: () => void) => () => void} open */
const menuFor = (asked, open) =>
  effect(() => {
    const what = asked.value;
    if (!what) return;
    // Another one may have been asked for by the time this one closes.
    const closed = () => {
      if (asked.peek() === what) asked.value = null;
    };
    return untracked(() => open(what, closed));
  });
menuFor(sessionMenu, openSessionMenu);
menuFor(menuText, openMessage);

/** One of a list, at the button that was pressed for it. @param {Element | null} button @param {NonNullable<import("./press-menu.js").Scene["pick"]>} pick @param {() => void} closed */
export const openPicker = (button, pick, closed) => openPressMenu({ title: null, actions: [], pick }, hostOf("words", button, closed));
/** By keyboard. @param {SessionRow | null | undefined} s @param {Element | null | undefined} from what it opens at @param {{ page?: string, row?: string }} [at] */
export function openMenuFrom(s, from, at) {
  pressOn(from);
  openMenu(s, at);
}
/** What a letter does where its row isn't there. @type {Record<string, (s: SessionRow, from: Element | null) => unknown>} */
const WITHOUT = {
  e: (s, from) => canPutBack(s) && runLetter("u", s, from), // the same key undoes itself, as in the tmux sidebar
  s: (s, from) => openMenuFrom(s, from, { page: "snooze" }),
  w: () => notify("No background work in this session"),
  m: (s) => notify(s.pending ? "Claude can switch model once it has your answer" : "Claude isn’t running in this session"),
};
/**
 * A letter of a session's menu, without the menu: what has to be picked from or held opens it there.
 * @param {string} letter @param {SessionRow} s @param {Element | null} from what a menu opens at @param {KeyboardEvent} [e] what goes on holding it
 */
export function runLetter(letter, s, from, e) {
  const a = actionsOf(s).find((x) => x.key === letter);
  if (!a) return void WITHOUT[letter]?.(s, from);
  if (a.choices || a.asks || a.settings) return openMenuFrom(s, from, { page: a.id });
  if (!a.hold) return a.run?.();
  // A Mac never reports letting go of a letter while ⌘ is down, so from ⌘E it is E or Enter in the menu that is held.
  openMenuFrom(s, from, { row: a.id });
  if (e) holdLit(e);
}
/** What to do about a message, beside it. @param {HTMLElement} el @param {NonNullable<typeof menuText.value>} message */
export function askAbout(el, message) {
  press.on = el.querySelector(".bubble") ?? el;
  menuText.value = message;
}
/** A message's own menu, by keyboard. @param {HTMLElement} bubble */
export function openMessageMenu(bubble) {
  pressOn(bubble);
  bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
}
