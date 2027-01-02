/**
 * The RFC 8291 §5 test vector's fixed salt and sender keys must reproduce the RFC's exact
 * ciphertext: that one equality pins ECDH, both HKDF stages, the record delimiter and the header
 * layout.
 */

import "../../test/helpers/home";
import { test, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { PATHS } from "./config";
import { recordOf } from "./parse";
import {
  b64url,
  fromB64url,
  encryptPayload,
  vapidAuthHeader,
  getVapidPublicKey,
  saveSubscription,
  getSubscription,
  removeSubscription,
  sendWebPush,
  pushesSentSince,
  takeRecentPushes,
  isValidDeviceId,
} from "./web-push";

beforeEach(() => {
  rmSync(`${PATHS.dir}/push-vapid.json`, { force: true });
  rmSync(`${PATHS.dir}/push-subscriptions.json`, { force: true });
});

// RFC 8291 §5, values verbatim.

const VECTOR = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  expected:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

async function vectorSenderKeys(): Promise<CryptoKeyPair> {
  const pub = fromB64url(VECTOR.asPublic); // 0x04 ‖ x(32) ‖ y(32)
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    x: b64url(pub.slice(1, 33)),
    y: b64url(pub.slice(33, 65)),
    d: VECTOR.asPrivate,
  };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  delete jwk.d;
  const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, []);
  return { privateKey, publicKey };
}

test("encryptPayload reproduces the RFC 8291 §5 ciphertext exactly", async () => {
  const out = await encryptPayload(new TextEncoder().encode(VECTOR.plaintext), fromB64url(VECTOR.uaPublic), fromB64url(VECTOR.auth), {
    salt: fromB64url(VECTOR.salt),
    senderKeys: await vectorSenderKeys(),
  });
  expect(b64url(out)).toBe(VECTOR.expected);
});

test("encryptPayload without seams produces a decryptable-shaped body (header + unique salt)", async () => {
  const plaintext = new TextEncoder().encode("hi");
  const [a, b] = await Promise.all([
    encryptPayload(plaintext, fromB64url(VECTOR.uaPublic), fromB64url(VECTOR.auth)),
    encryptPayload(plaintext, fromB64url(VECTOR.uaPublic), fromB64url(VECTOR.auth)),
  ]);
  // header: salt(16) + rs(4) + idlen(1) + key(65); record: plaintext + delimiter + 16-byte tag
  expect(a.length).toBe(86 + plaintext.length + 1 + 16);
  expect(a[20]).toBe(65); // idlen
  expect(b64url(a.slice(0, 16))).not.toBe(b64url(b.slice(0, 16))); // fresh salt per push
});

test("vapidAuthHeader emits a verifiable ES256 JWT with aud/exp/sub", async () => {
  const header = await vapidAuthHeader("https://web.push.apple.com", "mailto:x@y.z", 1_700_000_000_000);
  const m = header.match(/^vapid t=([^,]+), k=(.+)$/);
  expect(m).not.toBeNull();
  const [h, c, s] = m![1]!.split(".");
  const claims = JSON.parse(Buffer.from(c!, "base64url").toString());
  expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
  expect(claims).toMatchObject({ aud: "https://web.push.apple.com", sub: "mailto:x@y.z", exp: 1_700_000_000 + 12 * 3600 });
  const pub = await crypto.subtle.importKey("raw", fromB64url(m![2]!), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, fromB64url(s!), new TextEncoder().encode(`${h}.${c}`));
  expect(ok).toBe(true);
});

test("a keypair or subscription file that can't be read is never replaced: that would end every device's pushes", async () => {
  const key = await getVapidPublicKey();
  expect(fromB64url(key).length).toBe(65);
  saveSubscription("dev-a", SUB);
  const files = [`${PATHS.dir}/push-vapid.json`, `${PATHS.dir}/push-subscriptions.json`];
  for (const f of files) chmodSync(f, 0o000);
  await expect(getVapidPublicKey()).rejects.toThrow();
  saveSubscription("dev-b", SUB);
  for (const f of files) chmodSync(f, 0o600);
  expect(await getVapidPublicKey()).toBe(key);
  expect(getSubscription("dev-a")?.endpoint).toBe(SUB.endpoint);
});

test("isValidDeviceId accepts UUIDs, rejects traversal and junk", () => {
  expect(isValidDeviceId("2f1e9a4c-9c1b-4f6e-8a3d-1b2c3d4e5f6a")).toBe(true);
  for (const bad of ["../../etc/passwd", "consumers/dev-a", "short", "a".repeat(65), 12345678]) expect(isValidDeviceId(bad)).toBe(false);
});

const SUB = { endpoint: "https://web.push.apple.com/QOX", keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth } };

test("subscription store round-trips per device and removes cleanly", () => {
  saveSubscription("dev-a", SUB);
  saveSubscription("dev-b", { ...SUB, endpoint: "https://web.push.apple.com/other" });
  expect(getSubscription("dev-a")?.endpoint).toBe(SUB.endpoint);
  expect(getSubscription("dev-b")?.endpoint).toBe("https://web.push.apple.com/other");
  removeSubscription("dev-a");
  expect(getSubscription("dev-a")).toBeNull();
  expect(getSubscription("dev-b")).not.toBeNull();
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(status: number): { calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  // sendWebPush passes its headers as a plain object.
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
        headers: recordOf(init?.headers, "string") ?? {},
      });
      return new Response(null, { status });
    },
    { preconnect: realFetch.preconnect },
  );
  return { calls };
}

const PAYLOAD = { title: "Turn complete", body: "claude0 · Fix Auth", sessionId: "s1" };

test("sendWebPush posts an encrypted body to the device's endpoint, and records it for the tap", async () => {
  saveSubscription("device-a", SUB);
  takeRecentPushes("device-a");
  const { calls } = stubFetch(201);
  expect(await sendWebPush("device-a", PAYLOAD)).toBe(true);
  expect(calls).toMatchObject([{ url: SUB.endpoint, headers: { "Content-Encoding": "aes128gcm", TTL: "86400", Urgency: "high" } }]);
  expect(calls[0]!.headers.Authorization).toStartWith("vapid t=");
  const [sent] = pushesSentSince(0).filter((push) => push.device === "device-a");
  expect(sent?.session).toBe("s1");
  expect(pushesSentSince(sent!.at)).toEqual([]);
  expect(Object.keys(takeRecentPushes("device-a"))).toEqual(["s1"]);
  expect(await sendWebPush("no-subscription", PAYLOAD)).toBe(false);
  expect(calls.length).toBe(1);
});

test("a push the service refuses isn't delivered; only a refusal that ends the subscription drops it", async () => {
  for (const [status, kept] of [
    [503, true],
    [429, true],
    [401, false],
    [403, false],
    [404, false],
    [410, false],
  ] as const) {
    saveSubscription("device-a", SUB);
    takeRecentPushes("device-a");
    stubFetch(status);
    expect(await sendWebPush("device-a", PAYLOAD)).toBe(false);
    expect([status, getSubscription("device-a") !== null]).toEqual([status, kept]);
    expect(takeRecentPushes("device-a")).toEqual({});
  }
  saveSubscription("device-a", SUB);
  globalThis.fetch = Object.assign(
    async () => {
      throw new Error("network down");
    },
    { preconnect: realFetch.preconnect },
  );
  expect(await sendWebPush("device-a", PAYLOAD)).toBe(false);
  expect(getSubscription("device-a")).not.toBeNull();
});
