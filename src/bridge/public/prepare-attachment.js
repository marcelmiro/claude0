/** A picked file made ready to send: photos are scaled down, a file over the limit is refused. */
import { flashError } from "./feedback.js";
import { MAX_FILE_BYTES } from "./net.js";
import { traceCatch } from "./trace.js";

const MAX_IMAGE_EDGE = 1568; // px; Claude's max useful resolution
// `imageOrientation:"from-image"` honours EXIF rotation: without it portrait photos arrive sideways.
/** @param {File} file */
async function downscale(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    /** @type {Blob | null} */
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
    return blob || file;
  } catch (err) {
    traceCatch(err);
    return file;
  }
}

// An image the browser can't decode (e.g. an SVG) goes up as a file: the bridge accepts only the image
// types it knows.
/**
 * @param {File} file
 * @returns {Promise<import("./failed-sends.js").HeldAttachment | null>}
 */
export async function prepareAttachment(file) {
  const blob = file.type.startsWith("image/") ? await downscale(file) : file;
  if (blob === file && file.size > MAX_FILE_BYTES) {
    flashError(`✗ ${file.name || "file"} is over 30MB`);
    return null;
  }
  return { kind: blob === file ? "file" : "image", blob, name: file.name || "file" };
}
