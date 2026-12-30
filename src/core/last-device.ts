/** The device its owner used last: every alert goes there (docs/notifications.md § Where an alert goes, ADR 40). */
import { readFileSync } from "node:fs";
import { PATHS } from "./config";
import { traceCatch } from "./debug";
import { has, isRecord, parseJson } from "./parse";
import { updateFile } from "./shared-file";
import { getSubscription, listDeviceIds } from "./web-push";
import type { Written } from "../types";

export const LAST_DEVICE = `${PATHS.dir}/last-device.json`;

interface LastDevice {
  deviceId: string;
  /** When it was used, in epoch ms. */
  at: number;
}

function parseLastDevice(text: string | null): LastDevice | null {
  const v = text === null ? null : parseJson(text);
  return isRecord(v) && has(v, "deviceId", "string") && has(v, "at", "number") ? { deviceId: v.deviceId, at: v.at } : null;
}

/**
 * A device without a push subscription is left out: an alert to it would be lost. An older report than the one held is
 * too: a page that reconnects by itself says when it was last used, and must not take the alerts back.
 */
export function deviceUsed(deviceId: string, at: number): void {
  try {
    if (!getSubscription(deviceId)) return;
    updateFile(LAST_DEVICE, (text) => {
      const held = parseLastDevice(text);
      const save = held && held.at >= at ? null : JSON.stringify({ deviceId, at } satisfies Written<LastDevice>);
      return { save, result: undefined };
    });
  } catch (err) {
    traceCatch(err);
  }
}

/** Any subscribed one when nothing was used yet, or the last one has lost its subscription. */
export function lastDevice(): string | null {
  let held: LastDevice | null = null;
  try {
    held = parseLastDevice(readFileSync(LAST_DEVICE, "utf8"));
  } catch (err) {
    traceCatch(err);
  }
  return held && getSubscription(held.deviceId) ? held.deviceId : (listDeviceIds().at(-1) ?? null);
}
