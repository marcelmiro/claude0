/** The menu a "/" in the composer opens: Claude's commands and skills, filtered as the token is typed. */
import { useEffect, useRef, useState } from "preact/hooks";
import { html } from "./markup.js";
import { openMenu, openSession } from "./state.js";
import { bridgeJson } from "./bridge-json.js";
import { traceCatch } from "./trace.js";

/** @typedef {import("../../types").SlashCommand} SlashCommand */

/**
 * @param {string | null} sid
 * @param {import("./composer.js").ComposerBox} box
 * @param {(name: string) => void} insert puts a skill at the draft's front
 */
export function useSlashMenu(sid, box, insert) {
  const [, setDraws] = useState(0);
  const redraw = () => setDraws((n) => (n + 1) & 0xffff);
  // In a ref, not state: the composer's native listeners, bound once per textarea, would read stale values.
  // `front`: opened from "All skills", so a pick goes to the draft's front.
  /** @type {{ open: boolean, filtered: SlashCommand[], active: number, front: boolean }} */
  const closed = { open: false, filtered: [], active: 0, front: false };
  const menu = useRef(closed);
  // By session id. The request, not its answer: with one per keystroke, a late answer would move the highlighted row back to the top.
  const cache = useRef(/** @type {Map<string, Promise<SlashCommand[]>>} */ (new Map()));
  function close() {
    if (!menu.current.open) return;
    menu.current.open = false;
    redraw();
  }
  /** @param {string} id @returns {Promise<SlashCommand[]>} */
  async function ask(id) {
    try {
      const r = await fetch(`/sessions/${encodeURIComponent(id)}/skills`);
      /** @type {SlashCommand[]} */
      const data = r.ok ? await bridgeJson(r) : [];
      return Array.isArray(data) ? data : [];
    } catch (err) {
      traceCatch(err);
      cache.current.delete(id); // so the next keystroke asks again
      return [];
    }
  }
  /** @param {string} id */
  function load(id) {
    const list = cache.current.get(id) ?? ask(id);
    cache.current.set(id, list);
    return list;
  }
  /** @param {HTMLTextAreaElement} el */
  async function match(el) {
    const m = el.value.match(/(?:^|\s)\/(\S*)$/);
    if (!m || !sid) return close();
    const items = await load(sid);
    const m2 = el.value.match(/(?:^|\s)\/(\S*)$/); // the value may have changed during the await
    if (!m2) return close();
    const token = (m2[1] ?? "").toLowerCase();
    const filtered = items.filter((c) => c.name.toLowerCase().includes(token));
    menu.current = { open: filtered.length > 0, filtered, active: 0, front: false };
    redraw();
  }
  /** @param {SlashCommand | undefined} cmd */
  function select(cmd) {
    const el = box.el();
    if (!el || !cmd) return;
    // These two open the native sheet instead of being sent as text.
    if (cmd.name === "model" || cmd.name === "effort") {
      if (!menu.current.front) el.value = el.value.replace(/\/\S*$/, ""); // All skills: no typed token
      box.changed();
      menu.current.open = false;
      openMenu(openSession(), { page: "model" });
      redraw();
      return;
    }
    if (menu.current.front) return insert("/" + cmd.name);
    el.value = el.value.replace(/\/\S*$/, "/" + cmd.name + " "); // the trailing space closes Claude's own "/" menu in the pane
    box.changed();
    el.focus({ preventScroll: true });
    menu.current.open = false;
    redraw();
  }
  async function openAll() {
    if (!sid) return;
    const items = await load(sid);
    menu.current = { open: items.length > 0, filtered: items, active: 0, front: true };
    redraw();
  }
  // An All skills menu has no typed token to delete, and touch devices have no Escape.
  useEffect(() => {
    if (!menu.current.open) return;
    const onDown = (/** @type {PointerEvent} */ e) =>
      !(e.target instanceof Element && e.target.closest(".slash-menu, .composer textarea")) && close();
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [menu.current.open]);
  /** True when the menu took the key. @param {KeyboardEvent} e */
  function onKeyDown(e) {
    const s = menu.current;
    if (!s.open || !s.filtered.length) return false;
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "j")) s.active = Math.min(s.active + 1, s.filtered.length - 1);
    else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "k")) s.active = Math.max(s.active - 1, 0);
    else if (e.key !== "Escape") return false;
    e.preventDefault();
    if (e.key === "Escape") close();
    else {
      redraw();
      requestAnimationFrame(() => document.querySelector(".slash-item.active")?.scrollIntoView({ block: "nearest" }));
    }
    return true;
  }
  /** A mouse that moved, not a list that came up under it. @param {PointerEvent} e @param {number} i */
  function over(e, i) {
    if (e.pointerType !== "mouse" || !(e.movementX || e.movementY) || menu.current.active === i) return;
    menu.current.active = i;
    redraw();
  }
  /** Return picks the active row. False when no menu is open. */
  function pick() {
    const s = menu.current;
    if (!s.open || !s.filtered.length) return false;
    select(s.filtered[s.active]);
    return true;
  }
  const view = () =>
    menu.current.open &&
    html`<div class="slash-menu">
        ${menu.current.filtered.map(
          (c, i) => html`<div
            class=${"slash-item" + (i === menu.current.active ? " active" : "")}
            key=${c.source + ":" + c.name}
            onPointerMove=${(/** @type {PointerEvent} */ e) => over(e, i)}
            onClick=${() => select(c)}
          >
            <span class="slash-name">/${c.name}</span>
            ${c.description && html`<span class="slash-desc">${c.description}</span>`}
          </div>`,
        )}
      </div>`;
  return { close, match, openAll, onKeyDown, pick, view };
}
