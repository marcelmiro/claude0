// Reply documents, in the thread and on the read-only report page. Keep inbox, push and stream
// imports out of this graph: even their page-hide listeners change session state.
import { render } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { html, md } from "./markup.js";
import { alignNumbers, chartHover, chartTap } from "./charts.js";
import { FigureCaption, Lightbox } from "./lightbox.js";
import { lightbox, transcript } from "./state.js";
import { REPORT_ID, reportParts, SMALL_IMAGE_WIDTH } from "./report-parts.js";
import { bridgeJson } from "./bridge-json.js";
import { noteTraceHeader, sendCaughtWith, traceCatch } from "./trace.js";

/** @typedef {(e: import("./markup.js").ElementEvent<MouseEvent>, text: string) => unknown} OnTap a tap in rendered markdown */

/** @param {MouseEvent} e @returns {boolean} the tap was on a drawing, which opens full size */
function openDrawing(e) {
  const img = e.target instanceof HTMLImageElement && e.target.closest(".drawing") ? e.target : null;
  if (img) lightbox.value = { src: img.src };
  return !!img;
}

/** @param {{ text: string, width: number, onTap?: OnTap, said?: number }} props */
function Prose({ text, width, onTap, said }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const out = md(text, width);
  useLayoutEffect(() => alignNumbers(ref.current), [out]);
  return html`<div ref=${ref} class="bubble md doc" data-said=${said}
    onClick=${(/** @type {import("./markup.js").ElementEvent<MouseEvent>} */ e) => (chartTap(e) || openDrawing(e) ? e.preventDefault() : onTap?.(e, text))}
    onPointerOver=${chartHover} onPointerLeave=${chartHover}
    dangerouslySetInnerHTML=${{ __html: out }}></div>`;
}

/** Shown before, so in the browser's cache: drawn again with the page, not after it. @type {Set<string>} */
const seen = new Set();
/** @param {{ src: string, number: number, image: import("../../types").ReportImage | undefined, caption: string }} props */
function Figure({ src, number, image, caption }) {
  const [state, setState] = useState(/** @returns {"loading" | "ready" | "failed"} */ () => (seen.has(src) ? "ready" : "loading"));
  const [known] = useState(state === "ready");
  const small = `${src}?small`;
  // Its density makes it as large as the whole image, so swapping them moves nothing.
  const open = () => {
    const density = Math.min(1, SMALL_IMAGE_WIDTH / (image?.width ?? SMALL_IMAGE_WIDTH));
    lightbox.value = { src, small: `${small} ${density}x`, figure: { number, caption } };
  };
  return html`<figure>
    ${
      !image
        ? html`<span class="imgmark">Loading image…</span>`
        : state === "failed"
          ? html`<span class="imgmark">Image unavailable</span>`
          : html`
      <button style=${`--ar: ${image.width / image.height}; --sar: ${Math.sqrt(image.width / image.height)}; --w: ${image.width / 2}px`} disabled=${state !== "ready"} onClick=${open}>
        <img fetchpriority="low" decoding=${known ? "sync" : "auto"} src=${small} width=${image.width} height=${image.height}
          alt=${caption || `Figure ${number}`} onLoad=${() => (seen.add(src), setState("ready"))} onError=${() => setState("failed")} />
      </button>`
    }
    <${FigureCaption} number=${number} caption=${caption}/>
  </figure>`;
}

/** @param {string} path */
async function fetchReport(path) {
  const response = await fetch(path, { signal: AbortSignal.timeout(15000) });
  noteTraceHeader(response);
  if (!response.ok) throw new Error("Report unavailable");
  return response;
}
/** @param {string} id @returns {Promise<import("../../types").ReportResponse>} */
const loadReport = async (id) => bridgeJson(await fetchReport(`/reports/${id}`));
/** Kept, so a conversation opened again has its figures at their size from the first frame. @type {Map<string, import("../../types").ReportImage[]>} */
const knownImages = new Map();
/** @param {string} id */
async function loadReportImages(id) {
  /** @type {import("../../types").ReportImages} */
  const { images } = await bridgeJson(await fetchReport(`/reports/${id}?images`));
  knownImages.set(id, images);
  return images;
}

