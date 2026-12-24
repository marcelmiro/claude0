/**
 * Whether portkey or the terminal gave a session its latest input, so a push goes to the phone
 * only when the phone drove the turn (docs/notifications.md). The marker is matched by prompt
 * id and text, which survive the event log's rotation. A turn rotated out of the log reads as
 * "tui": a missed push beats a stuck "portkey".
 *
 * The markers end in `.json` because `reapDeadSessionFiles` (approval.ts) matches `<id>.json`.
 */

import { readFileSync, mkdirSync, unlinkSync } from "node:fs";
import { PATHS, writeAtomic } from "./config";
import { readEvents } from "./hook-events";
import { isInjectedText } from "./human-input";
import { getSubscription } from "./web-push";
import type { InputSource, Written } from "../types";
import { isRecord, parseJson, str } from "./parse";
import { traceCatch } from "./debug";

export const SOURCE_DIR = `${PATHS.dir}/source`;

interface SourceMarker {
  turnPromptId?: string;
  text?: string;
  /** The push target for this turn. */
  deviceId?: string;
}

function parseSourceMarker(text: string): Written<SourceMarker> | null {
  const v = parseJson(text);
  return isRecord(v) ? { turnPromptId: str(v.turnPromptId), text: str(v.text), deviceId: str(v.deviceId) } : null;
}

function markerPath(sessionId: string): string {
  return `${SOURCE_DIR}/${sessionId}.json`;
}

/**
 * Both anchors are written. A message sent mid-turn can be consumed inside the tool loop and
 * never fire its own UserPromptSubmit, so its text would never match: the current turn's
 * `prompt_id` covers it. The text covers a message that starts a new turn.
 */
export function markPortkeySource(sessionId: string, opts: { deviceId?: string; text?: string } = {}): void {
  try {
    mkdirSync(SOURCE_DIR, { recursive: true });
    const events = readEvents(sessionId);
    let turnPromptId: string | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.hook_event_name === "UserPromptSubmit" && events[i]!.prompt_id) {
        turnPromptId = events[i]!.prompt_id;
        break;
      }
    }
    const marker: Written<SourceMarker> = { deviceId: opts.deviceId ?? undefined, text: opts.text ?? undefined, turnPromptId };
    writeAtomic(markerPath(sessionId), JSON.stringify(marker));
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * Another device opened this session's thread and becomes the push target. The marker keeps its
 * anchors, so opening a thread never makes a terminal-driven session push. A device without a
 * push subscription never takes it: the push would be lost.
 */
export function handOverSource(sessionId: string, deviceId: string): void {
  try {
    if (!getSubscription(deviceId)) return;
    const marker = parseSourceMarker(readFileSync(markerPath(sessionId), "utf8"));
    if (!marker || marker.deviceId === deviceId) return;
    writeAtomic(
      markerPath(sessionId),
      JSON.stringify({ deviceId, text: marker.text, turnPromptId: marker.turnPromptId } satisfies Written<SourceMarker>),
    );
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * The two anchors compare against different prompts on purpose. `text` takes the latest prompt
 * a person typed: a background task finishing mid-turn logs its own UserPromptSubmit, which
 * would silently kill the turn-complete push, and `turnPromptId` can't save it, because the
 * marker is written before Claude logs the new turn and so names the previous one.
 * `turnPromptId` takes the latest prompt of any kind, the active turn: a message can be queued
 * into a task notification's turn.
 */
export function sourceForSession(sessionId: string): InputSource {
  let marker: SourceMarker | null = null;
  try {
    marker = parseSourceMarker(readFileSync(markerPath(sessionId), "utf8"));
  } catch (err) {
    traceCatch(err);
  }
  if (!marker) return { source: "tui" };

  const events = readEvents(sessionId);
  let lastUps: { prompt?: string; prompt_id?: string } | undefined; // any kind — the active turn
  let lastTyped: { prompt?: string; prompt_id?: string } | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.hook_event_name !== "UserPromptSubmit") continue;
    lastUps ??= e;
    if (!isInjectedText(e.prompt ?? "")) {
      lastTyped = e;
      break;
    }
  }

  const portkey: InputSource = { source: "portkey", deviceId: marker.deviceId };
  if (marker.text != null && lastTyped?.prompt?.trim() === marker.text.trim()) return portkey;
  if (marker.turnPromptId != null && lastUps?.prompt_id === marker.turnPromptId) return portkey;
  return { source: "tui" };
}

/** The user focused the pane in the terminal: later transitions must not push to a phone. */
export function clearSource(sessionId: string): void {
  try {
    unlinkSync(markerPath(sessionId));
  } catch (err) {
    traceCatch(err);
  }
}
