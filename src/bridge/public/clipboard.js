import { flashCopied, flashError } from "./feedback.js";
import { traceCatch } from "./trace.js";

/** @param {string | null | undefined} text */
export async function copyText(text) {
  // Not a full trim: a code block's first-line indent is content (YAML, Python).
  text = (text || "").replace(/^\n+/, "").trimEnd();
  if (!text) return false;
  let ok = false;
  // Tried first: iOS `execCommand` returns true even when it copied nothing.
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (err) {
      traceCatch(err);
      ok = false;
    }
  }
  if (!ok) ok = legacyCopy(text);
  if (ok) flashCopied();
  else flashError("copy failed");
  return ok;
}

/** The picture itself, as PNG: the one image format every app pastes. @param {string} src */
export async function copyImage(src) {
  const png = async () => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d")?.drawImage(img, 0, 0);
    const blob = await new Promise((/** @type {(b: Blob | null) => void} */ done) => canvas.toBlob(done, "image/png"));
    if (!blob) throw new Error("no image data");
    return blob;
  };
  try {
    // Handed over as a promise: Safari takes it only within the key press itself.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png() })]);
    flashCopied();
  } catch (err) {
    traceCatch(err);
    flashError("copy failed");
  }
}

// The only path on plain http, where navigator.clipboard is undefined. The iOS recipe (per clipboard.js): a
// `readonly` textarea so no keyboard opens, off-screen rather than opacity:0 (iOS won't copy from that),
// selected with BOTH a Range and setSelectionRange. 16px avoids an iOS zoom jump.
/** @param {string} text */
function legacyCopy(text) {
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.cssText = `position:absolute;left:-9999px;top:${window.scrollY || 0}px;font-size:16px;`;
    document.body.appendChild(el);
    const sel = window.getSelection();
    if (!sel) return false;
    const prior = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    el.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    if (prior) {
      sel.removeAllRanges();
      sel.addRange(prior);
    }
    return ok;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}
