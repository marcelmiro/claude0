/** The device its owner used last: every alert goes there (docs/notifications.md § Where an alert goes, ADR 40). */
import { readFileSync } from "node:fs";
import { PATHS } from "./config";
import { traceCatch } from "./debug";
import { has, isRecord, parseJson, str } from "./parse";
import { updateFile } from "./shared-file";
import { getSubscription, listDeviceIds } from "./web-push";
import type { Written } from "../types";

export const LAST_DEVICE = `${PATHS.dir}/last-device.json`;

interface LastDevice {
  deviceId: string;
  /** When it was used, in epoch ms. */
  at: number;
  /** The phone used last. */
  phone?: string;
}

function parseLastDevice(text: string | null): LastDevice | null {
  const v = text === null ? null : parseJson(text);
  return isRecord(v) && has(v, "deviceId", "string") && has(v, "at", "number")
    ? ({ deviceId: v.deviceId, at: v.at, phone: str(v.phone) } satisfies Written<LastDevice>)
    : null;
}

/**
 * A device without a push subscription is left out: an alert to it would be lost. An older report than the one held is
 * too: a page that reconnects by itself says when it was last used, and must not take the alerts back.
 */
export function deviceUsed(deviceId: string, at: number, isPhone = false): void {
  try {
    if (!getSubscription(deviceId)) return;
    updateFile(LAST_DEVICE, (text) => {
      const held = parseLastDevice(text);
      const phone = isPhone ? deviceId : held?.phone;
      const newest = held && held.at >= at ? held : { deviceId, at };
      if (newest === held && held.phone === phone) return { save: null, result: undefined };
      return { save: JSON.stringify({ deviceId: newest.deviceId, at: newest.at, phone } satisfies Written<LastDevice>), result: undefined };
    });
  } catch (err) {
    traceCatch(err);
  }
}

function read(): LastDevice | null {
  try {
    return parseLastDevice(readFileSync(LAST_DEVICE, "utf8"));
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/** Any subscribed one when nothing was used yet, or the last one has lost its subscription. */
export function lastDevice(): string | null {
  const held = read();
  return held && getSubscription(held.deviceId) ? held.deviceId : (listDeviceIds().at(-1) ?? null);
}

/** The phone an alert ignored on another device is passed on to, and when anything was last used. Null when a phone is
 *  what was used last. */
export function phoneElsewhere(): { phone: string; usedAt: number } | null {
  const held = read();
  if (!held?.phone || held.phone === held.deviceId || !getSubscription(held.phone)) return null;
  return { phone: held.phone, usedAt: held.at };
}
