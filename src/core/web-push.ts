/**
 * Web Push (RFC 8030/8291/8292) on Bun's WebCrypto — no dependency.
 *
 * Replaces the single ntfy topic: each portkey device registers its own push
 * subscription (keyed by deviceId), and the monitor pushes only to the device
 * that drove the turn. Payloads stay non-sensitive (label + category) even
 * though Web Push is end-to-end encrypted.
 *
 * State files (the monitor is a fresh process per tick — everything reads from
 * disk, nothing caches in memory):
 * - `~/.config/claude0/push-vapid.json`      { publicKey: base64url raw P-256 point,
 *                                          privateJwk: JsonWebKey }
 * - `~/.config/claude0/push-subscriptions.json`  { [deviceId]: PushSubscriptionJSON }
 *
 * The RFC 8291 §5 test vector fixes the salt and the "ephemeral" sender keypair,
 * so `encryptPayload` accepts both as an optional seam; production callers omit
 * them and get fresh randomness per push.
 */

import { readFileSync } from "node:fs";
import { configCache, PATHS } from "./config";
import { updateFile } from "./shared-file";
import type { StoredSubscription, PushPayload, EncryptSeams } from "../types";
import { has, isRecord, parseJson, recordOf } from "./parse";
import { traceCatch } from "./debug";

/** Bytes backed by a plain ArrayBuffer: what WebCrypto and fetch accept as a BufferSource. */
type Bytes = Uint8Array<ArrayBuffer>;

const VAPID_PATH = `${PATHS.dir}/push-vapid.json`;
const SUBS_PATH = `${PATHS.dir}/push-subscriptions.json`;

/**
 * Per-device SSE liveness markers (`consumers/<deviceId>`): the bridge touches a
 * device's file on SSE connect + heartbeat and unlinks it on the goodbye beacon;
 * the monitor treats <40s-old as "this device is watching live — don't push".
 */
export const CONSUMERS_DIR = `${PATHS.dir}/consumers`;

/**
 * deviceIds come from clients and end up in file paths — accept only short
 * alphanumeric-hyphen ids (which covers crypto.randomUUID output, the shape
 * clients actually mint) so a crafted id can't traverse or collide.
 */
export function isValidDeviceId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id);
}

// ---------------------------------------------------------------------------
// base64url
// ---------------------------------------------------------------------------

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(s, "base64url"));
}

// ---------------------------------------------------------------------------
// Atomic JSON stores
// ---------------------------------------------------------------------------

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Subscription store
// ---------------------------------------------------------------------------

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

/** Every subscribed device id — for broadcast pushes (`claude0 notify`). */
export function listDeviceIds(): string[] {
  return Object.keys(readSubscriptions());
}

export function removeSubscription(deviceId: string): void {
  try {
    updateSubscriptions((subs) => delete subs[deviceId]);
  } catch (err) {
    traceCatch(err);
    // Non-fatal
  }
}

// ---------------------------------------------------------------------------
// Recent-push ledger — what the phone reads to attribute a notification tap
// ---------------------------------------------------------------------------

/**
 * Which sessions we pushed to a device lately, so the page can work out which
 * notification was tapped (it diffs this against the shade — see
 * shared/tap-target.js). The service worker cannot hand this over itself: iOS
 * fires `notificationclick` only on a cold launch, and a warm-resumed page reads
 * a STALE CacheStorage snapshot — measured on-device, the page saw `{}` 2.8s
 * after the worker's `cache.put` resolved. A network read has no cross-context
 * storage semantics to get this wrong, and the sender already knows what it sent.
 *
 * One file per device (like `consumers/`): the monitor writes, the bridge reads,
 * and a shared JSON file would lose a writer's slice on concurrent updates.
 */
export const PUSHED_DIR = `${PATHS.dir}/pushed`;
const PUSHED_TTL_MS = 120_000;

const pushedPath = (deviceId: string) => `${PUSHED_DIR}/${deviceId}.json`;

/** The ledger's entries still inside the TTL. */
function recentPushes(text: string | null, now: number): Record<string, number> {
  const all = (text === null ? undefined : recordOf(parseJson(text), "number")) ?? {};
  return Object.fromEntries(Object.entries(all).filter(([, at]) => now - at <= PUSHED_TTL_MS));
}

