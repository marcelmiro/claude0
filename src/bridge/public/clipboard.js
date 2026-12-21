// Copy to the clipboard: the Clipboard API on HTTPS, an execCommand fallback on plain http.
import { menuText } from "./state.js";
import { flashCopied, flashError } from "./feedback.js";
import { traceCatch } from "./trace.js";

// Copy that works on iPhone across origins. On a secure origin (HTTPS) the native Clipboard
// API actually writes; over plain http navigator.clipboard is undefined, so we fall back to
// an execCommand path (see legacyCopy). iOS only honors the clipboard at all over HTTPS.
/** @param {string | null | undefined} text */
export async function copyText(text) {
  // Not a full trim: a code block's first-line indent is content (YAML, Python).
  text = (text || "").replace(/^\n+/, "").trimEnd();
  if (!text) return false;
  let ok = false;
  // Prefer the native Clipboard API on a secure origin (HTTPS) — it actually writes. iOS
  // `execCommand` returns true even when it no-ops, so it can't be trusted as the primary.
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (err) {
      traceCatch(err);
      ok = false;
    }
  }
  if (!ok) ok = legacyCopy(text); // non-secure origins / older browsers (http desktop)
  if (ok) flashCopied();
  else flashError("✗ copy failed");
  return ok;
}

// Copy from an action sheet: copy, then dismiss the sheet.
/** @param {string} text */
export async function copyMessage(text) {
  await copyText(text);
  menuText.value = null;
}

// execCommand("copy") via an off-screen field — the only path on a non-secure origin
// (plain http over Tailscale), where navigator.clipboard is undefined. The iOS recipe
// (per clipboard.js): a `readonly` textarea (so no keyboard pops up), positioned off-screen
// rather than hidden via opacity:0 (iOS won't copy from a zero-opacity element), selected
// with BOTH a Range over the node AND setSelectionRange. 16px font avoids an iOS zoom jump.
/** @param {string} text */
function legacyCopy(text) {
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.cssText = `position:absolute;left:-9999px;top:${window.scrollY || 0}px;font-size:16px;`;
    document.body.appendChild(el);
    const sel = window.getSelection(); // the document's one Selection, as document.getSelection() returns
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
      sel.addRange(prior); // restore whatever the user had selected
    }
    return ok;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}
