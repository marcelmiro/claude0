/** The banner above the message box: a flash, or why an archived session takes no messages, with Restore when it can come back. */
import { html } from "./markup.js";
import { flash, flashKind, flashUndo, restoring } from "./state.js";
import { restoreSession } from "./actions.js";

/** @param {{ session: import("../../types").SessionRow | null, archived: boolean, missing: string | null }} props `missing`: shown when the session itself is gone */
export function DockBanner({ session, archived, missing }) {
  return html`
    ${missing && html`<div class="flash archived">${missing}</div>`}
    ${
      archived
        ? session && (session.restorable === "yes" || session.restorable === "relocated")
          ? html`<div class="flash archived restore-row">
            <button
              class="primary restore-btn"
              disabled=${restoring.value}
              onClick=${restoreSession}
            >
              ${restoring.value ? "Restoring…" : session.restorable === "relocated" ? `⟲ Restore in ${session.repo}` : "⟲ Restore session"}
            </button>
            ${
              session.restorable === "relocated" &&
              !flash.value &&
              html`<span class="restore-note">worktree gone — resumes in the base repo</span>`
            }
            ${flash.value && html`<span class="restore-err">${flash.value}</span>`}
          </div>`
          : session && session.restorable === "no"
            ? html`<div class="flash archived">Repo folder is gone — readable, but nowhere to restore.</div>`
            : html`<div class="flash archived">Archived — resume from your Mac to continue this session.</div>`
        : flash.value &&
          html`<div class=${"flash" + (flashKind.value ? ` ${flashKind.value}` : "")}>
          ${flash.value}
          ${
            flashKind.value === "notice" &&
            flashUndo.value &&
            html`<button
            class="flashundo"
            onClick=${() => {
              const undo = flashUndo.value;
              flash.value = "";
              flashUndo.value = null;
              undo?.();
            }}
          >Undo</button>`
          }
        </div>`
    }
  `;
}
