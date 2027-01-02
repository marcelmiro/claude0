import { effect, signal } from "@preact/signals";
import { formatWakeAbs, presetWakeAt } from "/wake-abs.js";
import { attachedFiles, stripAttachmentPrefix } from "/message-text.js";
import { stageFiles, withUrls } from "./failed-sends.js";
import { afterLeaving, attachments, composerPrefill, launching, selectedId, sessions, takenBack, transcript, wide } from "./state.js";
import { slowTimeout } from "./net.js";
import { flashError, notify } from "./feedback.js";
import { postVerb } from "./request.js";
import { homeSection, isAway, listTitle, losesWork } from "./session-format.js";
import { back, cancelReadTimer, moveRow, open, refreshSessions, refreshSessionsSoon, refreshTranscriptSoon } from "./data.js";
import { streamLive } from "./stream.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").RewindRequest} RewindRequest
 * @typedef {import("../../types").SessionVerbBodies} SessionVerbBodies
 * @typedef {import("../../types").SessionRow} SessionRow
 * @typedef {import("../../types").InboxRowMeta} InboxRowMeta
 * @typedef {{ reason: string, uncertain: boolean }} ActionFailure `uncertain`: it may have landed anyway
 * @typedef {{ id: string, title: string, reason: string, retry: (() => void) | null }} DisposalFailure
 */

/**
 * The bridge's reply, or false once `onFailure` has shown why not. A success shows nothing here.
 * @template {keyof SessionVerbBodies} V
 * @param {string} id
 * @param {V} verb
 * @param {import("./request.js").VerbBody<V>} body
 * @param {{ pushed?: boolean, onFailure?: (failure: ActionFailure) => void, signal?: AbortSignal, sendId?: string }} [opts]
 */
export async function action(
  id,
  verb,
  body,
  { pushed = false, onFailure = ({ reason }) => flashError(`${reason}`), signal = slowTimeout(), sendId } = {},
) {
  const reply = await postVerb(id, verb, body, { signal, sendId });
  if (!reply.ok) {
    onFailure(reply);
    return false;
  }
  // `pushed`: the change lands as a transcript append the live stream pushes.
  if (!(pushed && streamLive())) refreshTranscriptSoon();
  refreshSessionsSoon();
  return reply;
}

/** A message's images and files, read again so that it goes out whole. @param {string} sid @param {{ text: string, images?: string[] }} m */
async function bringFiles(sid, m) {
  const wanted = [
    ...(m.images ?? []).map((src) => ({ kind: /** @type {const} */ ("image"), name: "image", src })),
    ...attachedFiles(m.text).map(({ name, path }) => ({ kind: /** @type {const} */ ("file"), name, src: `/uploads/${path}` })),
  ];
  const found = await Promise.all(
    wanted.map(async ({ kind, name, src }) => {
      try {
        const res = await fetch(src, { signal: slowTimeout() });
        if (res.ok) return { kind, name, blob: await res.blob() };
      } catch (err) {
        traceCatch(err);
      }
      flashError(`Attach ${name} again: it couldn’t be read back`);
      return null;
    }),
  );
  const items = found.filter((a) => a !== null);
  if (selectedId.value !== sid) stageFiles(sid, items);
  else if (items.length) attachments.value = [...withUrls(items), ...attachments.value];
}
/**
 * The conversation is cut and the message back in the box at once: Claude's own menu, which the bridge
 * works through for this, takes a second or two.
 * @param {{ text: string, at?: string, upCount?: number, images?: string[] }} m @param {RewindRequest["mode"]} mode
 */
export async function rewind(m, mode) {
  const sid = selectedId.value;
  if (!sid || m.upCount === undefined || !m.at) return;
  const cut = { sessionId: sid, at: m.at };
  takenBack.value = cut;
  composerPrefill.value = { text: stripAttachmentPrefix(m.text), sessionId: sid, keepDraft: true };
  void bringFiles(sid, m);
  const ok = await action(sid, "rewind", { upCount: m.upCount, at: m.at, text: m.text, mode });
  if (!ok && takenBack.value === cut) takenBack.value = null;
}

// Archive, snooze and block close the thread before their request resolves, so failures show on
// Home: a toast would be gone before it is read.
export const disposalFailures = signal(/** @type {DisposalFailure[]} */ ([]));
/** @param {DisposalFailure} failure */
export function dismissDisposal(failure) {
  disposalFailures.value = disposalFailures.value.filter((f) => f !== failure);
}
const DONE = { archive: "archived", snooze: "snoozed", block: "blocked" };
/**
 * What its row says once that is done.
 * @type {{ [V in keyof typeof DONE]: (body: SessionVerbBodies[V], now: number) => InboxRowMeta }}
 */
