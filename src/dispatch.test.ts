import { test, expect } from "bun:test";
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
