import "../../test/helpers/home";
import { beforeEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { deviceUsed, lastDevice, LAST_DEVICE, phoneElsewhere } from "./last-device";
import { PATHS } from "./config";
import { saveSubscription } from "./web-push";

const SUBS = `${PATHS.dir}/push-subscriptions.json`;
const subscribe = (id: string) => saveSubscription(id, { endpoint: `https://push.example/${id}`, keys: { p256dh: "k", auth: "a" } });

beforeEach(() => {
  for (const file of [LAST_DEVICE, SUBS]) rmSync(file, { force: true });
  subscribe("mac");
  subscribe("iphone");
});

test("the newest use counts, however late an older one is reported", () => {
  deviceUsed("mac", 2_000);
  deviceUsed("iphone", 1_000); // an app that reconnects by itself says when it was last used
  expect(lastDevice()).toBe("mac");
  deviceUsed("iphone", 3_000);
  expect(lastDevice()).toBe("iphone");
});

test("a device that can't be alerted never takes the alerts", () => {
  deviceUsed("mac", 1_000);
  deviceUsed("ipad", 2_000);
  expect(lastDevice()).toBe("mac");
});

test("with nothing used yet, an unreadable record or a lost subscription, another subscribed device gets them", () => {
  expect(lastDevice()).toBe("iphone");
  writeFileSync(LAST_DEVICE, "{");
  expect(lastDevice()).toBe("iphone");
  deviceUsed("mac", 1_000);
  rmSync(SUBS);
  expect(lastDevice()).toBeNull();
  subscribe("iphone");
  expect(lastDevice()).toBe("iphone");
});

test("the phone is remembered while another device is used, and is nobody's elsewhere while it was used last", () => {
  deviceUsed("iphone", 1_000, true);
  expect(phoneElsewhere()).toBeNull();
  deviceUsed("mac", 3_000);
  expect(phoneElsewhere()).toEqual({ phone: "iphone", usedAt: 3_000 });
  rmSync(LAST_DEVICE);
  deviceUsed("mac", 3_000);
  deviceUsed("iphone", 2_000, true); // reported late: still the phone, not the last used
  expect([lastDevice(), phoneElsewhere()?.phone]).toEqual(["mac", "iphone"]);
});
