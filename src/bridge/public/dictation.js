// Dictation (ADR 37, docs/portkey.md § Dictation): the mic, the level meter, the recorder
// and the take's trace.
import { signal } from "@preact/signals";
import { traceCatch } from "./trace.js";

// One mic stream for the page's life: iOS asks permission once per app launch and a
// stopped stream re-prompts sooner. The button spins (grey) only while that stream is being
// (re)acquired — nothing records then — and red from the moment the recorder starts.
export const mic = { stream: /** @type {MediaStream | null} */ (null), hidden: false };
// After the app was hidden, iOS can leave the kept stream live and unmuted yet delivering
// nothing: every empty take so far (12-05, 12-20 twice) began within ~1s of a return. iOS
// already mutes or ends it on most returns (109 times by 11-21), so re-acquiring after every
// hide costs little more than it already does.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) mic.hidden = true;
});
export const DICTATION_ATTEMPTS = 3;
// An upload with no response (offline, tailnet blip) keeps retrying this long; a
// recording is never thrown away for a network hiccup shorter than this.
export const DICTATION_OFFLINE_MS = 5 * 60_000;
// The mounted composer's landing function. A take outlives its composer when the thread is
// left mid-take; its transcript must land in the composer showing that session NOW, since
// the one that recorded it is gone and writing only the stored draft lets the open box's
// next keystroke overwrite it.
export const liveComposer = { land: /** @type {((sid: string, res: import("../../types").DictateResponse) => boolean) | null} */ (null) };
// Rare on-device failures the host can't see land in the bridge log (`dictation-trace:`);
// `ms` counts from the take's tap.
let dtraceT0 = 0;
export const markTakeStart = () => (dtraceT0 = performance.now());
/** @param {string} step @param {Record<string, unknown>} [extra] */
export function dtrace(step, extra = {}) {
  const body = JSON.stringify({ step, ms: Math.round(performance.now() - dtraceT0), ...extra });
  fetch("/dictation/trace", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch((err) => {
    traceCatch(err);
  });
}
// Any thrown object's `message`, not only an Error's: iOS's OverconstrainedError may not be one.
/** @param {unknown} err */
const errorText = (err) => (err instanceof Object && "message" in err ? String(err.message) : String(err));
// Don't gate recording on an AnalyserNode "is audio flowing" check: in the iOS PWA it read
// pure silence for 8s while MediaRecorder captured every word (counted aloud: 1–18 all
// transcribed, detector fired on its timeout at "fifteen").
// A Bluetooth earbud mic records narrowband call audio that transcribes badly, so the
// built-in mic is used whenever the device lists one. Labels only exist once mic permission
// is granted, so the first take may acquire the default and then switch.
const MIC_AUDIO = { echoCancellation: true, noiseSuppression: true };
const BUILT_IN_MIC = /iphone|ipad|built-in|internal/i;
/** What a mic failure looked like on the device, for the trace. */
export async function micState() {
  const track = mic.stream && mic.stream.getAudioTracks()[0];
  const permission = await navigator.permissions?.query({ name: "microphone" }).then(
    (p) => p.state,
    (err) => {
      traceCatch(err);
      return "n/a";
    },
  );
  const inputs = await navigator.mediaDevices.enumerateDevices().then(
    (ds) => ds.filter((x) => x.kind === "audioinput").map((x) => x.label),
    (err) => {
      traceCatch(err);
      return [];
    },
  );
  return {
    permission,
    visible: document.visibilityState,
    kept: track ? `${track.label}: ${track.readyState}${track.muted ? ", muted" : ""}` : "none",
    inputs,
  };
}
export async function ensureMic() {
  let track = mic.stream && mic.stream.getAudioTracks()[0];
  // iOS can mute the kept stream (seen after the app sat in the background) and leave it
  // muted: still "live", no orange mic dot, and it records silence until the app restarts.
  // Only a fresh getUserMedia gets the mic back.
  if (!track || track.readyState !== "live" || track.muted || mic.hidden) {
    mic.hidden = false;
    if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
    mic.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC_AUDIO });
    track = mic.stream.getAudioTracks()[0];
    if (!track) throw new Error("it gave no audio track");
    if (track.muted) throw new Error("another app is using it");
  }
  const inputs = (
    await navigator.mediaDevices.enumerateDevices().catch((err) => {
      traceCatch(err);
      return [];
    })
  ).filter((d) => d.kind === "audioinput");
  const builtIn = inputs.find((d) => BUILT_IN_MIC.test(d.label));
  // An earbud take with no built-in mic listed to switch to (2 Galaxy Buds takes so far).
  if (!builtIn && !BUILT_IN_MIC.test(track.label)) dtrace("no-built-in-mic", { using: track.label, inputs: inputs.map((d) => d.label) });
  if (!builtIn || track.getSettings().deviceId === builtIn.deviceId) return;
  try {
    const switched = await navigator.mediaDevices.getUserMedia({ audio: { ...MIC_AUDIO, deviceId: { exact: builtIn.deviceId } } });
    mic.stream?.getTracks().forEach((t) => t.stop());
    mic.stream = switched;
  } catch (err) {
    traceCatch(err);
    dtrace("mic-switch-failed", { error: errorText(err) }); // keep the working stream
  }
}
// The take's voice level (0–1), drawn as the composer button's ring. Display only, never a
// gate (the analyser above read silence while the recorder heard every word).
export const micLevel = signal(0);
export const meter = { ctx: /** @type {AudioContext | null} */ (null), state: "" };
// A fresh AudioContext per take, made and resumed in the tap before it awaits the mic (iOS
// runs one only from a gesture). One kept for the page's life went on reading "running" while
// its analyser got zeros, in streaks of takes until a reload: peak 0 on 42 of 82 takes.
export function unlockMeter() {
  try {
    if (meter.ctx)
      meter.ctx.close().catch((err) => {
        traceCatch(err);
      });
    meter.ctx = new AudioContext();
    meter.ctx.resume().catch((err) => {
      traceCatch(err);
    });
  } catch (err) {
    traceCatch(err);
    meter.ctx = null;
  }
}
/**
 * Starts driving `micLevel` from `stream`; the returned stop() gives the take's peak level.
 * @param {MediaStream} stream
 */
