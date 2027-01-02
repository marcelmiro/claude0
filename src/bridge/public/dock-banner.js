/** The banner above the message box: what a message to an archived session would run into. */
import { html } from "./markup.js";

/** @param {{ session: import("../../types").SessionRow | null, archived: boolean, missing: string | null }} props `missing`: shown when the session itself is gone */
export function DockBanner({ session, archived, missing }) {
  const { restorable } = (archived && session) || {};
  if (restorable === "no") return html`<div class="docknote">Its folder is gone, so it can only be read.</div>`;
  return html`
    ${restorable === "relocated" && html`<div class="docknote">Its worktree is gone. Claude continues in ${session?.repo}.</div>`}
    ${missing && html`<div class="docknote">${missing}</div>`}
  `;
}
