/** Messages that failed to send, as the list, another session's screen and their own thread show them (failed-sends.js keeps them). */
import { useState } from "preact/hooks";
import { html } from "./markup.js";
import { historySession, selectedId, sessions } from "./state.js";
import { slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { FailureNotice, flashError, warningIcon } from "./feedback.js";
import { open, refreshSessions } from "./data.js";
import { disposalFailures, dismissDisposal } from "./actions.js";
import { archivedSession, listTitle } from "./session-format.js";
import { failedSends, forgetFailed, reviewFrom, sendInFlight } from "./failed-sends.js";
import { prepareAttachment } from "./prepare-attachment.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").HistoryPayload} HistoryPayload
 * @typedef {import("./failed-sends.js").FailedSend} FailedMessage
 * @typedef {import("preact").RefObject<((message: FailedMessage) => void) | null>} RetryRef the open composer's retry, for a failed send's Retry here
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
    title=${`${other.items.length ? "Upload" : "Send"} ${other.uncertain ? "unconfirmed" : "failed"} in ${other.title}`}
    detail=${`${summary} · ${missing ? "Reattach to retry" : "Saved for retry"}`}
    label="View ›" onClick=${view}
  />`;
}

/** @param {{ message: FailedMessage, retry: RetryRef, disabled: boolean, landed: boolean }} props */
export function FailedSend({ message, retry, disabled, landed }) {
  const { title, text, items, reason, uncertain } = message;
  const missing = items.some((a) => !a.blob);
  const [discard, setDiscard] = useState(false);
  /** @param {File | undefined} file @param {import("./failed-sends.js").Attachment} item */
  async function reattach(file, item) {
    if (!file) return;
    const added = await prepareAttachment(file);
    if (!added || !failedSends.value.includes(message)) return;
    if (added.name !== item.name || added.kind !== item.kind) return flashError(`✗ Choose ${item.name}`);
    Object.assign(item, added);
    failedSends.value = [...failedSends.value];
  }
  function resend() {
    if ((uncertain || landed) && !confirm("This message may have arrived. Send it again?")) return;
    retry.current?.(message);
  }
  return html`<div class="failed-send">
    <div class="failure-title" role="alert">${warningIcon}
      ${`${items.length ? "Upload" : "Send"} ${uncertain || landed ? "unconfirmed" : "failed"} in ${title}`}
    </div>
    <div class="failure-detail">${landed ? "A matching message is already in the thread." : uncertain ? `${reason} · Check the thread before sending again.` : reason}</div>
    ${items.map(
      (a) => html`<div class="failure-file">
      <span>${a.name}</span>
      ${
        !a.blob &&
        html`<label>Reattach<input hidden type="file" onChange=${(
          /** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e,
        ) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          void reattach(file, a);
        }}/></label>`
      }
    </div>`,
    )}
    ${text && html`<div class="failure-text">${text}</div>`}
    <div class="failure-actions">
      ${
        discard
          ? html`<button onClick=${() => setDiscard(false)}>Cancel</button>
            <button class="discard" onClick=${() => forgetFailed(message)}>Discard message</button>`
          : html`<button onClick=${() => setDiscard(true)}>Discard</button>
            <button class="primary" disabled=${disabled || missing || sendInFlight(message.sid)} onClick=${resend}>Retry here</button>`
      }
    </div>
  </div>`;
}
