import type { PushSubscription, PushAdapter } from "@absolutejs/dispatch";
import type { WebPushSender } from "./index";
export const createWebPushDispatchAdapter = (
  sender: WebPushSender,
  registration: PushSubscription,
): PushAdapter => sender.adapterFor(registration);