/**
 * @param {{ id: string, parts: import("./report-parts.js").ReportPart[], images?: import("../../types").ReportImage[],
 *   width: number, onTap?: OnTap, said?: number }} props
 */
function Illustrated({ id, parts, images, width, onTap, said }) {
  const [loaded, setLoaded] = useState(images ?? transcript.value?.reports?.[id] ?? knownImages.get(id));
  useEffect(() => {
    if (!loaded)
      loadReportImages(id)
        .then(setLoaded)
        .catch((err) => {
          traceCatch(err);
          return setLoaded([]);
        });
  }, [id]);
  const remaining = new Set(loaded ? loaded.map((_, i) => i + 1) : parts.map((p) => p.number).filter((n) => n !== undefined));
  /** @type {import("./markup.js").Markup[]} */
  const blocks = [];
  /** @type {import("./markup.js").Markup[]} */
  let figures = [];
  function flush() {
    // preventDefault: a figure tap inside a Worked step note must not also toggle the step (report.js Step).
    if (figures.length)
      blocks.push(html`<div class="report-figures" onClick=${(/** @type {Event} */ e) => e.preventDefault()}>${figures}</div>`);
    figures = [];
  }
  /** @param {number} number @param {string} caption */
  function add(number, caption) {
    remaining.delete(number);
    const src = `/reports/${id}/${number}`;
    figures.push(html`<${Figure} key=${src} src=${src} number=${number} image=${loaded?.[number - 1]} caption=${caption}/>`);
  }
  for (const part of parts) {
    if (part.number && remaining.has(part.number)) add(part.number, part.text);
    else {
      flush();
      blocks.push(html`<${Prose} text=${part.number ? `Figure ${part.number}. ${part.text}` : part.text} width=${width} onTap=${onTap}/>`);
    }
  }
  for (const n of remaining) add(n, "");
  flush();
  return html`<div class="illustrated" data-said=${said} aria-busy=${!loaded}>${blocks}
    ${!loaded && !parts.some((p) => p.number) && html`<div class="imgmark">Loading images…</div>`}
    ${loaded?.length === 0 && html`<a class="imgmark" href=${"/?r=" + id} target="_blank" rel="noopener" onClick=${(/** @type {Event} */ e) => e.stopPropagation()}>Images unavailable · Open report</a>`}
  </div>`;
}

/** @param {{ text: string, width: number, onTap?: OnTap, said?: number }} props `said`: its turn, for Find (find.js) */
export function Doc({ text, width, onTap, said }) {
  const report = useMemo(() => reportParts(text, location.origin), [text]);
  if (!report) return html`<${Prose} text=${text} width=${width} onTap=${onTap} said=${said}/>`;
  return html`<${Illustrated} key=${report.id} id=${report.id} parts=${report.parts} width=${width} onTap=${onTap} said=${said}/>`;
}

/** @param {{ id: string, report: import("../../types").ReportResponse }} props */
function ReportPage({ id, report }) {
  const ref = useRef(/** @type {HTMLElement | null} */ (null));
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = new ResizeObserver(() => setWidth(el.clientWidth - 8));
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  const reply = reportParts(report.reply || "", report.origin);
  return html`<main class="scroll reports"><article ref=${ref}>
    ${report.prompt && html`<div class="bubble user">${report.prompt}</div>`}
    ${!reply && html`<p class="imgmark">The reply is unavailable. Showing saved images.</p>`}
    <${Illustrated} id=${id} images=${report.images} parts=${reply?.parts || []} width=${width}/>
  </article></main><${Lightbox}/>`;
}

/** @param {string} id */
export async function openReport(id) {
  // The report page loads without net.js, so it sends its caught errors itself.
  sendCaughtWith(fetch.bind(window));
  const app = document.getElementById("app");
  if (!app) return;
  app.classList.add("report-page");
  let page;
  try {
    if (!REPORT_ID.test(id)) throw new Error("Invalid report");
    const report = await loadReport(id);
    page = html`<${ReportPage} id=${id} report=${report}/>`;
  } catch (err) {
    traceCatch(err);
    page = html`<div class="center">Report unavailable or expired.<button onClick=${() => location.reload()}>Retry</button></div>`;
  }
  app.replaceChildren();
  render(page, app);
}
