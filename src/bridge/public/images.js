import { useRef, useEffect, useState } from "preact/hooks";
import { effect } from "@preact/signals";
import { html } from "./markup.js";
import { lightbox, selectedId, transcript, transcriptFresh } from "./state.js";
import { API_TIMEOUT_MS, apiInFlight, apiSettledAt, onRequestSettled } from "./net.js";

// Images load last, newest first: once the full transcript is in and no API request has been in flight
// for IMG_QUIET_MS, since opening a session chains requests.
const IMG_QUIET_MS = 400;
let imgTimer = 0;
/** @type {(() => void)[]} */
const imgWaiting = []; // start callbacks, newest last
let imgActive = 0;
/** @type {Set<string>} */
const imgLoaded = new Set(); // srcs in the HTTP cache: a re-mount shows them at once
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
    imgWaiting.pop()?.();
  }
}
effect(pumpImages);
onRequestSettled(pumpImages);

// Mount TranscriptImage keyed by `src`, not the ref alone: its phase and loader slot belong to one
// image, Detail stays mounted across session switches with turns keyed by index, and a fork shares its
// parent's record uuids.
export const imageSrc = (/** @type {string} */ ref) => `/sessions/${encodeURIComponent(String(selectedId.value))}/image/${ref}`;
/** @param {{ src: string }} props */
export function TranscriptImage({ src }) {
  const known = imgLoaded.has(src);
  const [phase, setPhase] = useState(/** @returns {"wait" | "loading" | "shown" | "failed"} */ () => (known ? "shown" : "wait"));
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
      // An <img> has no abort timeout: a request lost in the tunnel hangs for the platform default, so
      // give its slot back after the API timeout (it keeps loading).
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
  if (phase === "failed") return html`<div class="imgmark">Image unavailable</div>`;
  return html`<div class=${"himg" + (phase === "shown" ? "" : " skel")}>
    ${
      phase !== "wait" &&
      html`<img
      src=${src}
      alt="image"
      fetchpriority="low"
      decoding=${known ? "sync" : "auto"}
      onLoad=${() => {
        imgLoaded.add(src);
        setPhase("shown");
        release();
      }}
      onError=${() => {
        setPhase("failed");
        release();
      }}
      onClick=${() => (lightbox.value = { src })}
    />`
    }
  </div>`;
}

/** What went with a message: its images side by side, then its files. @param {{ images: unknown[], files: string[] }} props */
export const Attached = ({ images, files }) => html`
  ${images.length > 0 && html`<div class=${`atts${images.length === 4 ? " four" : images.length > 1 ? " many" : ""}`}>${images}</div>`}
  ${files.length > 0 && html`<div class="atts">${files.map((n) => html`<${FileMark} key=${n} name=${n} />`)}</div>`}
`;

/** A file that went with a message, by its name. @param {{ name: string, children?: unknown }} props */
export const FileMark = ({ name, children }) =>
  html`<div class="imgmark"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5l-8.2 8.2a5.3 5.3 0 0 1-7.5-7.5L12.7 3.8a3.5 3.5 0 0 1 5 5l-8.3 8.3a1.8 1.8 0 0 1-2.5-2.5L14.5 7" /></svg>${name}${children}</div>`;
