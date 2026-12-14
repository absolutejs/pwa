import { describe, expect, test } from "bun:test";
import { parseWebPushSubscription, pushServiceWorker } from "./index";

describe("pushServiceWorker Sync", () => {
  test("bundles the finite runner only when explicitly enabled", () => {
    const disabled = pushServiceWorker();
    const enabled = pushServiceWorker({ sync: true });

    expect(disabled).not.toContain("ABSOLUTE_SYNC_CONFIGURE");
    expect(enabled).toContain("ABSOLUTE_SYNC_CONFIGURE");
    expect(enabled).toContain("ABSOLUTE_SYNC_RUN");
    expect(enabled).toContain("ABSOLUTE_SYNC_RESULT");
    expect(enabled).toContain("durationMs");
    expect(enabled).toContain("background-sync");
    expect(enabled).toContain("AbortController");
    expect(enabled).toContain("absolutejs-pwa-sync-config-v1");
    expect(enabled).not.toContain("Bearer ");
  });

  test("forwards normalized push events without subscription credentials", () => {
    const worker = pushServiceWorker();

    expect(worker).toContain("ABSOLUTE_PUSH_RECEIVED");
    expect(worker).toContain("ABSOLUTE_PUSH_ACTION");
    expect(worker).toContain("actionLinks");
    expect(worker).not.toContain("subscription.endpoint");
    expect(worker).not.toContain("subscription.keys");
  });

  test("rotates subscriptions through the same-origin trusted Auth contract", () => {
    const worker = pushServiceWorker({
      resubscribe: { applicationServerKey: "AQID" },
    });

    expect(worker).toContain("pushsubscriptionchange");
    expect(worker).toContain('PWA_SUBSCRIBE_PATH = "/auth/push"');
    expect(worker).toContain("platform: 'webpush'");
    expect(worker).toContain("installationId");
    expect(worker).toContain("self.location.origin");
    expect(worker).not.toContain("PWA_SUBSCRIBE_URL");
  });

  test("rejects a cross-origin subscription rotation destination", () => {
    expect(() =>
      pushServiceWorker({
        resubscribe: {
          applicationServerKey: "AQID",
          subscribePath: "https://attacker.example/push",
        },
      }),
    ).toThrow("root-relative");
  });
});

describe("parseWebPushSubscription", () => {
  test("normalizes a browser push subscription", () => {
    expect(
      parseWebPushSubscription({
        endpoint: "https://push.example.test/device",
        expirationTime: null,
        keys: { auth: "auth-key", p256dh: "public-key" },
      }),
    ).toEqual({
      endpoint: "https://push.example.test/device",
      keys: { auth: "auth-key", p256dh: "public-key" },
    });
  });

  test.each([
    null,
    {},
    { endpoint: "http://push.example.test/device", keys: {} },
    {
      endpoint: "not a URL",
      keys: { auth: "auth-key", p256dh: "public-key" },
    },
    {
      endpoint: "https://push.example.test/device",
      keys: { auth: "", p256dh: "public-key" },
    },
  ])("rejects malformed or insecure input", (value) => {
    expect(parseWebPushSubscription(value)).toBeNull();
  });
});

describe("pushServiceWorker quietWhenFocused", () => {
  type Shown = { close: () => void; closed: boolean; data: { portable: { id: string } } };
  type Client = { focused: boolean; url: string; visibilityState: string; postMessage: () => void };
  const run = async (payload: Record<string, unknown>, clients: Client[]) => {
    const listeners: Record<string, (event: unknown) => void> = {};
    const shown: Shown[] = [];
    const self = {
      addEventListener: (name: string, listener: (event: unknown) => void) => {
        listeners[name] = listener;
      },
      clients: { claim: async () => undefined, matchAll: async () => clients },
      location: { origin: "https://app.example" },
      registration: {
        getNotifications: async () => shown,
        showNotification: async (_title: string, options: { data: Shown["data"] }) => {
          const notice: Shown = { close: () => { notice.closed = true; }, closed: false, data: options.data };
          shown.push(notice);
        },
      },
    };
    new Function("self", pushServiceWorker())(self);
    let work: Promise<unknown> = Promise.resolve();
    listeners.push?.({ data: { json: () => payload }, waitUntil: (promise: Promise<unknown>) => { work = promise; } });
    await work;

    return shown;
  };
  const client = (url: string, focused = true, visibilityState = "visible"): Client => ({ focused, postMessage: () => undefined, url, visibilityState });
  const payload = { body: "b", id: "n1", quietWhenFocused: true, title: "Done", url: "/portal/projects/p1" };

  test("closes the notice when a focused window is on its page", async () => {
    const shown = await run(payload, [client("https://app.example/portal/projects/p1/studio")]);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.closed).toBe(true);
  });

  test("keeps it for a background window, another page, or without the flag", async () => {
    expect((await run(payload, [client("https://app.example/portal/projects/p1", false, "hidden")]))[0]?.closed).toBe(false);
    expect((await run(payload, [client("https://app.example/portal/projects/p2")]))[0]?.closed).toBe(false);
    expect((await run({ ...payload, quietWhenFocused: false }, [client("https://app.example/portal/projects/p1")]))[0]?.closed).toBe(false);
    expect((await run(payload, []))[0]?.closed).toBe(false);
  });
});
