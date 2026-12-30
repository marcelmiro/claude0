/** Sending a message to the bridge, with the bubble that stands for it until it lands in the thread. */
import { newestTurnAt } from "/sync.js";
import { safeUploadName } from "/message-text.js";
import { imageSends, sendOrder, sends, sentBangs, transcript } from "./state.js";
import { bangKey, isSlashCommand } from "./transcript.js";
import { FILE_SEND_TIMEOUT_MS, slowTimeout } from "./net.js";
import { flashError, flashNotice, notify } from "./feedback.js";
import { setStatusOverlay } from "./data.js";
import { post } from "./request.js";
import { action, movesDone } from "./actions.js";
import { forgetFailed, keepFailed } from "./failed-sends.js";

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
 * @param {{ fresh: boolean, after?: number, restore?: boolean }} opts `restore`: the session is closed, so the bridge resumes it first; `fresh`: sent to an idle session, so it opens a new exchange;
 *   until it lands, the thread's live row must not take over the previous one (`liveOwned`).
 */
export async function deliver(message, { fresh, restore = false, after = newestTurnAt(transcript.value?.turns) }) {
  const { sid, text, items, dictated } = message;
  const revertStatus = setStatusOverlay(sid, "running", restore ? 30_000 : undefined);
  if (restore) notify(""); // its Undo would now close the session on this message
  /** @param {import("./actions.js").ActionFailure} failure */
  function onFailure(failure) {
    revertStatus();
    keepFailed(message, { ...failure, uncertain: message.uncertain || failure.uncertain });
  }
  function onSuccess() {
    forgetFailed(message);
    if (restore) setStatusOverlay(sid, "running"); // the resume is over: back to a send's own wait
    void logDictations(sid, text, dictated);
  }
  if (items.length === 0) {
    /** @type {import("./state.js").PendingSend} */
    const entry = { sid, text, after, sentAt: Date.now(), fresh, restoring: restore };
    if (text.trim().startsWith("!")) sentBangs.add(text.trim().slice(1).trim());
    sendOrder.set(bangKey(text), Date.now());
    sends.value = [...sends.value, entry];
    lastSends.set(sid, entry);
    await movesDone(sid);
    const ok = await action(sid, "message", { text, restore }, { pushed: true, onFailure, sendId: message.id });
    if (!ok) {
      sends.value = sends.value.filter((p) => p !== entry);
      if (lastSends.get(sid) === entry) lastSends.delete(sid);
      return;
    }
    onSuccess();
    entry.restoring = false;
    entry.ackMs = Date.now() - entry.sentAt;
    sends.value = [...sends.value]; // repaints with ackMs set
    const command = text.trim().startsWith("!") || isSlashCommand(text);
    if ((ok.queued || command) && sends.value.includes(entry)) {
      const delivered = { queued: !!ok.queued, ...(command && { deliveredAt: Date.now() }) };
      sends.value = sends.value.map((p) => (p === entry ? { ...p, ...delivered } : p));
    }
    return;
  }
  const fd = new FormData();
  fd.append("text", text);
  if (restore) fd.append("restore", "1");
  const images = items.filter((it) => it.kind === "image");
  const files = items.filter((it) => it.kind === "file");
  images.forEach((it, i) => fd.append("image", it.blob, `image${i}.jpg`));
  files.forEach((it) => fd.append("file", it.blob, it.name));
  const entry = {
    sid,
    text,
    urls: images.map((it) => URL.createObjectURL(it.blob)),
    files: files.map((it) => safeUploadName(it.name)),
    after,
    sentAt: Date.now(),
    fresh,
    restoring: restore,
  };
  imageSends.value = [...imageSends.value, entry];
  await movesDone(sid);
  // A slow upload must not time out after the bridge has typed the message: the failed send's Retry
  // would send it twice.
  const ok = await action(sid, "message", fd, {
    pushed: true,
    signal: files.length ? AbortSignal.timeout(FILE_SEND_TIMEOUT_MS) : restore ? slowTimeout() : undefined,
    onFailure,
    sendId: message.id,
  });
  if (ok) {
    onSuccess();
    const ackMs = Date.now() - entry.sentAt;
    imageSends.value = imageSends.value.map((e) => (e === entry ? { ...e, ackMs, restoring: false } : e));
  } else if (imageSends.value.includes(entry)) {
    entry.urls.forEach(URL.revokeObjectURL);
    imageSends.value = imageSends.value.filter((e) => e !== entry);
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
    else flashError("Couldn't forget it");
  };
  flashNotice(`Learned: ${learned.map((p) => `${p.heard} → ${p.meant}`).join(", ")}`, () => void forget());
}
