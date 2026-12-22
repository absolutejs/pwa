import { describe, expect, test } from "bun:test";
import { createWebPushDispatchAdapter } from "./dispatch";
import type { WebPushSender } from "./index";

const subscription = {
  platform: "webpush" as const,
  subscription: {
    endpoint: "https://push.example/subscription-1",
    keys: { auth: "auth-key", p256dh: "p256dh-key" },
  },
};

describe("Dispatch Web Push adapter", () => {
  test("maps provider-neutral messages without flattening credentials", async () => {
    const deliveries: unknown[] = [];
    const adapter = createWebPushDispatchAdapter(
      {
        isConfigured: () => true,
        send: async (credential, payload) => {
          deliveries.push({ credential, payload });
          return { gone: false, ok: true };
        },
        sendMany: async () => ({ failed: [], gone: [] }),
      },
      subscription,
    );
    const result = await adapter.send({
      actions: [{ deepLink: "/incidents/1", id: "open", label: "Open" }],
      badge: 2,
      body: "Incident opened",
      data: { incidentId: "1" },
      deepLink: "/incidents/1",
      idempotencyKey: "incident-1",
      title: "Production",
    });

    expect(result.provider).toBe("webpush");
    expect(deliveries).toEqual([
      {
        credential: subscription.subscription,
        payload: {
          actionLinks: { open: "/incidents/1" },
          actions: [{ action: "open", title: "Open" }],
          badgeCount: 2,
          body: "Incident opened",
          data: { incidentId: "1" },
          id: "incident-1",
          title: "Production",
          url: "/incidents/1",
        },
      },
    ]);
  });

  test("says what a failure means, so Dispatch doesn't retry a wrong key", async () => {
    const failing = (result: Awaited<ReturnType<WebPushSender["send"]>>) =>
      createWebPushDispatchAdapter(
        {
          isConfigured: () => true,
          send: async () => result,
          sendMany: async () => ({ failed: [], gone: [] }),
        },
        subscription,
      ).send({ body: "x" });
    await expect(
      failing({ gone: false, ok: false, status: 403 }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      failing({ gone: false, ok: false, status: 413 }),
    ).rejects.toMatchObject({ status: 413 });
    await expect(
      failing({ failure: "not-configured", gone: false, ok: false }),
    ).rejects.toMatchObject({ dispatchFailure: "not-configured" });
    await expect(
      failing({ failure: "timeout", gone: false, ok: false }),
    ).rejects.toMatchObject({ dispatchFailure: "timeout", status: 504 });
    await expect(
      failing({ failure: "invalid-subscription", gone: false, ok: false }),
    ).rejects.toMatchObject({ dispatchFailure: "person" });
    await expect(
      failing({ gone: true, ok: false, status: 404 }),
    ).rejects.toMatchObject({ dispatchFailure: "person", status: 404 });
  });

  test("maps gone and retryable outcomes for lifecycle retirement", async () => {
    const gone = createWebPushDispatchAdapter(
      {
        isConfigured: () => true,
        send: async () => ({ gone: true, ok: false }),
        sendMany: async () => ({ failed: [], gone: [] }),
      },
      subscription,
    );
    await expect(gone.send({ body: "gone" })).rejects.toMatchObject({
      status: 410,
    });

    const retryable = createWebPushDispatchAdapter(
      {
        isConfigured: () => true,
        send: async () => ({ gone: false, ok: false }),
        sendMany: async () => ({ failed: [], gone: [] }),
      },
      subscription,
    );
    await expect(retryable.send({ body: "retry" })).rejects.toMatchObject({
      status: 503,
    });
  });
});
