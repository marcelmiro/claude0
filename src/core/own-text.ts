/** Whether text in the box is a message that has already been sent (docs/pane-input.md). */
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { humanInput, maybeInput } from "./human-input";
import { jsonlLines } from "./jsonl-reader";
import { resolveTranscriptPaths } from "./last-turn";

export function bareText(text: string): string {
  return text.replace(/\[(?:Image|Pasted text) #\d+[^\]]*\]/g, "").replace(/\s+/g, "");
}

/** `usedDraft`: the draft the phone copied with "use". */
export function isUsedDraft(draft: string, outgoing: string | undefined, usedDraft: string | undefined): boolean {
  return (
    outgoing !== undefined &&
    usedDraft !== undefined &&
    sameText(draft, usedDraft) &&
    whitespaceFree(outgoing).includes(whitespaceFree(usedDraft))
  );
}

export function whitespaceFree(s: string): string {
  return s.replace(/\s+/g, "");
}

/** Line breaks in a capture are inferred, so they don't count. */
function sameText(a: string, b: string): boolean {
  const x = whitespaceFree(a);
  return x.length > 0 && x === whitespaceFree(b);
}

/** In non-space characters: a shorter draft is too generic to call a leftover. */
export const MIN_LEFTOVER_CHARS = 15;

/**
 * Claude puts submitted text back into the input on /rewind and on a pre-stream interrupt, and a
 * partial kill leaves a prefix. Discarding it loses nothing, since the prompt is still in the
 * transcript; stashing it would bring it back as a draft of the user's.
 */
export function isSubmittedText(draft: string, prompts: string[], scrolled = false): boolean {
  if (whitespaceFree(draft).length < MIN_LEFTOVER_CHARS) return false;
  return prompts.some((p) => shows(whitespaceFree(p), whitespaceFree(draft), scrolled));
}

/** Whether the box holds the start of `text`, or, scrolled, any of it. Both without whitespace: a capture's row wraps aren't the text's. */
export function shows(text: string, box: string, scrolled: boolean): boolean {
  return scrolled ? text.includes(box) : text.startsWith(box);
}

/**
 * On every branch: a rewound-away prompt is exactly the one /rewind puts back into the input. On an
 * error, the ones read so far, so an unmatched draft is stashed.
 */
export async function submittedPrompts(sessionId: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const path of await resolveTranscriptPaths(sessionId)) {
      for await (const line of jsonlLines(path)) {
        if (!maybeInput(line)) continue;
        const rec = parseRecord(line);
        const input = rec && humanInput(rec);
        if (input?.kind === "prompt" && input.text) out.push(input.text);
      }
    }
  } catch (err) {
    traceCatch(err);
  }
  return out;
}