const ROW = {
  archive: (_, now) => ({ section: "done", since: now }),
  snooze: ({ preset, until, prompt }, now) => ({
    section: "parked",
    since: now,
    wakeAt: preset ? presetWakeAt(now, preset) : Number(until),
    wakePrompt: prompt,
  }),
  block: ({ note }, now) => ({ section: "parked", since: now, note }),
};
/** The last move of each row still on its way. @type {Map<string, Promise<unknown>>} */
const turns = new Map();
/**
 * A row is drawn where a move takes it before the bridge has done it, so the next move can come meanwhile. It
 * waits for that one: the bridge refuses to restore what it hasn't archived yet.
 * @template T
 * @param {string} id
 * @param {() => Promise<T>} move every step of it
 * @returns {Promise<T>}
 */
function inTurn(id, move) {
  const mine = (turns.get(id) ?? Promise.resolve()).then(move);
  const over = mine.then(
    () => {},
    (err) => {
      traceCatch(err);
    },
  );
  turns.set(id, over);
  void over.then(() => turns.get(id) === over && turns.delete(id));
  return mine;
}
/** Until its row's moves are done: a message ahead of an archive or a snooze would have its Claude closed under it. @param {string} id */
export const movesDone = async (id) => void (await turns.get(id));
/**
 * @template {"archive" | "snooze" | "block"} V
 * @param {V} verb
 * @param {SessionVerbBodies[V]} body
 * @param {SessionRow} s
 * @param {number} [folds] ms its row takes to fold up, before it is drawn in its new place
 */
async function dispose(verb, body, s, folds = 0) {
  const wasOpen = leaveBehind(s);
  const row = moveRow(s, { inbox: ROW[verb](body, Date.now()), closes: true }, folds);
  disposalFailures.value = disposalFailures.value.filter((f) => f.id !== s.id);
  const onFailure = (/** @type {ActionFailure} */ { reason, uncertain }) => {
    row.undo();
    // A lost response can mean the change already landed. Replaying a relative snooze moves its wake time.
    if (uncertain) void refreshSessions();
    /** @type {DisposalFailure} */
    const failure = {
      id: s.id,
      title: uncertain ? `${listTitle(s)} may not be ${DONE[verb]}` : `Couldn’t ${verb} ${listTitle(s)}`,
      reason: uncertain ? `Check the session first · ${reason}` : reason,
      retry: uncertain
        ? null
        : () => {
            if (disposalFailures.value.includes(failure)) void dispose(verb, body, s);
          },
    };
    disposalFailures.value = [...disposalFailures.value, failure];
  };
  const data = await inTurn(s.id, () => action(s.id, verb, body, { onFailure }));
  if (!data) return false;
  if (!row.landed(data.wakeAt ? { wakeAt: data.wakeAt } : {})) return true;
  // Otherwise invisible, so a mis-tapped preset would go unnoticed. A stopped turn or script can't be undone.
  const done = {
    archive: "Archived",
    snooze: `Snoozed until ${data.wakeAt ? formatWakeAbs(data.wakeAt, Date.now()) : "later"}`,
    block: "Blocked",
  }[verb];
  notify(verb === "snooze" ? done : `${done} ${listTitle(s)}`, losesWork(s) ? null : () => void undoDispose(verb, s, wasOpen));
  return true;
}
/** On to the next session before the bridge answers, if `s` is the one open. @param {SessionRow} s @returns {boolean} whether it was */
function leaveBehind(s) {
  afterLeaving.step(s.id);
  notify(""); // an earlier Undo is about where it was before this
  cancelReadTimer(s.id); // a disposed session never gets a deferred read-clear
  if (selectedId.value !== s.id) return false;
  const next = wide.value ? afterLeaving.pick() : null;
  back();
  if (next) open(next);
  return true;
}
/**
 * Allows Claude's own `snooze-self`, which leaves like a snooze from the menu. The command does the snoozing
 * and can still be refused, so only the list says it is done.
 * @param {SessionRow} s @param {string} toolUseId @returns {Promise<boolean>} whether the bridge took it
 */
