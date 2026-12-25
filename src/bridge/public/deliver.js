/** Sending a message to the bridge, with the bubble that stands for it until it lands in the thread. */
import { newestTurnAt } from "/sync.js";
import { safeUploadName } from "/message-text.js";
import { pendingImageSends, pendingSends, sendOrder, sentBangs, transcript } from "./state.js";
import { bangKey, isSlashCommand } from "./transcript.js";
import { FILE_SEND_TIMEOUT_MS, slowTimeout } from "./net.js";
import { flashError, flashNotice } from "./feedback.js";
import { setStatusOverlay } from "./data.js";
import { post } from "./request.js";
import { action } from "./actions.js";
import { forgetFailed, keepFailed } from "./failed-sends.js";
import { sentMacUsed } from "./drafts.js";

/**
 * @typedef {import("./failed-sends.js").SendableMessage} SendableMessage
 * @typedef {import("../../types").DictatedText} Dictated
 */

// Session id → its last text send. A Stop right after a send makes Claude Code put the prompt back in
// its own input box, out of the phone's reach, so `onStop` returns it to the composer.
/** @type {Map<string, import("./state.js").PendingSend>} */
export const lastSends = new Map();

// On a retry `after` is now, so the bubble waits for its own attempt; `message.after` still
// recognizes the original send, which may have arrived.
/**
 * @param {SendableMessage} message
 * @param {{ fresh: boolean, after?: number }} opts `fresh`: sent to an idle session, so it opens a new exchange;
 *   until it lands, the thread's live row must not take over the previous one (`liveOwned`).
 */
export async function deliver(message, { fresh, after = newestTurnAt(transcript.value?.turns) }) {
  const { sid, text, items, usedDraft, dictated } = message;
  const revertStatus = setStatusOverlay(sid, "running");
  /** @param {import("./actions.js").ActionFailure} failure */
  function onFailure(failure) {
    revertStatus();
    if (usedDraft && sentMacUsed.get(sid) === usedDraft) sentMacUsed.delete(sid);
    keepFailed(message, { ...failure, uncertain: message.uncertain || failure.uncertain });
  }
  function onSuccess() {
    forgetFailed(message);
    void logDictations(sid, text, dictated);
  }
  if (items.length === 0) {
    /** @type {import("./state.js").PendingSend} */
    const entry = { text, after, sentAt: Date.now(), fresh };
    if (text.trim().startsWith("!")) sentBangs.add(text.trim().slice(1).trim());
    sendOrder.set(bangKey(text), Date.now());
    pendingSends.value = [...pendingSends.value, entry];
    lastSends.set(sid, entry);
    const ok = await action(sid, "message", { text, usedDraft }, { pushed: true, onFailure });
    if (!ok) {
      pendingSends.value = pendingSends.value.filter((p) => p !== entry);
      if (lastSends.get(sid) === entry) lastSends.delete(sid);
      return;
    }
    onSuccess();
    entry.ackMs = Date.now() - entry.sentAt;
    pendingSends.value = [...pendingSends.value]; // repaints with ackMs set
    const command = text.trim().startsWith("!") || isSlashCommand(text);
    if ((ok.queued || command) && pendingSends.value.includes(entry)) {
      const delivered = { queued: !!ok.queued, ...(command && { deliveredAt: Date.now() }) };
      pendingSends.value = pendingSends.value.map((p) => (p === entry ? { ...p, ...delivered } : p));
    }
    return;
  }
  const fd = new FormData();
  fd.append("text", text);
  if (usedDraft) fd.append("usedDraft", usedDraft);
  const images = items.filter((it) => it.kind === "image");
  const files = items.filter((it) => it.kind === "file");
  images.forEach((it, i) => fd.append("image", it.blob, `image${i}.jpg`));
  files.forEach((it) => fd.append("file", it.blob, it.name));
  const entry = {
    text,
    urls: images.map((it) => URL.createObjectURL(it.blob)),
    files: files.map((it) => safeUploadName(it.name)),
    after,
    fresh,
  };
  pendingImageSends.value = [...pendingImageSends.value, entry];
  // A slow upload must not time out after the bridge has typed the message: the failed send's Retry
  // would send it twice.
  const ok = await action(sid, "message", fd, {
    pushed: true,
    signal: files.length ? AbortSignal.timeout(FILE_SEND_TIMEOUT_MS) : undefined,
    onFailure,
  });
  if (ok) onSuccess();
  else if (pendingImageSends.value.includes(entry)) {
    entry.urls.forEach(URL.revokeObjectURL);
    pendingImageSends.value = pendingImageSends.value.filter((e) => e !== entry);
  }
}

/** @param {string} forSid @param {string} sent @param {Dictated[]} list */
async function logDictations(forSid, sent, list) {
  if (!list.length) return;
  // the bridge answers after its term checks (≤20s)
  const reply = await post("/dictation/outcome", { sessionId: forSid, dictations: list, sent }, { signal: slowTimeout() });
  if (!reply.ok || !reply.learned.length) return;
  const { learned } = reply;
  const forget = async () => {
    const forgotten = await post("/dictation/forget", { pairs: learned });
    if (forgotten.ok) flashNotice("Forgotten");
    else flashError("✗ Couldn't forget it");
  };
  flashNotice(`Learned: ${learned.map((p) => `${p.heard} → ${p.meant}`).join(", ")}`, () => void forget());
}
