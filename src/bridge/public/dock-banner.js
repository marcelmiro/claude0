/** The banner above the message box: what a message to an archived session would run into. */
import { html } from "./markup.js";
import { redesign, restoring } from "./state.js";
import { restoreSession } from "./actions.js";

/** @param {{ session: import("../../types").SessionRow | null, archived: boolean, missing: string | null }} props `missing`: shown when the session itself is gone */
export function DockBanner({ session, archived, missing }) {
  const { restorable } = (archived && redesign.value && session) || {};
  if (restorable === "no") return html`<div class="docknote">Its folder is gone, so it can only be read.</div>`;
  return html`
    ${restorable === "relocated" && html`<div class="docknote">Its worktree is gone. Claude continues in ${session?.repo}.</div>`}
    ${missing && html`<div class="docknote">${missing}</div>`}
    ${
      archived && !redesign.value
        ? session && (session.restorable === "yes" || session.restorable === "relocated")
          ? html`<div class="docknote restore-row">
            <button
              class="primary restore-btn"
              disabled=${restoring.value}
              onClick=${restoreSession}
            >
              ${restoring.value ? "Restoring…" : session.restorable === "relocated" ? `⟲ Restore in ${session.repo}` : "⟲ Restore session"}
            </button>
            ${session.restorable === "relocated" && html`<span class="restore-note">worktree gone — resumes in the base repo</span>`}
          </div>`
          : session && session.restorable === "no"
            ? html`<div class="docknote">Repo folder is gone — readable, but nowhere to restore.</div>`
            : html`<div class="docknote">Archived — resume from your Mac to continue this session.</div>`
        : null
    }
  `;
}
