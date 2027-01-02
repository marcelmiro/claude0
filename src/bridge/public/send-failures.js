/** Messages that failed to send, as the list, another session's screen and their own thread show them (failed-sends.js keeps them). */
import { html } from "./markup.js";
import { attachments, composerPrefill, historySession, selectedId, sessions } from "./state.js";
import { slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { FailureNotice, flashError } from "./feedback.js";
import { open, refreshSessions } from "./data.js";
import { disposalFailures, dismissDisposal } from "./actions.js";
import { archivedSession, listTitle } from "./session-format.js";
import { failedSends, forgetFailed, reviewFrom, sendInFlight, withUrls } from "./failed-sends.js";
import { prepareAttachment } from "./prepare-attachment.js";
import { FileMark } from "./images.js";
import { askAbout } from "./session-menu.js";
import { onSelection } from "./press.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").HistoryPayload} HistoryPayload
 * @typedef {import("./failed-sends.js").FailedSend} FailedMessage
 * @typedef {import("preact").RefObject<((message: FailedMessage) => void) | null>} RetryRef the open composer's retry, for a failed send's Send again; null while there is no message box
 */

/** @param {string} sid */
export function sessionTitle(sid) {
  const history = historySession.value;
  return listTitle(sessions.value.find((s) => s.id === sid) || (history?.id === sid ? history : { id: sid }));
}

export function SessionFailures() {
  if (!disposalFailures.value.length && !failedSends.value.some((m) => !m.retrying)) return null;
  return html`<div class="home-failures">
    ${disposalFailures.value.map(
      (failure) => html`<${FailureNotice}
        key=${failure.id}
        title=${failure.title}
        detail=${failure.reason}
        label="Retry"
        onClick=${failure.retry}
        onDismiss=${() => dismissDisposal(failure)}
      />`,
    )}
    <${SendNotice} />
  </div>`;
}

const UNSURE = "Not sure this was sent";
const NOT_SENT = "Not sent";

/** One for a message that failed in a session that isn't open: its own thread shows it whole. */
export function SendNotice() {
  const other = failedSends.value.findLast((m) => m.sid !== selectedId.value && !m.retrying);
  if (!other) return null;
  const view = async () => {
    const from = selectedId.value;
    const lookup = !sessions.value.some((s) => s.id === other.sid);
    const review = { id: other.sid, from, title: from && sessionTitle(from), notice: lookup ? "Checking History…" : "" };
    reviewFrom.value = review;
    open(other.sid);
    if (!lookup) return;
    try {
      const r = await fetch(`/history?id=${encodeURIComponent(other.sid)}`, { signal: slowTimeout() });
      if (!r.ok) throw new Error(String(r.status));
      /** @type {HistoryPayload} */
      const page = await bridgeJson(r);
      const row = page.rows.find((s) => s.id === other.sid);
      if (reviewFrom.value !== review) return;
      // The row itself, so Back works even when both sessions are archived.
      reviewFrom.value = { ...review, notice: "", session: row && archivedSession(row) };
      if (row?.isActive) void refreshSessions();
    } catch (err) {
      traceCatch(err);
      if (reviewFrom.value === review) reviewFrom.value = { ...review, notice: "Couldn’t check History. Reopen to try again." };
    }
  };
  const summary = other.items.length ? other.items.map((a) => a.name).join(", ") : other.text.trim().slice(0, 40);
  const missing = other.items.some((a) => !a.blob);
  return html`<${FailureNotice}
    title=${other.uncertain ? UNSURE : NOT_SENT}
    detail=${[other.title, missing && "attach the file again", summary].filter(Boolean).join(" · ")}
    label="View ›" onClick=${view}
  />`;
}

/** @param {{ message: FailedMessage, retry: RetryRef, disabled: boolean, landed: boolean }} props */
export function FailedSend({ message, retry, disabled, landed }) {
  const { text, items, reason, uncertain } = message;
  const missing = items.some((a) => !a.blob);
  /** @param {File | undefined} file @param {import("./failed-sends.js").Attachment} item */
  async function reattach(file, item) {
    if (!file) return;
    const added = await prepareAttachment(file);
    if (!added || !failedSends.value.includes(message)) return;
    if (added.name !== item.name || added.kind !== item.kind) return flashError(`Choose ${item.name}`);
    Object.assign(item, added);
    failedSends.value = [...failedSends.value];
  }
  /** Back in the box, with its files, over whatever was typed since. */
  function edit() {
    if (!retry.current) return; // a card took the box while the menu was open: the message stays where it is
    attachments.value = [...withUrls(items.flatMap((a) => (a.blob ? [{ ...a, blob: a.blob }] : []))), ...attachments.value];
    composerPrefill.value = { text, sessionId: message.sid, keepDraft: true };
    forgetFailed(message);
  }
  const [said, then] = landed
    ? ["This looks sent already.", ""]
    : uncertain
      ? ["May not have arrived.", ""]
      : [`${NOT_SENT}.`, reason ? `${reason}.` : ""];
  const blocked = disabled || sendInFlight(message.sid);
  const next = landed ? "Tap to remove it" : missing ? "Attach the file again to send it" : "Tap to try again";
  const ask = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    if (e.target.closest("label")) return;
    const box = !!retry.current;
    askAbout(e.currentTarget, {
      text,
      copyOnly: true,
      note:
        landed || missing || blocked
          ? blocked && !landed
            ? "It can go once Claude can take a message."
            : ""
          : uncertain
            ? "If it did arrive, sending it again sends it twice."
            : "",
      can: [
        ...(landed || !box ? [{ id: "remove", key: "x", label: "Remove", run: () => forgetFailed(message) }] : []),
        ...(!landed && !missing && !blocked
          ? [
              {
                id: "again",
                key: "s",
                label: "Send again",
                run: () => retry.current?.(failedSends.value.find((m) => m.id === message.id) ?? message),
              },
            ]
          : []),
        ...(box ? [{ id: "edit", key: "e", label: "Edit", run: edit }] : []),
      ],
    });
  };
  return html`<div class="failed-send" onClick=${ask} onContextMenu=${(/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => onSelection(e) || (e.preventDefault(), ask(e))}>
    ${items.map(
      (a) =>
        html`<${FileMark} name=${a.name}>${
          !a.blob &&
          html`<label>Attach again<input hidden type="file" onChange=${(
            /** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e,
          ) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            void reattach(file, a);
          }}/></label>`
        }<//>`,
    )}
    ${text && html`<div class="bubble user">${text}</div>`}
    <div class="live-wrap"><div class="live-tap"><button class="live-head unsent"><span class="ldot"></span><span><b role="alert">${said}</b> ${then} ${next}</span></button></div></div>
  </div>`;
}
