/**
 * An image is pasted into a pane as its path; any other file goes in the message text as `[File:
 * <path>]` (shared/message-text.js). The bridge prunes the dir after 24h.
 */

import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { safeUploadName } from "../shared/message-text.js";
import { PATHS } from "./config";

// The accepted image types. The file name is always our own UUID, never the client's, so it can't
// traverse a path.
const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(bytes: Uint8Array): boolean {
  return PNG_MAGIC.every((byte, i) => bytes[i] === byte);
}

/** A saved file by what a message's ref says of it, "<uuid>/<name>"; null for anything else, or once it is pruned. */
export async function uploadedFile(path: string): Promise<Blob | null> {
  if (!/^[0-9a-f-]{36}\/[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(path)) return null;
  const file = Bun.file(`${PATHS.uploads}/${path}`);
  return (await file.exists()) ? file : null;
}

/** Null for a type outside the list. Throws on a failed write. */
export async function saveUploadedBytes(bytes: ArrayBuffer | Uint8Array, mime: string): Promise<string | null> {
  const ext = IMAGE_EXT[mime];
  if (!ext) return null;
  const dest = `${PATHS.uploads}/${randomUUID()}.${ext}`;
  await Bun.write(dest, bytes); // Bun.write creates the parent dir
  chmodSync(dest, 0o600); // screenshots can carry secrets
  return dest;
}

/**
 * The UUID dir keeps two same-named files apart while Claude still sees the real name. Throws on a
 * failed write.
 */
export async function saveUploadedFile(bytes: ArrayBuffer | Uint8Array, name: string): Promise<string> {
  const dir = `${PATHS.uploads}/${randomUUID()}`;
  const dest = `${dir}/${safeUploadName(name)}`;
  await Bun.write(dest, bytes); // Bun.write creates the parent dir
  chmodSync(dir, 0o700);
  chmodSync(dest, 0o600); // attachments can carry secrets
  return dest;
}