export function startMeter(stream) {
  try {
    const ctx = meter.ctx;
    if (!ctx) throw new Error("no AudioContext"); // unlockMeter failed; the catch traces it
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    let raf = 0;
    let level = 0;
    let peak = 0;
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const db = 10 * Math.log10(sum / buf.length + 1e-12);
      const target = Math.min(1, Math.max(0, (db + 60) / 45)); // -60 dBFS reads silent, -15 full
      level += (target - level) * (target > level ? 0.5 : 0.12); // quick rise, slow fall
      peak = Math.max(peak, target);
      micLevel.value = level;
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelAnimationFrame(raf);
      src.disconnect();
      meter.state = ctx.state; // what the context claimed while it heard nothing
      ctx.close().catch((err) => {
        traceCatch(err);
      });
      micLevel.value = 0;
      return peak;
    };
  } catch (err) {
    traceCatch(err);
    dtrace("meter-error", { error: errorText(err) });
    return () => null;
  }
}
// A live mic doesn't hold off iOS auto-lock — only touches do — so a hands-off take hit the
// lock mid-sentence. Requested inside the tap (before any await), released when the take ends;
// iOS drops it on its own when the app is hidden, which finishes the take anyway.
export function holdScreenAwake() {
  const lock = navigator.wakeLock
    ? navigator.wakeLock.request("screen").catch((/** @type {unknown} */ err) => {
        traceCatch(err);
        return (dtrace("wake-lock-failed", { error: errorText(err) }), null);
      })
    : (dtrace("wake-lock-failed", { error: "unsupported" }), Promise.resolve(null));
  return () =>
    void lock.then(
      (l) =>
        l &&
        l.release().catch((err) => {
          traceCatch(err);
        }),
    );
}
/**
 * @param {MediaStream} stream
 * @returns {{ mimeType: string, stop: () => Promise<{ blob: Blob, why: string, chunks: number, state: RecordingState }> }}
 */
export function startRecorder(stream) {
  const mimeType = ["audio/mp4", "audio/webm;codecs=opus"].find((m) => MediaRecorder.isTypeSupported(m)) || "";
  const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  /** @type {Blob[]} */
  const chunks = [];
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  rec.start(1000); // timesliced: an un-sliced Safari WebM recording once kept only its 5-byte tail
  return {
    mimeType: rec.mimeType || mimeType,
    // Never wait on `onstop` alone: if Safari doesn't fire it, the chunks already
    // delivered (one per second) are the recording.
    stop: () =>
      new Promise((resolve) => {
        let done = false;
        const finish = (/** @type {string} */ why) => {
          if (done) return;
          done = true;
          resolve({ blob: new Blob(chunks, { type: rec.mimeType || mimeType }), why, chunks: chunks.length, state: rec.state });
        };
        rec.onstop = () => finish("onstop");
        setTimeout(() => finish("timeout"), 1500);
        try {
          rec.stop();
        } catch (err) {
          traceCatch(err);
          finish(`threw:${errorText(err)}`);
        }
      }),
  };
}
// The word swaps cleanup made ("myatron → Maestro"), ignoring punctuation/case-only edits
// and restructuring — dropped fillers and spoken list markers ("Number one is → 1.") would
// otherwise flash after nearly every dictation.
/** @param {string} a @param {string} b */
export function wordChanges(a, b) {
  const x = a.split(/\s+/).filter(Boolean);
  const y = b.split(/\s+/).filter(Boolean);
  const L = Array.from({ length: x.length + 1 }, () => Array.from({ length: y.length + 1 }, () => 0));
  const lcs = (/** @type {number} */ i, /** @type {number} */ j) => L[i]?.[j] ?? 0;
  for (let i = x.length - 1; i >= 0; i--) {
    const row = L[i] ?? [];
    for (let j = y.length - 1; j >= 0; j--) row[j] = x[i] === y[j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
  }
  const norm = (/** @type {string} */ s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  let del = [];
  /** @type {string[]} */
  let ins = [];
  const flush = () => {
    if (del.length && del.length <= 4 && /\p{L}/u.test(ins.join(" ")) && norm(del.join(" ")) !== norm(ins.join(" ")))
      out.push(`${del.join(" ")} → ${ins.join(" ")}`);
    del = [];
    ins = [];
  };
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    const xi = x[i],
      yj = y[j];
    if (xi !== undefined && xi === yj) {
      flush();
      i++;
      j++;
    } else if (yj !== undefined && (xi === undefined || lcs(i, j + 1) >= lcs(i + 1, j))) {
      ins.push(yj);
      j++;
    } else {
      if (xi !== undefined) del.push(xi);
      i++;
    }
  }
  flush();
  return out;
}