export async function allowSnooze(s, toolUseId) {
  leaveBehind(s);
  const onFailure = (/** @type {ActionFailure} */ { reason }) => notify(`Couldn’t snooze ${listTitle(s)}: ${reason}`);
  if (!(await action(s.id, "decision", { decision: "allow", toolUseId }, { onFailure }))) return false;
  void parkedRow(s.id).then((row) => {
    if (row?.inbox?.wakeAt)
      notify(`Snoozed until ${formatWakeAbs(row.inbox.wakeAt, Date.now())}`, () => void undoDispose("snooze", s, true));
  });
  return true;
}
/** The session's row once it is parked, or null when that takes too long. @param {string} id @returns {Promise<SessionRow | null>} */
function parkedRow(id) {
  return new Promise((done) => {
    const late = setTimeout(() => finish(null), 15_000);
    const stop = effect(() => {
      const row = sessions.value.find((r) => r.id === id);
      if (row && homeSection(row) === "parked") queueMicrotask(() => finish(row));
    });
    const finish = (/** @type {SessionRow | null} */ row) => {
      clearTimeout(late);
      stop();
      done(row);
    };
  });
}
/** Back where it was, at once, and on screen again if it was then. @param {"archive" | "snooze" | "block"} verb @param {SessionRow} s as it was before @param {boolean} wasOpen */
async function undoDispose(verb, s, wasOpen) {
  const inbox = isAway(s) ? parkedNow(s) : (s.inbox ?? { section: "needs-you", since: Date.parse(s.lastTurn) });
  const row = moveRow(s, { inbox, closes: true, ask: s.ask });
  if (wasOpen) open(s.id);
  const done = await inTurn(s.id, async () => {
    const back = await action(s.id, verb === "archive" ? "unarchive" : "unpark", {}, undoing);
    return back && (homeSection(s) !== "parked" || (await parkAgain(s)));
  });
  if (done) row.landed();
  else row.undo();
}

/** @param {SessionRow} s @param {number} [folds] */
export const archiveSession = (s, folds) => dispose("archive", {}, s, folds);
/** @param {SessionRow} s @param {import("../../types").WakePreset} preset */
export const snoozeSession = (s, preset) => dispose("snooze", { preset }, s);
/** @param {SessionRow} s @param {string} note */
export const blockSession = (s, note) => dispose("block", { note }, s);
/** Out of the way as it was, but since now: that is when the bridge files it. @param {SessionRow} s @returns {InboxRowMeta} */
const parkedNow = (s) => ({ ...(s.inbox ?? { section: "done" }), since: Date.now() });
/** An Undo's toast is gone by then, so its failure says what failed. */
const undoing = { onFailure: (/** @type {ActionFailure} */ { reason }) => notify(`Couldn’t undo: ${reason}`) };
/** Parked again as `s` says it was. @param {SessionRow} s */
function parkAgain(s) {
  const { note, wakeAt, wakePrompt } = s.inbox ?? {};
  return wakeAt
    ? action(s.id, "snooze", { until: wakeAt, prompt: wakePrompt }, undoing)
    : action(s.id, "block", { note: note ?? "" }, undoing);
}
/**
 * Back in Needs you. No Claude starts: the next message to it does that (`restore` in deliver.js).
 * @param {SessionRow} s a parked one, or one in Recent
 * @param {number} [folds] as in `dispose`
 */
export async function putBack(s, folds) {
  const done = homeSection(s) === "done";
  const row = moveRow(s, { inbox: { section: "needs-you", since: Date.parse(s.lastTurn) } }, folds);
  const onFailure = (/** @type {ActionFailure} */ { reason }) => {
    row.undo();
    notify(`Couldn’t restore ${listTitle(s)}: ${reason}`);
  };
  if (!(await inTurn(s.id, () => action(s.id, done ? "unarchive" : "unpark", {}, { onFailure })))) return false;
  if (row.landed()) notify(`Restored ${listTitle(s)}`, () => void awayAgain(s));
  return true;
}
/** @param {SessionRow} s as it was before it was restored */
async function awayAgain(s) {
  const row = moveRow(s, { inbox: parkedNow(s) });
  if (await inTurn(s.id, () => (homeSection(s) === "done" ? action(s.id, "archive", {}, undoing) : parkAgain(s)))) row.landed();
  else row.undo();
}
/** What `putBack` can do: a session older than Recent has no row to put back. @param {SessionRow} s */
export const canPutBack = (s) => !!s.inbox && isAway(s);

/** What was picked, which Claude takes a second or two to show. @type {import("@preact/signals").Signal<{ id: string, body: import("../../types").ConfigRequest } | null>} */
const picked = signal(null);
const SHOWN_MS = 5000;
/** The open thread, on the model and effort last picked. */
export function configured() {
  const t = transcript.value;
  return t && picked.value && picked.value.id === selectedId.value ? { ...t, ...picked.value.body } : t;
}
/** The open session's model or effort. @param {import("../../types").ConfigRequest} body */
export async function setConfig(body) {
  const id = selectedId.value;
  if (!id) return;
  const mine = { id, body };
  picked.value = mine;
  const forget = () => picked.value === mine && (picked.value = null);
  const data = await action(id, "config", body);
  if (!data) return void forget();
  setTimeout(forget, SHOWN_MS);
  if (data.line) notify(data.line); // Claude's verbatim confirmation (states the scope)
}

// The /fork request blocks until the fork's prompt is live; Home shows `launching` meanwhile.
/** @param {SessionRow} s */
export async function forkSession(s) {
  launching.value = listTitle(s);
  try {
    const data = await action(s.id, "fork", {});
    if (data && data.sessionId) {
      await refreshSessions();
      open(data.sessionId);
    }
  } finally {
    launching.value = "";
  }
}
