/**
 * Web Push (RFC 8030/8291/8292) on Bun's WebCrypto. What may go in a payload: `pushPayloadFor`
 * (core/notifications.ts).
 */

import { readdirSync, readFileSync } from "node:fs";
import { configCache, PATHS } from "./config";
import { updateFile } from "./shared-file";
import type { StoredSubscription, PushPayload, EncryptSeams } from "../types";
import { has, isRecord, parseJson, recordOf } from "./parse";
import { traceCatch } from "./debug";
import { PUSHED_TTL_MS } from "../shared/tap-target.js";

/** Bytes backed by a plain ArrayBuffer: what WebCrypto and fetch accept as a BufferSource. */
type Bytes = Uint8Array<ArrayBuffer>;

const VAPID_PATH = `${PATHS.dir}/push-vapid.json`;
const SUBS_PATH = `${PATHS.dir}/push-subscriptions.json`;

/**
 * `consumers/<deviceId>`: the bridge touches it on every heartbeat while the device is in use, and
 * unlinks it on the goodbye beacon. The monitor takes one under 40s old as "someone is there, don't push".
 */
export const CONSUMERS_DIR = `${PATHS.dir}/consumers`;

/**
 * Device ids come from clients and end up in file paths: only short alphanumeric-hyphen ones pass
 * (crypto.randomUUID's shape), so a crafted one can't traverse.
 */
export function isValidDeviceId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id);
}

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(s, "base64url"));
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

