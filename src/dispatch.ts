import type {
  WebPushFailure,
  WebPushPayload,
  WebPushSendResult,
  WebPushSender,
} from "./index";

type DispatchPushMessage = {
  actions?: ReadonlyArray<{ deepLink?: string; id: string; label: string }>;
  badge?: number;
  body: string;
  data?: Record<string, unknown>;
  deepLink?: string;
  idempotencyKey?: string;
  title?: string;
};

type DispatchWebPushSubscription = {
  platform: "webpush";
  subscription: {
    endpoint: string;
    keys: { auth: string; p256dh: string };
  };
};

type DispatchPushAdapter = {
  name: string;
  send(message: DispatchPushMessage): Promise<{
    at: number;
    provider: string;
  }>;
};

/* What Dispatch reads off an error (`dispatchFailure`, 0.10.4+; older
 * versions ignore it): "person" is one device, not the provider. */
const HINTS: Record<WebPushFailure, string> = {
  "invalid-subscription": "person",
  "not-configured": "not-configured",
  timeout: "timeout",
  unreachable: "down",
};
const MESSAGES: Record<WebPushFailure, string> = {
  "invalid-subscription": "Web Push subscription is malformed.",
  "not-configured": "Web Push has no VAPID keys configured.",
  timeout: "Web Push service did not answer in time.",
  unreachable: "Web Push service could not be reached.",
};

const STATUSES: Partial<Record<WebPushFailure, number>> = {
  timeout: 504,
  unreachable: 503,
};

/** The error a failed send throws, saying what it means: the push service's
 *  own status when it answered, a hint otherwise. */
const sendFailure = (result: WebPushSendResult) => {
  if (result.gone)
    return Object.assign(
      new Error("Web Push subscription is no longer valid."),
      { dispatchFailure: "person", status: result.status ?? 410 },
    );
  if (result.status !== undefined)
    return Object.assign(
      new Error(`Web Push service answered ${result.status}.`),
      { status: result.status },
    );
  const failure = result.failure ?? "unreachable";
  // Dispatch before 0.10.4 reads only a status: keep "try again" readable.
  const status = STATUSES[failure];
  return Object.assign(new Error(MESSAGES[failure]), {
    dispatchFailure: HINTS[failure],
    ...(status === undefined ? {} : { status }),
  });
};

const payloadFor = (message: DispatchPushMessage): WebPushPayload => ({
  actions: message.actions?.map((action) => ({
    action: action.id,
    title: action.label,
  })),
  actionLinks: Object.fromEntries(
    (message.actions ?? []).flatMap((action) =>
      action.deepLink ? [[action.id, action.deepLink]] : [],
    ),
  ),
  ...(message.badge === undefined ? {} : { badgeCount: message.badge }),
  body: message.body,
  data: message.data,
  id: message.idempotencyKey ?? crypto.randomUUID(),
  title: message.title ?? "Notification",
  ...(message.deepLink ? { url: message.deepLink } : {}),
});

/** Bind Dispatch's provider-neutral fanout to one structured browser
 * subscription without flattening its authentication keys into a token. */
export const createWebPushDispatchAdapter = (
  sender: WebPushSender,
  subscription: DispatchWebPushSubscription,
): DispatchPushAdapter => {
  if (subscription.platform !== "webpush")
    throw new TypeError("Web Push adapter requires a webpush subscription.");

  return {
    name: "webpush",
    send: async (message) => {
      const result = await sender.send(
        subscription.subscription,
        payloadFor(message),
      );
      if (!result.ok) throw sendFailure(result);

      return { at: Date.now(), provider: "webpush" };
    },
  };
};
