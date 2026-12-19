// Transcript images, loaded once the app's own requests go quiet, and the lightbox.
import { useRef, useEffect, useState } from "preact/hooks";
import { effect } from "@preact/signals";
import { html } from "./markup.js";
import { lightbox, selectedId, transcript, transcriptFresh } from "./state.js";
import { API_TIMEOUT_MS, apiInFlight, apiSettledAt, onRequestSettled } from "./net.js";

// Transcript images load last: an image block renders as a skeleton until the open thread
// holds its full (not tail-sliced) transcript and no API request has been in flight for
// IMG_QUIET_MS (opening a session chains requests), then loads newest-first, two at a time.
// A failed load falls back to the "🖼 image" chip.
const IMG_QUIET_MS = 400;
let imgTimer = 0;
const imgWaiting = []; // start callbacks in mount order — newest last
let imgActive = 0;
const imgLoaded = new Set(); // srcs that loaded once: a re-mount shows them at once (HTTP cache)
function pumpImages() {
  const t = transcript.value;
  if (!transcriptFresh.value || !t || t.partial || apiInFlight > 0 || !imgWaiting.length) return;
  const wait = apiSettledAt + IMG_QUIET_MS - Date.now();
  if (wait > 0) {
    clearTimeout(imgTimer);
    imgTimer = setTimeout(pumpImages, wait);
    return;
  }
  while (imgActive < 2 && imgWaiting.length) {
    imgActive++;
    imgWaiting.pop()();
  }
}
effect(pumpImages); // re-check when the transcript lands or turns fresh
onRequestSettled(pumpImages); // and when the app's own requests go quiet

// A history image: skeleton → the image (tap for full-screen) via the low-priority loader
// (pumpImages), or the plain "🖼 image" chip when it can't be read back. Mount it keyed by
// `src`, not the ref alone: its phase and loader slot belong to one image, Detail stays
// mounted across session switches with turns keyed by index, and a fork shares its parent's
// record uuids (the seeded transcript is a copy).
export const imageSrc = (ref) => `/sessions/${encodeURIComponent(selectedId.value)}/image/${ref}`;
export function TranscriptImage({ src }) {
  const known = imgLoaded.has(src);
  const [phase, setPhase] = useState(known ? "loading" : "wait"); // wait → loading → shown | failed
  const holding = useRef(false); // owns one of the loader's slots
  const release = () => {
    if (!holding.current) return;
    holding.current = false;
    imgActive--;
    pumpImages();
  };
  useEffect(() => {
    if (known) return undefined;
    let hung = 0;
    const start = () => {
      holding.current = true;
      setPhase("loading");
      // An <img> has no abort timeout: a request lost to a tunnel black hole hangs for the
      // platform default, so give its slot back (it keeps loading) after the API timeout.
      hung = setTimeout(release, API_TIMEOUT_MS);
    };
    imgWaiting.push(start);
    pumpImages();
    return () => {
      clearTimeout(hung);
      const i = imgWaiting.indexOf(start);
      if (i >= 0) imgWaiting.splice(i, 1);
      release();
    };
  }, [src]);
  if (phase === "failed") return html`<div class="imgmark">🖼 image</div>`;
  return html`<div class=${"himg" + (phase === "shown" ? "" : " skel")}>
    ${
      phase !== "wait" &&
      html`<img
      src=${src}
      alt="image"
      fetchpriority="low"
      onLoad=${() => {
        imgLoaded.add(src);
        setPhase("shown");
        release();
      }}
      onError=${() => {
        setPhase("failed");
        release();
      }}
      onClick=${() => (lightbox.value = src)}
    />`
    }
  </div>`;
}

// Inset, framed and over a blurred app, so a screenshot of this same screen still reads as a
// preview; it eases in and out instead of flashing. Any tap closes it.
export function Lightbox() {
  const [closing, setClosing] = useState(false);
  if (!lightbox.value) return null;
  return html`<div
    class=${"lightbox" + (closing ? " closing" : "")}
    onClick=${() => setClosing(true)}
    onAnimationEnd=${(e) => {
      if (!closing || e.target !== e.currentTarget) return;
      setClosing(false);
      lightbox.value = null;
    }}
  >
    <img src=${lightbox.value} alt="image" />
    <button class="lightbox-x" aria-label="Close">×</button>
  </div>`;
}