function parseSubscriptions(v: unknown): Record<string, StoredSubscription> {
  const subs: Record<string, StoredSubscription> = {};
  if (isRecord(v))
    for (const [deviceId, s] of Object.entries(v)) {
      const keys = isRecord(s) ? s.keys : undefined;
      if (isRecord(s) && has(s, "endpoint", "string") && isRecord(keys) && has(keys, "p256dh", "string") && has(keys, "auth", "string"))
        subs[deviceId] = { endpoint: s.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
    }
  return subs;
}

const readSubscriptions = () => parseSubscriptions(readJson(SUBS_PATH));

/** Change the subscriptions as they are on disk now: the bridge adds one while a push from the monitor can drop another. */
function updateSubscriptions(change: (subs: Record<string, StoredSubscription>) => void): void {
  updateFile(SUBS_PATH, (text) => {
    const subs = parseSubscriptions(text === null ? null : parseJson(text));
    change(subs);
    return { save: JSON.stringify(subs, null, 2), result: undefined };
  });
}

export function saveSubscription(deviceId: string, sub: StoredSubscription): void {
  try {
    updateSubscriptions((subs) => (subs[deviceId] = sub));
  } catch (err) {
    traceCatch(err);
    // Non-fatal — the device just won't receive pushes until it resubscribes.
  }
}

export function getSubscription(deviceId: string): StoredSubscription | null {
  return readSubscriptions()[deviceId] ?? null;
}

export function listDeviceIds(): string[] {
  return Object.keys(readSubscriptions());
}

export function removeSubscription(deviceId: string): void {
  try {
    updateSubscriptions((subs) => delete subs[deviceId]);
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * What was pushed to a device lately, so the page can work out which notification was tapped
 * (shared/tap-target.js). The service worker can't hand it over: iOS fires `notificationclick` only
 * on a cold launch, and a warm-resumed page reads a stale CacheStorage snapshot.
 */
export const PUSHED_DIR = `${PATHS.dir}/pushed`;

const pushedPath = (deviceId: string) => `${PUSHED_DIR}/${deviceId}.json`;

/** How long the file keeps one: `passOnAlerts` needs it past the time a tap can be told from it. */
const PUSHED_KEPT_MS = 30 * 60_000;

function recentPushes(text: string | null, now: number, maxAge: number): Record<string, number> {
  const all = (text === null ? undefined : recordOf(parseJson(text), "number")) ?? {};
  return Object.fromEntries(Object.entries(all).filter(([, at]) => now - at <= maxAge));
}

/** As long as a device keeps an alert that `open` doesn't name (sw.js, OPEN_LAG_MS): it can still be tapped. */
const OPEN_LAG_MS = 10_000;

/** `open`: the sessions whose alerts stay. The device closes the others, which must not read as taps. */
export function recordSentPush(deviceId: string, sessionId: string, now = Date.now(), open?: string[]): void {
  if (!isValidDeviceId(deviceId) || !sessionId) return;
  try {
    updateFile(pushedPath(deviceId), (text) => ({
      save: JSON.stringify({
        ...Object.fromEntries(
          Object.entries(recentPushes(text, now, PUSHED_KEPT_MS)).filter(
            ([id, at]) => !open || open.includes(id) || at >= now - OPEN_LAG_MS,
          ),
        ),
        [sessionId]: now,
      }),
      result: undefined,
    }));
  } catch (err) {
    traceCatch(err);
    // Non-fatal — the tap just won't be attributable to a session.
  }
}

/** Each push sent since this process last asked. The monitor sends them, and its output goes nowhere. */
export function pushesSentSince(after: number): { device: string; session: string; at: number }[] {
  try {
    return readdirSync(PUSHED_DIR).flatMap((name) => {
      const sent = recordOf(readJson(`${PUSHED_DIR}/${name}`), "number") ?? {};
      return Object.entries(sent).flatMap(([session, at]) => (at > after ? [{ device: name.replace(/\.json$/, ""), session, at }] : []));
    });
  } catch (err) {
    traceCatch(err);
    return []; // none sent yet
  }
}

/** Session id to when its last alert went to this device. */
export function sentPushes(deviceId: string, now = Date.now()): Record<string, number> {
  try {
    return recentPushes(readFileSync(pushedPath(deviceId), "utf8"), now, PUSHED_KEPT_MS);
  } catch (err) {
    traceCatch(err);
    return {};
  }
}

/** Emptied on read, so one push is never attributed to two foregrounds. */
export function takeRecentPushes(deviceId: string, now = Date.now()): Record<string, number> {
  if (!isValidDeviceId(deviceId)) return {};
  try {
    return updateFile(pushedPath(deviceId), (text) => ({
      save: text === null ? null : "{}",
      result: recentPushes(text, now, PUSHED_TTL_MS),
    }));
  } catch (err) {
    traceCatch(err);
    return {};
  }
}

interface VapidFile {
  publicKey: string; // base64url, 65-byte uncompressed P-256 point
  privateJwk: JsonWebKey;
}

export async function getVapidPublicKey(): Promise<string> {
  return (await loadOrCreateVapid()).publicKey;
}

/**
 * Throws when the keypair can't be generated or saved: a key that doesn't outlive the process would
 * let clients subscribe against one the next monitor tick can't sign with.
 */
async function loadOrCreateVapid(): Promise<VapidFile> {
  const existing = parseVapid(readJson(VAPID_PATH));
  if (existing) return existing;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const created: VapidFile = {
    publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
  // A pair already on disk wins over the new one: another process just created it, or the read
  // above failed. A second keypair would silently end every device's subscription.
  return updateFile(VAPID_PATH, (text) => {
    const onDisk = text === null ? null : parseVapid(parseJson(text));
    return onDisk ? { save: null, result: onDisk } : { save: JSON.stringify(created, null, 2), result: created };
  });
}

/** The JWK object is passed to importKey as written, so its fields stay WebCrypto's to check. */
function parseVapid(v: unknown): VapidFile | null {
  return isRecord(v) && has(v, "publicKey", "string") && v.publicKey && isRecord(v.privateJwk)
    ? { publicKey: v.publicKey, privateJwk: v.privateJwk }
    : null;
}

export async function vapidAuthHeader(endpointOrigin: string, contact: string | null, nowMs: number = Date.now()): Promise<string> {
  const vapid = await loadOrCreateVapid();
  const key = await crypto.subtle.importKey("jwk", vapid.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const enc = (obj: unknown) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const signing = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({
    aud: endpointOrigin,
    exp: Math.floor(nowMs / 1000) + 12 * 3600,
    // RFC 8292: sub is a SHOULD — omitted when no contact is known.
    ...(contact === null ? {} : { sub: contact }),
  })}`;
  // WebCrypto ECDSA emits raw r||s (64 bytes) — exactly the JWS ES256 format.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signing)));
  return `vapid t=${signing}.${b64url(sig)}, k=${vapid.publicKey}`;
}

async function hkdf(ikm: Bytes, salt: Bytes, info: Bytes, bits: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits));
}

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * The full aes128gcm body: header (salt ‖ rs ‖ idlen ‖ sender public key) ‖ ciphertext. `seams`
 * fixes the salt and the sender keys for the RFC 8291 §5 test vector; leave it out for fresh ones
 * per push.
 */
export async function encryptPayload(plaintext: Bytes, p256dh: Bytes, auth: Bytes, seams: EncryptSeams = {}): Promise<Bytes> {
  const uaPublic = await crypto.subtle.importKey("raw", p256dh, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const sender = seams.senderKeys ?? (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]));
  const asPublicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey));
  const salt = seams.salt ?? crypto.getRandomValues(new Uint8Array(16));

  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublic }, sender.privateKey, 256));

  const text = (s: string) => new TextEncoder().encode(s);
  // RFC 8291: IKM = HKDF(salt=auth, ecdh_secret, "WebPush: info" ‖ 0x00 ‖ ua_public ‖ as_public)
  const ikm = await hkdf(ecdhSecret, auth, concat(text("WebPush: info\0"), p256dh, asPublicRaw), 256);
  // RFC 8188: CEK + nonce from the record salt
  const cek = await hkdf(ikm, salt, text("Content-Encoding: aes128gcm\0"), 128);
  const nonce = await hkdf(ikm, salt, text("Content-Encoding: nonce\0"), 96);

  // Single (last) record: plaintext ‖ 0x02 delimiter
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, concat(plaintext, new Uint8Array([0x02]))),
  );

  // Header: salt(16) ‖ rs=4096 (uint32 BE) ‖ idlen=65 ‖ as_public(65)
  const header = concat(salt, new Uint8Array([0, 0, 0x10, 0, asPublicRaw.length]), asPublicRaw);
  return concat(header, ciphertext);
}

/**
 * VAPID `sub`: who runs this install, for the push services. `notifications.pushContact` when set,
 * else the git email.
 */
let vapidContact: string | null | undefined;
async function resolveVapidContact(): Promise<string | null> {
  if (vapidContact !== undefined) return vapidContact;
  const configured = configCache().notifications.pushContact?.trim();
  if (configured) {
    return (vapidContact = /^(mailto:|https:)/i.test(configured) ? configured : `mailto:${configured}`);
  }
  try {
    const email = (await Bun.$`git config user.email`.quiet().text()).trim();
    return (vapidContact = email ? `mailto:${email}` : null);
  } catch (err) {
    traceCatch(err);
    return (vapidContact = null);
  }
}

/**
 * 401/403 (a VAPID mismatch, such as a regenerated key) and 404/410 (subscription gone) drop the
 * subscription, so the device subscribes again on the next app open. The 3s abort keeps a slow push
 * service from stalling the monitor tick.
 * True only when the push service accepted the push: a caller that dedupes must mark it sent on
 * true alone, or a failed send loses the notification.
 */
export async function sendWebPush(deviceId: string, payload: PushPayload): Promise<boolean> {
  try {
    const sub = getSubscription(deviceId);
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return false;

    const sentAt = Date.now();
    const body = await encryptPayload(
      new TextEncoder().encode(JSON.stringify({ ...payload, sentAt } satisfies PushPayload)),
      fromB64url(sub.keys.p256dh),
      fromB64url(sub.keys.auth),
    );
    const auth = await vapidAuthHeader(new URL(sub.endpoint).origin, await resolveVapidContact());

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(sub.endpoint, {
        method: "POST",
        headers: {
          Authorization: auth,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "86400",
          Urgency: "high",
        },
        body,
        signal: controller.signal,
      });
      if ([401, 403, 404, 410].includes(res.status)) removeSubscription(deviceId);
      else if (res.ok && payload.sessionId) recordSentPush(deviceId, payload.sessionId, sentAt, payload.open);
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    traceCatch(err);
    return false;
  }
}
