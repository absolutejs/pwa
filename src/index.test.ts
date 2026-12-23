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

  test("worker requires current revision, host actions and foreground renewal", () => {
    const worker = pushServiceWorker({ actionRoutes: { accept: "/approve" } });
    new Function("self", worker);
    expect(worker).toContain("pushsubscriptionchange");
    expect(worker).not.toContain("pushManager.subscribe");
    expect(worker).not.toContain("data.actionRequests");
    expect(worker).toContain("currentPush(d.revision)");
    expect(() =>
      pushServiceWorker({ actionRoutes: { accept: "//external.invalid/" } }),
    ).toThrow();
  });
});
describe("parseWebPushSubscription", () => {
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
  type Shown = {
    close: () => void;
    closed: boolean;
    data: { portable: { id: string } };
  };
  type Client = {
    focused: boolean;
    url: string;
    visibilityState: string;
    postMessage: () => void;
  };
  const run = async (payload: Record<string, unknown>, clients: Client[]) => {
    const listeners: Record<string, (event: unknown) => void> = {};
    const shown: Shown[] = [];
    const self = {
      Notification: { permission: "granted" },
      addEventListener: (name: string, listener: (event: unknown) => void) => {
        listeners[name] = listener;
      },
      clients: { claim: async () => undefined, matchAll: async () => clients },
      location: { origin: "https://app.example" },
      registration: {
        getNotifications: async () => shown,
        showNotification: async (
          _title: string,
          options: { data: Shown["data"] },
        ) => {
          const notice: Shown = {
            close: () => {
              notice.closed = true;
            },
            closed: false,
            data: options.data,
          };
          shown.push(notice);
        },
      },
    };
    new Function(
      "self",
      pushServiceWorker() +
        '\npwaRuntimeSetting=async()=>JSON.stringify({state:"active",revision:"v2"});',
    )(self);
    let work: Promise<unknown> = Promise.resolve();
    listeners.push?.({
      data: { json: () => payload },
      waitUntil: (promise: Promise<unknown>) => {
        work = promise;
      },
    });
    await work;

    return shown;
  };
  test("stale revisions stay hidden", async () => {
    expect(await run({ revision: "v1" }, [])).toHaveLength(0);
  });
  const client = (
    url: string,
    focused = true,
    visibilityState = "visible",
  ): Client => ({
    focused,
    postMessage: () => undefined,
    url,
    visibilityState,
  });
  const payload = {
    revision: "v2",
    body: "b",
    id: "n1",
    quietWhenFocused: true,
    title: "Done",
    url: "/portal/projects/p1",
  };

  test("closes the notice when a focused window is on its page", async () => {
    const shown = await run(payload, [
      client("https://app.example/portal/projects/p1/studio"),
    ]);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.closed).toBe(true);
  });

  test("keeps it for a background window, another page, or without the flag", async () => {
    expect(
      (
        await run(payload, [
          client("https://app.example/portal/projects/p1", false, "hidden"),
        ])
      )[0]?.closed,
    ).toBe(false);
    expect(
      (
        await run(payload, [client("https://app.example/portal/projects/p2")])
      )[0]?.closed,
    ).toBe(false);
    expect(
      (
        await run({ ...payload, quietWhenFocused: false }, [
          client("https://app.example/portal/projects/p1"),
        ])
      )[0]?.closed,
    ).toBe(false);
    expect((await run(payload, []))[0]?.closed).toBe(false);
  });
});
test("automatic clicks use only the host route and active revision", async () => {
  const listeners: Record<string, (event: unknown) => void> = {},
    calls: Array<[string, RequestInit]> = [];
  let state = "active",
    revision = "v2";
  const self = {
    Notification: { permission: "granted" },
    location: { origin: "https://app.invalid" },
    clients: { matchAll: async () => [] },
    addEventListener: (name: string, fn: (event: unknown) => void) =>
      (listeners[name] = fn),
  };
  new Function(
    "self",
    "fetch",
    "load",
    pushServiceWorker({ actionRoutes: { approve: "/approval" } }) +
      "\npwaRuntimeSetting=load",
  )(
    self,
    async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response();
    },
    async () => JSON.stringify({ state, revision }),
  );
  async function click() {
    let p;
    listeners.notificationclick!({
      action: "approve",
      notification: {
        close() {},
        data: {
          receipt: "proof",
          revision: "v2",
          actionRequests: { approve: { url: "/evil", method: "DELETE" } },
        },
      },
      waitUntil(x: Promise<unknown>) {
        p = x;
      },
    });
    await p;
  }
  await click();
  expect(calls[0]?.[0]).toBe("https://app.invalid/approval");
  expect(calls[0]?.[1]).toMatchObject({
    method: "POST",
    redirect: "error",
    body: JSON.stringify({
      action: "approve",
      receipt: "proof",
      revision: "v2",
    }),
  });
  state = "pending";
  await click();
  state = "active";
  revision = "v3";
  await click();
  expect(calls).toHaveLength(1);
});