/** Append `sessionId` to the device's ledger, dropping entries past the TTL. */
export function recordSentPush(deviceId: string, sessionId: string, now = Date.now()): void {
  if (!isValidDeviceId(deviceId) || !sessionId) return;
  try {
    updateFile(pushedPath(deviceId), (text) => ({
      save: JSON.stringify({ ...recentPushes(text, now), [sessionId]: now }),
      result: undefined,
    }));
  } catch (err) {
    traceCatch(err);
    // Non-fatal — the tap just won't be attributable to a session.
  }
}

/**
 * Read the device's ledger and clear it. Emptied on read so one push can never be
 * attributed to two different foregrounds — a tap is consumed exactly once.
 */
export function takeRecentPushes(deviceId: string, now = Date.now()): Record<string, number> {
  if (!isValidDeviceId(deviceId)) return {};
  try {
    return updateFile(pushedPath(deviceId), (text) => ({ save: text === null ? null : "{}", result: recentPushes(text, now) }));
  } catch (err) {
    traceCatch(err);
    return {};
  }
}

// ---------------------------------------------------------------------------
// VAPID keypair (generated once, persisted; public key doubles as the client's
// applicationServerKey and the `k=` parameter of the Authorization header)
// ---------------------------------------------------------------------------

interface VapidFile {
  publicKey: string; // base64url, 65-byte uncompressed P-256 point
  privateJwk: JsonWebKey;
}

export async function getVapidPublicKey(): Promise<string> {
  return (await loadOrCreateVapid()).publicKey;
}

/**
 * Deliberately throws if generating or persisting the keypair fails: handing out
 * a key that won't survive the process would let clients subscribe against a key
 * the next monitor tick can't sign with. Callers own the failure (`sendWebPush`
 * swallows it; the `/push/vapid-key` route turns it into a 500).
 */
async function loadOrCreateVapid(): Promise<VapidFile> {
  const existing = parseVapid(readJson(VAPID_PATH));
  if (existing) return existing;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const created: VapidFile = {
    publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
  // Kept over the new pair when it turns out to exist: another process just created it, or the
  // read above failed. A second keypair would silently end every device's subscription.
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

/** `Authorization: vapid t=<ES256 JWT>, k=<public key>` for the endpoint's origin. */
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

// ---------------------------------------------------------------------------
// RFC 8291 payload encryption (aes128gcm, single record)
// ---------------------------------------------------------------------------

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
 * Encrypt `plaintext` for a subscription's (p256dh, auth) pair. Returns the full
 * aes128gcm body: header (salt ‖ rs ‖ idlen ‖ sender public key) ‖ ciphertext.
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

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

/**
 * VAPID `sub` contact — identifies this install's operator (the user, who runs the
 * push-sending bridge) to the push services. notifications.pushContact when set,
 * else the user's git email; a bare address gets `mailto:` prepended. Memoized per
 * process (the monitor is fresh per tick, so at most one git call per tick).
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
 * POST an encrypted push to `deviceId`'s subscription. No subscription ⇒ no-op.
 * 401/403 (VAPID mismatch — e.g. a regenerated key) and 404/410 (subscription
 * gone) prune the entry so the device auto-resubscribes on next app open.
 * 3s abort so a slow push service can't stall the monitor tick; errors swallowed.
 * Resolves true only when the push service accepted the push — callers that
 * dedupe must spend their once-per-episode flag on true alone, or a failed send
 * loses the notification.
 */
export async function sendWebPush(deviceId: string, payload: PushPayload): Promise<boolean> {
  try {
    const sub = getSubscription(deviceId);
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return false;

    const body = await encryptPayload(
      new TextEncoder().encode(JSON.stringify(payload)),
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
      // Ledger the delivery so a later tap can be attributed to this session.
      else if (res.ok && payload.sessionId) recordSentPush(deviceId, payload.sessionId);
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    traceCatch(err);
    // Non-fatal — reported as undelivered so a deduping caller retries next tick.
    return false;
  }
}
