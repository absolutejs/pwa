import { test, expect } from "bun:test";
import {
  memoryPushSubscriptionStore,
  type DispatchProtection,
} from "@absolutejs/dispatch";
import { createWebPushDispatchAdapter } from "./dispatch";
import { createECDH, randomBytes } from "node:crypto";
import webpush from "web-push";
import { createWebPush, WebPushRefusedError } from "./index";

const keys = webpush.generateVAPIDKeys();
const configured = (timeoutMs?: number) =>
  createWebPush({
    origins: ["https://push.invalid"],
    privateKey: keys.privateKey,
    publicKey: keys.publicKey,
    subject: "mailto:ops@example.test",
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
const device = (endpoint: string) => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint,
    keys: {
      auth: randomBytes(16).toString("base64url"),
      p256dh: ecdh.getPublicKey().toString("base64url"),
    },
  };
};
test("live path binds sender, subscription and acceptance to one protected attempt", async () => {
  const orig = globalThis.fetch;
  const sender = configured();
  createWebPush({
    ...webpush.generateVAPIDKeys(),
    subject: "mailto:b@example.test",
    origins: ["https://push.invalid"],
  });
  let count = 0,
    auth = "",
    url = "",
    status = 201,
    location = "/resource";
  globalThis.fetch = Object.assign(
    async (input: unknown, options?: RequestInit) => {
      count++;
      url = String(input);
      auth = new Headers(options?.headers).get("authorization") ?? "";
      return new Response(null, {
        status,
        headers: location ? { location } : {},
      });
    },
    { preconnect: orig.preconnect },
  ) as typeof fetch;
  const store = memoryPushSubscriptionStore(),
    seen: unknown[] = [],
    saved = new Map();
  const protection: DispatchProtection = {
    tenant: "tenant",
    account: "account",
    cutover: "v1",
    ledger: {
      durable: true,
      execute: (_, run) =>
        run("fixture").catch((error: unknown) => {
          seen.push(error);
          throw error;
        }),
    },
    authorize: async () => true,
    approve: async (ctx) => ({
      ...ctx,
      authorizationId: "grant",
      expiresAt: Date.now() + 30000,
    }),
    verifyAcceptance: async () => true,
    preferences: { verify: async () => true },
    retriesDisabled: async () => true,
    native: {
      verifyRegistration: async () => true,
      capture: {
        save: async (a, r) => {
          saved.set(JSON.stringify(a), r);
        },
        load: async (a) => saved.get(JSON.stringify(a)),
      },
    },
  };
  const options = { store, protection },
    push = sender.managed(options),
    target = { tenant: "tenant", userId: "user" };
  try {
    const row = await push.register({
      ...target,
      platform: "webpush",
      deviceId: "one",
      subscription: device("https://push.invalid/a"),
      route: sender.nativeRoute,
    });
    const adapter = createWebPushDispatchAdapter(sender, row);
    if (row.platform !== "webpush") throw Error();
    row.subscription.endpoint = "https://push.invalid/b";
    await expect(
      adapter.send({ body: "direct", to: row.subscription.endpoint }),
    ).rejects.toThrow();
    expect(count).toBe(0);
    const send = (id: string) =>
      sender.send(options, target, {
        idempotencyKey: "v1:" + id,
        body: "hello",
      });
    expect(
      (
        await sender.send(
          {
            ...options,
            policies: [
              {
                name: "deny",
                evaluate: async () => ({
                  allowed: false as const,
                  reason: "denied",
                  code: "DENY",
                }),
              },
            ],
          },
          target,
          { idempotencyKey: "v1:denied", body: "hello" },
        )
      ).suppressed,
    ).toBe(1);
    expect(count).toBe(0);
    expect((await send("one")).accepted).toBe(1);
    expect(url).toBe("https://push.invalid/a");
    expect(auth).toContain(keys.publicKey);
    location = "";
    expect((await send("unnamed")).accepted).toBe(1);
    location = "https://other.invalid/id";
    expect((await send("bad")).indeterminate).toBe(1);
    status = 202;
    expect((await send("202")).indeterminate).toBe(1);
    const lastSeen = () => seen.at(-1);
    expect(lastSeen()).not.toBeInstanceOf(WebPushRefusedError);
    for (const unclear of [408, 409, 500, 503]) {
      status = unclear;
      expect((await send(String(unclear))).indeterminate).toBe(1);
      expect(lastSeen()).not.toBeInstanceOf(WebPushRefusedError);
    }
    for (const refused of [400, 403, 413, 429]) {
      status = refused;
      expect((await send(String(refused))).indeterminate).toBe(1);
      expect(lastSeen()).toBeInstanceOf(WebPushRefusedError);
      expect(lastSeen()).toMatchObject({ status: refused });
    }
    expect(store.inspect()[0]?.enabled).toBe(true);
    status = 410;
    await send("gone");
    expect(store.inspect()[0]?.enabled).toBe(false);
    expect(count).toBe(13);
  } finally {
    globalThis.fetch = orig;
  }
});
