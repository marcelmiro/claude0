/** Dictating into the composer: the take, its transcription, and the cleanup of the text it left (docs/portkey.md § Dictation). */
import { useEffect, useRef, useState } from "preact/hooks";
import { selectedId } from "./state.js";
import { flashError, flashNotice, reasonText } from "./feedback.js";
import { post, postVerb } from "./request.js";
import {
  DICTATION_ATTEMPTS,
  DICTATION_OFFLINE_MS,
  dtrace,
  ensureMic,
  holdScreenAwake,
  liveComposer,
  markTakeStart,
  meter,
  mic,
  micState,
  startMeter,
  startRecorder,
  unlockMeter,
  wordChanges,
} from "./dictation.js";
import { readDrafts, saveDraft } from "./drafts.js";
import { traceCatch } from "./trace.js";

/** @typedef {import("../../types").DictatedText} Dictated */

/** @param {import("./composer.js").ComposerBox} box */
export function useDictation(box) {
  const [, setTicks] = useState(0);
  const redraw = () => setTicks((n) => (n + 1) & 0xffff);
  // "idle" | "warm" (acquiring the mic) | "rec" | "busy" (transcribing). The take itself lives in the
  // `dict` ref, so async steps never read stale state: phase "idle" → "arming" (acquiring the mic) →
  // "recording" → "busy".
  const [dictFace, setDictFace] = useState("idle");
  const [cleaning, setCleaning] = useState(0); // cleanups in flight
  /** @type {{ phase: string, sid: string | null, recorder: ReturnType<typeof startRecorder> | null, liveAt: number, spokeMs: number, timer: number | undefined, stopMeter: ReturnType<typeof startMeter> | null, releaseWake?: () => void }} */
  const dictStart = { phase: "idle", sid: null, recorder: null, liveAt: 0, spokeMs: 0, timer: undefined, stopMeter: null };
  const dict = useRef(dictStart);
  const dictations = useRef(/** @type {Dictated[]} */ ([])); // { raw, final } inserted into this draft; logged on send
  async function micTap() {
    const d = dict.current;
    if (d.phase === "idle") markTakeStart();
    if (d.phase === "recording") return finishDictation();
    if (d.phase !== "idle") return;
    const owner = selectedId.value;
    if (!owner) return;
    unlockMeter();
    d.phase = "arming";
    d.sid = owner;
    const warm = setTimeout(() => setDictFace("warm"), 150);
    try {
      await ensureMic();
    } catch (err) {
      traceCatch(err);
      // iOS's OverconstrainedError may not be an Error.
      const name = err instanceof Object && "name" in err ? err.name : undefined;
      const message = err instanceof Object && "message" in err ? err.message : undefined;
      d.phase = "idle";
      setDictFace("idle");
      void micState().then((state) => dtrace("mic-error", { name, error: String(message), ...state }));
      // A refusal can last until the app is relaunched.
      if (name === "NotAllowedError") return flashError("iOS refused the mic — if it keeps happening, close Portkey and reopen it");
      return flashError(`mic unavailable: ${message || err}`);
    } finally {
      clearTimeout(warm);
    }
    const stream = mic.stream;
    if (d.phase !== "arming" || !stream) return; // the thread was left while the mic was starting
    // Only once the mic is ours: iOS refused the mic, until a relaunch, after wake locks requested
    // first (docs/portkey.md § Dictation).
    d.releaseWake = holdScreenAwake();
    const track = stream.getAudioTracks()[0];
    // A call, Siri or the OS taking the mic ends or mutes the track: transcribe what was captured
    // rather than show red over a mic that hears nothing.
    if (track)
      track.onended = track.onmute = () => {
        if (dict.current.phase === "recording") void finishDictation();
      };
    d.recorder = startRecorder(stream);
    d.stopMeter = startMeter(stream);
    d.phase = "recording";
    d.liveAt = performance.now();
    setDictFace("rec");
    d.timer = setInterval(redraw, 250);
  }
  function stopDictationTimer() {
    const d = dict.current;
    clearInterval(d.timer);
    d.timer = undefined;
    if (d.stopMeter && d.stopMeter() === 0) dtrace("meter-silent", { ctx: meter.state });
    d.stopMeter = null;
    d.releaseWake?.();
  }
  /** Throws the take away, unheard. */
  function drop() {
    const d = dict.current;
    if (d.phase !== "recording") return;
    stopDictationTimer();
    void d.recorder?.stop();
    d.recorder = null;
    d.phase = "idle";
    setDictFace("idle");
    flashNotice("Dictation thrown away");
  }
  async function finishDictation() {
    const d = dict.current;
    const recorder = d.recorder;
    const forSid = d.sid;
    if (!recorder || !forSid) return;
    d.phase = "busy";
    stopDictationTimer();
    setDictFace("busy");
    const spokeMs = d.liveAt ? performance.now() - d.liveAt : 0;
    d.spokeMs = spokeMs;
    const { blob, why, chunks, state } = await recorder.stop();
    d.recorder = null;
    const done = () => {
      d.phase = "idle";
      setDictFace("idle");
    };
    if (spokeMs < 500) {
      done();
      return flashNotice("Too short — nothing recorded");
    }
    if (blob.size < 1024) {
      // iOS can leave the kept stream "live" and unmuted while it delivers nothing. Dropping it makes
      // the next tap acquire a fresh one. Read the track's state first: stopping it ends it.
      const was = await micState();
      if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
      mic.stream = null;
      done();
      dtrace("empty-recording", { bytes: blob.size, type: blob.type, why, chunks, state, spokeMs: Math.round(spokeMs), ...was });
      return flashError("the recording came out empty — tap the mic again");
    }
    const fd = new FormData();
    fd.append("audio", blob, "dictation");
    fd.append("mic", (mic.stream && mic.stream.getAudioTracks()[0]?.label) || "");
    let res;
    // A 4xx (no audio, bad id) is final; no response at all keeps retrying for DICTATION_OFFLINE_MS.
    const t0 = Date.now();
    for (let attempt = 1; ; attempt++) {
      res = await postVerb(forSid, "dictate", fd, { signal: AbortSignal.timeout(60_000) });
      if (res.ok) break;
      const { status, reason } = res;
      const offline = status === 0 && !res.timedOut && Date.now() - t0 < DICTATION_OFFLINE_MS;
      if ((status >= 400 && status < 500) || (attempt >= DICTATION_ATTEMPTS && !offline)) break;
      if (attempt === DICTATION_ATTEMPTS) flashNotice("No connection — the recording is kept and retried");
      dtrace("retry", { attempt, status, reason });
      await new Promise((r) => setTimeout(r, Math.min(attempt * 1500, 15_000)));
    }
    done();
    if (!res.ok) return flashError(`${res.timedOut ? reasonText({ reason: "transcribe-failed" }, 0) : res.reason}`);
    if (!res.text) return flashNotice("Heard nothing — check the mic and try again");
    if (selectedId.value === forSid && liveComposer.land && liveComposer.land(forSid, res)) return;
    const prev = (readDrafts()[forSid] || {}).text || "";
    saveDraft(forSid, prev ? `${prev.replace(/\s+$/, "")} ${res.text}` : res.text);
    flashNotice("Dictation saved to the draft of the session you dictated in");
  }
  // Possibly not the composer that recorded it (see liveComposer). False when there's no box to land
  // in.
  /**
   * @param {string} forSid
   * @param {import("../../types").DictateResponse} res
   */
  function landDictation(forSid, res) {
    if (!box.el()) return false;
    // "!" was typed mid-take: prose in a bash command would run as one.
    if (box.bash()) return (flashError("dictation not inserted: the composer is in bash mode"), true);
    const entry = { id: res.id, raw: res.text, final: res.text };
    insertDictation(res.text);
    dictations.current.push(entry);
    if (res.id) void cleanDictation(forSid, res.id, entry);
    return true;
  }
  // At the end, never at the caret: a tap mid-message leaves the caret there.
  /** @param {string} text */
  function insertDictation(text) {
    const el = box.el();
    if (!el) return;
    const before = el.value;
    el.value = before + (before && !/\s$/.test(before) ? " " : "") + text;
    el.setSelectionRange(el.value.length, el.value.length);
    box.changed();
  }
  // Applied only while the raw text is still in the box exactly as inserted, so an edit made during
  // the cleanup wins. Every outcome flashes, so "nothing to fix" never looks like "still running".
  /** @param {string} forSid @param {string} id @param {Dictated} entry */
  async function cleanDictation(forSid, id, entry) {
    setCleaning((n) => n + 1);
    const res = await post("/dictation/clean", { id }, { signal: AbortSignal.timeout(45_000) });
    setCleaning((n) => n - 1);
    const el = box.el();
    // Already sent, or another session is open.
    if (!dictations.current.includes(entry) || selectedId.value !== forSid || !el) return;
    if (!res.ok || !res.text) return flashNotice("Cleanup failed — kept as dictated");
    if (res.guarded) return flashNotice("Cleanup dropped words — kept as dictated");
    if (res.text === entry.raw) return flashNotice("Cleanup: nothing to fix");
    const at = el.value.indexOf(entry.raw);
    if (at < 0 || el.value.indexOf(entry.raw, at + 1) >= 0) return flashNotice("Cleanup not applied — the text was edited");
    const rawEnd = at + entry.raw.length;
    const shift = (/** @type {number} */ p) => (p >= rawEnd ? p + res.text.length - entry.raw.length : p > at ? at + res.text.length : p);
    const [selStart, selEnd] = [el.selectionStart, el.selectionEnd];
    el.value = el.value.slice(0, at) + res.text + el.value.slice(rawEnd);
    if (document.activeElement === el) el.setSelectionRange(shift(selStart), shift(selEnd));
    entry.final = res.text;
    box.changed();
    const changes = wordChanges(entry.raw, res.text);
    flashNotice(
      changes.length
        ? `Fixed: ${changes.slice(0, 3).join(", ")}${changes.length > 3 ? ` (+${changes.length - 3})` : ""}`
        : "✓ Cleanup: punctuation and layout",
    );
  }
  // Return finishes the take rather than sending what is in the box without it. On the window, ahead of
  // the message box's own Return and of keys.js. While it is written out, another Return would send the
  // message short of it.
  useEffect(() => {
    let finished = false; // by Return
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      const { phase } = dict.current;
      if (phase === "recording") finished = false;
      if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (e.target instanceof Element && e.target.closest(".rail, .smenu, .pm-stage")) return; // it picks a row there
      if (phase !== "recording" && !(finished && (e.repeat || phase === "busy"))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (phase !== "recording") return;
      finished = true;
      void finishDictation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const landRef = useRef(landDictation);
  landRef.current = landDictation;
  useEffect(() => {
    /** @type {typeof landDictation} */
    const land = (forSid, res) => landRef.current(forSid, res);
    liveComposer.land = land;
    return () => {
      if (liveComposer.land === land) liveComposer.land = null;
    };
  }, []);
  // A mic still starting is abandoned: micTap checks the phase after acquiring.
  useEffect(() => {
    const onHide = () => void (document.hidden && dict.current.phase === "recording" && finishDictation());
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      const d = dict.current;
      if (d.phase === "recording") void finishDictation();
      else if (d.phase === "arming") d.phase = "idle";
    };
  }, []);
  return {
    face: dictFace,
    cleaning: cleaning > 0,
    seconds: Math.floor((dictFace === "rec" ? performance.now() - dict.current.liveAt : dict.current.spokeMs) / 1000),
    idle: () => dict.current.phase === "idle",
    tap: () => void micTap(),
    recording: () => dict.current.phase === "recording",
    drop,
    /** What was dictated into the draft as it stands. */
    takes: dictations,
  };
}
