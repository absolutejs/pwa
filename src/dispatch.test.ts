import { createECDH, randomBytes } from "node:crypto";
import { test, expect } from "bun:test";
import webpush from "web-push";
import { createWebPush, parseWebPushSubscription } from "./index";
test("only explicit exact HTTPS origins and complete credentials", () => {
  for (const origin of [
    "http://push.invalid",
    "https://user@push.invalid",
    "https://push.invalid/path",
  ])
    expect(() => createWebPush({ origins: [origin] })).toThrow();
  expect(createWebPush().isConfigured()).toBe(false);
  expect(
    parseWebPushSubscription({
      endpoint: "https://push.invalid/a",
      keys: { auth: "a", p256dh: "b" },
    }),
  ).toBeNull();
});

test("a wildcard origin covers the hosts under one name, and nothing else", () => {
  for (const origin of [
    "https://*.com",
    "https://*",
    "http://*.push.invalid",
    "https://*.push.invalid:8443",
    "https://*.push.invalid/path",
    "https://*.*.push.invalid",
    "https://a*.push.invalid",
    "https://*.10.0.0.1",
  ])
    expect(() => createWebPush({ origins: [origin] })).toThrow();
  const keys = webpush.generateVAPIDKeys();
  const sender = createWebPush({
    origins: ["https://*.push.invalid"],
    privateKey: keys.privateKey,
    publicKey: keys.publicKey,
    subject: "mailto:ops@example.test",
  });
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const at = (endpoint: string) => () =>
    sender.adapterFor({
      createdAt: 1,
      deviceId: "one",
      enabled: true,
      id: "one",
      lastSeenAt: 1,
      platform: "webpush",
      revision: "one",
      route: sender.nativeRoute,
      subscription: {
        endpoint,
        keys: {
          auth: randomBytes(16).toString("base64url"),
          p256dh: ecdh.getPublicKey().toString("base64url"),
        },
      },
      tenant: "tenant",
      topics: [],
      updatedAt: 1,
      userId: "user",
    });
  expect(at("https://wns2-one.push.invalid/a")).not.toThrow();
  for (const endpoint of [
    "https://push.invalid/a",
    "https://evilpush.invalid/a",
    "https://a.push.invalid.evil.invalid/a",
    "https://a.push.invalid:8443/a",
  ])
    expect(at(endpoint)).toThrow();
});
