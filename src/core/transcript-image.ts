/**
 * Claude Code keeps an image base64-inlined in its transcript record. The phone gets only a `ref`
 * to it, "<record uuid>/<block index>" (`toBlock` in core/transcript.ts).
 */
import { completeLines } from "./jsonl-reader";
import { isValidSessionId, resolveTranscriptPaths } from "./last-turn";
import { parseRecord } from "./claude-formats";
import { type RecordPlace, imageRecordPlace } from "./session-transcript";
import { traceCatch } from "./debug";

const MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface TranscriptImage {
  bytes: Uint8Array<ArrayBuffer>;
  mediaType: string;
}

export async function readTranscriptImage(sessionId: string, ref: string, projectsDir?: string): Promise<TranscriptImage | null> {
  const m = ref.match(/^([A-Za-z0-9-]{1,100})\/(\d{1,3})$/);
  if (!m || !isValidSessionId(sessionId)) return null;
  const uuid = m[1]!;
  const index = Number(m[2]);
  try {
    // Newest file first: an image is most often in the live file.
    const files = (await resolveTranscriptPaths(sessionId, projectsDir)).toReversed().map((path) => ({ path, from: 0 }));
    // The phone got the ref from a read that noted the record's place: no need to walk the file for it.
    const place = await imageRecordPlace(sessionId, uuid);
    const places: (Omit<RecordPlace, "to"> & { to?: number })[] = place ? [place, ...files] : files;
    for (const { path, from, to } of places) {
      for await (const { line } of completeLines(path, { from, to, images: true })) {
        if (!line.includes(uuid)) continue;
        const record = parseRecord(line);
        if (!record) continue;
        if (record.uuid !== uuid) continue; // a child naming it as parentUuid
        // A queued_command absorbed mid-turn carries its images in its attachment's prompt.
        const content = record.message?.content ?? record.attachment?.prompt;
        const block = Array.isArray(content) ? content[index] : undefined;
        const src = block?.type === "image" ? block.source : undefined;
        if (src?.type !== "base64" || typeof src.data !== "string" || typeof src.media_type !== "string") return null;
        if (!MEDIA_TYPES.has(src.media_type)) return null;
        return { bytes: new Uint8Array(Buffer.from(src.data, "base64")), mediaType: src.media_type };
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return null;
}
