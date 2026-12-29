import { installAssetLoadRecovery } from "./assetRecovery";
export {
  loadAssetWithRecovery,
  type AssetImportDiagnostic,
  reportAssetLoadFailure,
  onAssetLoadFailure,
  clearAssetLoadFailure,
  type AssetLoadFailure,
} from "./assetRecovery";
// @absolutejs/pwa/client — browser glue for service-worker registration and
// Web Push subscription. Decoupled from your API: subscribe/unsubscribe RETURN
// the subscription/endpoint and you POST it to your own server routes. Every
// function is feature-safe — it no-ops when the APIs are missing, so callers
// needn't guard for unsupported browsers or SSR.

import type {
  SyncLocalStoreSchemaBundle,
  SyncRuntimeClient,
} from "@absolutejs/sync/client";
import {
  DeviceError,
  type DevicePushNotification,
  type DevicePushNotificationAction,
  type DevicePushNotificationsCapability,
} from "@absolutejs/devices";
import {
  getDeviceAdapter,
  installDeviceAdapter,
} from "@absolutejs/devices/runtime";

const BASE64_GROUP = 4;

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

let deferredPrompt: BeforeInstallPromptEvent | null = null;

export type EmbeddedBrowserApp = "facebook" | "instagram" | "messenger";
export type EmbeddedBrowserPlatform = "android" | "ios" | "unknown";

export type EmbeddedBrowser = {
  app: EmbeddedBrowserApp;
  platform: EmbeddedBrowserPlatform;
};

const currentUserAgent = () =>
  typeof navigator === "undefined" ? "" : navigator.userAgent;

/** Identify common social-app embedded browsers from their explicit host-app
 *  user-agent markers. Returns null for ordinary browsers and unknown hosts so
 *  callers do not degrade UX based on a broad mobile-WebKit guess. */
export const detectEmbeddedBrowser = (
  userAgent = currentUserAgent(),
): EmbeddedBrowser | null => {
  const platform: EmbeddedBrowserPlatform = /android/i.test(userAgent)
    ? "android"
    : /iphone|ipad|ipod/i.test(userAgent)
      ? "ios"
      : "unknown";

  if (/instagram/i.test(userAgent)) return { app: "instagram", platform };
  if (
    /FBAN\/MessengerForiOS|FBAN\/MESSENGER|\bMessengerForAndroid\b/i.test(
      userAgent,
    )
  ) {
    return { app: "messenger", platform };
  }
  if (/\[FBAN\/(?:FBIOS|FB4A);|\bFB_IAB\/FB4A\b/i.test(userAgent)) {
    return { app: "facebook", platform };
  }

  return null;
};

export type BrowserCapabilities = {
  clipboardWrite: boolean;
  embeddedBrowser: EmbeddedBrowser | null;
  installPrompt: boolean;
  mediaCapture: boolean;
  passkeys: boolean;
  pushNotifications: boolean;
  serviceWorker: boolean;
  webShare: boolean;
};

/** Snapshot browser capabilities for action-level UX. Feature checks remain the
 *  source of truth; embedded-browser identity is context for explaining why a
 *  capability is unavailable, never a substitute for a feature check. */
export const getBrowserCapabilities = (): BrowserCapabilities => {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return {
      clipboardWrite: false,
      embeddedBrowser: null,
      installPrompt: false,
      mediaCapture: false,
      passkeys: false,
      pushNotifications: false,
      serviceWorker: false,
      webShare: false,
    };
  }

  const serviceWorker = "serviceWorker" in navigator;

  return {
    clipboardWrite: typeof navigator.clipboard?.writeText === "function",
    embeddedBrowser: detectEmbeddedBrowser(),
    installPrompt: deferredPrompt !== null,
    mediaCapture: typeof navigator.mediaDevices?.getUserMedia === "function",
    passkeys: "PublicKeyCredential" in window,
    pushNotifications:
      serviceWorker && "PushManager" in window && "Notification" in window,
    serviceWorker,
    webShare: typeof navigator.share === "function",
  };
};

const supportsPush = () => getBrowserCapabilities().pushNotifications;

// VAPID public key (base64url) → the Uint8Array applicationServerKey expects.
const urlBase64ToUint8Array = (base64: string) => {
  const padLength =
    (BASE64_GROUP - (base64.length % BASE64_GROUP)) % BASE64_GROUP;
  const normalized = (base64 + "=".repeat(padLength))
    .replaceAll("-", "+")
    .replaceAll("_", "/");
  const raw = window.atob(normalized);
  const output = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) {
    output[index] = raw.charCodeAt(index);
  }

  return output;
};

export type PwaSyncOptions = {
  /** Finite Sync JSON endpoint. Must resolve to this page's exact origin. */
  endpoint?: string;
  /** Auth namespace bootstrap. Must resolve to this page's exact origin. */
  principalEndpoint?: string;
  /** Shared IndexedDB name used by foreground clients and the worker. */
  databaseName?: string;
  /** Generated app + Sync-pack migration metadata shared with the worker. */
  storageSchema?: SyncLocalStoreSchemaBundle;
  /** Browser Background Sync tag. Default `absolutejs-sync`. */
  backgroundTag?: string;
  maxAttempts?: number;
  maxMutations?: number;
  maxPulls?: number;
};

export type ServiceWorkerRegistrationRetryOptions = {
  /** Wait for the document load event before competing for the network. Default
   *  true. */
  deferUntilLoad?: boolean;
  /** Total registration attempts for transient browser/network failures.
   *  Default 3. */
  maxAttempts?: number;
  /** Initial retry delay. Later retries use exponential backoff. Default
   *  1000ms. */
  retryDelayMs?: number;
  /** Provision cookie-authenticated finite Sync after registration. The served
   *  worker must have been generated with `pushServiceWorker({ sync: true })`. */
  sync?: false | PwaSyncOptions;
  /** Install the provider-neutral Devices Web Push capability after the worker
   *  is registered. Permission remains an explicit application action. */
  push?: false | PwaPushOptions;
};

const TRANSIENT_SERVICE_WORKER_ERRORS = new Set([
  "AbortError",
  "NetworkError",
  "TimeoutError",
  "TypeError",
]);

const waitForDocumentLoad = async (): Promise<void> => {
  if (typeof document === "undefined" || document.readyState === "complete")
    return;

  await new Promise<void>((resolve) => {
    window.addEventListener("load", () => resolve(), { once: true });
  });
};

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : "";

/** Register the service worker (installability + push delivery). Safe to call on
 *  every boot. Registration waits for page load by default and retries transient
 *  browser/network failures; terminal failures are swallowed so they never break
 *  page load. */
export const registerServiceWorker = async (
  path = "/sw.js",
  options: ServiceWorkerRegistrationRetryOptions = {},
) => {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
  if (options.deferUntilLoad !== false) await waitForDocumentLoad();

  const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 3));
  const retryDelayMs = Math.max(
    0,
    Number.isFinite(options.retryDelayMs) ? options.retryDelayMs! : 1000,
  );
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let registration: ServiceWorkerRegistration;
    try {
      registration = await navigator.serviceWorker.register(path);
    } catch (error) {
      const mayRetry =
        attempt + 1 < maxAttempts &&
        TRANSIENT_SERVICE_WORKER_ERRORS.has(errorName(error));
      if (!mayRetry) return;
      await new Promise((resolve) =>
        setTimeout(resolve, retryDelayMs * 2 ** attempt),
      );
      continue;
    }
    if (options.sync !== false && options.sync !== undefined) {
      try {
        await configurePwaSync(options.sync, registration);
      } catch {
        // PWA Sync provisioning must not turn a valid SW registration into a
        // page-load failure; explicit configurePwaSync callers can observe it.
      }
    }
    if (options.push !== false && options.push !== undefined) {
      try {
        await configurePwaPush(options.push, registration);
      } catch {
        // Like Sync, automatic push provisioning cannot break page startup.
        // Explicit configurePwaPush callers receive typed failures.
      }
    }
    return registration;
  }
};

export type PwaSyncConfigurationResult = {
  configured: boolean;
  reason?:
    | "invalid-principal"
    | "superseded"
    | "unauthenticated"
    | "unsupported";
};

export type PwaSyncTrigger = "background-sync" | "configure" | "lifecycle";

export type PwaSyncRunResult = {
  acknowledged?: number;
  conflictsDiscarded?: number;
  conflictsRetried?: number;
  deadLettered?: number;
  durationMs: number;
  ok: boolean;
  pulled?: number;
  retryScheduled?: number;
  trigger: PwaSyncTrigger;
};

export const PWA_SYNC_RESULT_EVENT = "absolute:pwa-sync-result";

const DEFAULT_SYNC_ENDPOINT = "/__absolute/sync/background";
const DEFAULT_PRINCIPAL_ENDPOINT = "/__absolute/sync/principal";
const DEFAULT_BACKGROUND_TAG = "absolutejs-sync";
const syncClients = new Set<SyncRuntimeClient>();
let uninstallSyncTransport: (() => void) | undefined;
let removeSyncLifecycle: (() => void) | undefined;
let observedServiceWorker: ServiceWorkerContainer | undefined;
let lastSyncResult: PwaSyncRunResult | undefined;
let syncConfigurationGeneration = 0;
const syncResultListeners = new Set<(result: PwaSyncRunResult) => void>();

const resultCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

const parseSyncResult = (value: unknown): PwaSyncRunResult | undefined => {
  if (
    typeof value !== "object" ||
    value === null ||
    Reflect.get(value, "type") !== "ABSOLUTE_SYNC_RESULT"
  )
    return undefined;
  const ok = Reflect.get(value, "ok");
  const durationMs = resultCount(Reflect.get(value, "durationMs"));
  const trigger = Reflect.get(value, "trigger");
  if (
    typeof ok !== "boolean" ||
    durationMs === undefined ||
    (trigger !== "background-sync" &&
      trigger !== "configure" &&
      trigger !== "lifecycle")
  )
    return undefined;

  return {
    ...(resultCount(Reflect.get(value, "acknowledged")) === undefined
      ? {}
      : { acknowledged: resultCount(Reflect.get(value, "acknowledged")) }),
    ...(resultCount(Reflect.get(value, "conflictsDiscarded")) === undefined
      ? {}
      : {
          conflictsDiscarded: resultCount(
            Reflect.get(value, "conflictsDiscarded"),
          ),
        }),
    ...(resultCount(Reflect.get(value, "conflictsRetried")) === undefined
      ? {}
      : {
          conflictsRetried: resultCount(Reflect.get(value, "conflictsRetried")),
        }),
    ...(resultCount(Reflect.get(value, "deadLettered")) === undefined
      ? {}
      : { deadLettered: resultCount(Reflect.get(value, "deadLettered")) }),
    durationMs,
    ok,
    ...(resultCount(Reflect.get(value, "pulled")) === undefined
      ? {}
      : { pulled: resultCount(Reflect.get(value, "pulled")) }),
    ...(resultCount(Reflect.get(value, "retryScheduled")) === undefined
      ? {}
      : { retryScheduled: resultCount(Reflect.get(value, "retryScheduled")) }),
    trigger,
  };
};

const observeSyncResults = () => {
  if (
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator) ||
    observedServiceWorker === navigator.serviceWorker ||
    typeof navigator.serviceWorker.addEventListener !== "function"
  )
    return;
  observedServiceWorker = navigator.serviceWorker;
  navigator.serviceWorker.addEventListener("message", (event) => {
    const result = parseSyncResult(event.data);
    if (!result) return;
    lastSyncResult = result;
    syncResultListeners.forEach((listener) => listener(result));
    if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(PWA_SYNC_RESULT_EVENT, { detail: result }),
      );
    }
  });
};

/** Observe sanitized finite Sync outcomes. The latest result is replayed to a
 * late subscriber. No endpoint, namespace, credentials, rows, or mutation
 * arguments cross this boundary. */
export const onPwaSyncResult = (
  listener: (result: PwaSyncRunResult) => void,
) => {
  observeSyncResults();
  syncResultListeners.add(listener);
  if (lastSyncResult) listener(lastSyncResult);

  return () => syncResultListeners.delete(listener);
};

export const getLastPwaSyncResult = () => lastSyncResult;

const exactOriginUrl = (value: string) => {
  const url = new URL(value, window.location.origin);
  if (url.origin !== window.location.origin) {
    throw new TypeError("PWA Sync endpoints must be exact same-origin URLs.");
  }
  return url.href;
};

const postSyncMessage = (
  registration: ServiceWorkerRegistration,
  message: unknown,
) => {
  const workers = new Set([
    registration.active,
    registration.waiting,
    registration.installing,
    navigator.serviceWorker.controller,
  ]);
  workers.forEach((worker) => worker?.postMessage(message));
};

const registerBackgroundSync = async (
  registration: ServiceWorkerRegistration,
  tag: string,
) => {
  const manager = Reflect.get(registration, "sync");
  if (typeof manager !== "object" || manager === null) return;
  const register = Reflect.get(manager, "register");
  if (typeof register !== "function") return;
  try {
    await Reflect.apply(register, manager, [tag]);
  } catch {
    // Background Sync is best-effort (permission and browser support vary).
  }
};

const installPwaSyncLifecycle = (
  registration: ServiceWorkerRegistration,
  backgroundTag: string,
  options: PwaSyncOptions,
) => {
  removeSyncLifecycle?.();
  let refreshing: Promise<PwaSyncConfigurationResult> | undefined;
  const run = () => {
    refreshing ??= configurePwaSync(options, registration).finally(() => {
      refreshing = undefined;
    });
    void refreshing.catch(() => undefined);
  };
  const visible = () => {
    if (document.visibilityState === "visible") run();
  };
  window.addEventListener("online", run);
  window.addEventListener("focus", run);
  document.addEventListener("visibilitychange", visible);
  removeSyncLifecycle = () => {
    window.removeEventListener("online", run);
    window.removeEventListener("focus", run);
    document.removeEventListener("visibilitychange", visible);
  };
  return run;
};

const clearPwaSyncRuntime = (registration: ServiceWorkerRegistration) => {
  uninstallSyncTransport?.();
  uninstallSyncTransport = undefined;
  postSyncMessage(registration, { type: "ABSOLUTE_SYNC_CLEAR" });
};

/** Provision the shared foreground/worker Sync transport from the active Auth
 * session. The bootstrap returns only an opaque namespace; cookies, tokens,
 * mutation args, and row data are never sent through service-worker messages. */
export const configurePwaSync = async (
  options: PwaSyncOptions = {},
  suppliedRegistration?: ServiceWorkerRegistration,
): Promise<PwaSyncConfigurationResult> => {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  )
    return { configured: false, reason: "unsupported" };

  const generation = ++syncConfigurationGeneration;
  const registration =
    suppliedRegistration ?? (await navigator.serviceWorker.ready);
  if (generation !== syncConfigurationGeneration)
    return { configured: false, reason: "superseded" };
  observeSyncResults();
  const endpoint = exactOriginUrl(options.endpoint ?? DEFAULT_SYNC_ENDPOINT);
  const principalEndpoint = exactOriginUrl(
    options.principalEndpoint ?? DEFAULT_PRINCIPAL_ENDPOINT,
  );
  // Fail closed before resolving the current cookie session. A focus/online
  // wake after an account switch must never run the old namespace with the new
  // account's credentials.
  clearPwaSyncRuntime(registration);
  const response = await fetch(principalEndpoint, {
    body: "{}",
    credentials: "include",
    headers: { accept: "application/json", "content-type": "application/json" },
    method: "POST",
    redirect: "error",
  });
  if (generation !== syncConfigurationGeneration)
    return { configured: false, reason: "superseded" };
  if (response.status === 401 || response.status === 403) {
    return { configured: false, reason: "unauthenticated" };
  }
  if (!response.ok) return { configured: false, reason: "invalid-principal" };

  const principal: unknown = await response.json();
  if (generation !== syncConfigurationGeneration)
    return { configured: false, reason: "superseded" };
  const namespace =
    typeof principal === "object" && principal !== null
      ? Reflect.get(principal, "namespace")
      : undefined;
  if (
    typeof namespace !== "string" ||
    namespace.length === 0 ||
    namespace.length > 256 ||
    /\s/u.test(namespace)
  )
    return { configured: false, reason: "invalid-principal" };

  const backgroundTag = options.backgroundTag ?? DEFAULT_BACKGROUND_TAG;
  const { createIndexedDbSyncLocalStore, installSyncClientRuntimeTransport } =
    await import("@absolutejs/sync/client");
  if (generation !== syncConfigurationGeneration)
    return { configured: false, reason: "superseded" };
  const store = createIndexedDbSyncLocalStore({
    ...(options.databaseName ? { databaseName: options.databaseName } : {}),
    ...(options.storageSchema ? { storageSchema: options.storageSchema } : {}),
  });
  uninstallSyncTransport?.();
  uninstallSyncTransport = installSyncClientRuntimeTransport({
    durable: { namespace, store },
    registerClient: (client) => {
      syncClients.add(client);
      return () => syncClients.delete(client);
    },
  });
  postSyncMessage(registration, {
    type: "ABSOLUTE_SYNC_CONFIGURE",
    config: {
      backgroundTag,
      ...(options.databaseName ? { databaseName: options.databaseName } : {}),
      endpoint,
      maxAttempts: options.maxAttempts,
      maxMutations: options.maxMutations,
      maxPulls: options.maxPulls,
      namespace,
      ...(options.storageSchema
        ? { storageSchema: options.storageSchema }
        : {}),
      version: 1,
    },
  });
  installPwaSyncLifecycle(registration, backgroundTag, options);
  void registerBackgroundSync(registration, backgroundTag);
  syncClients.forEach((client) => {
    client.reconnect();
    void client.flush().catch(() => undefined);
  });

  return { configured: true };
};

export type PwaPushOptions = {
  /** Public VAPID application-server key embedded by the AbsoluteJS build. */
  applicationServerKey: string;
  /** Authenticated same-origin registration route. Defaults to `/auth/push`. */
  endpoint?: string;
};

export type PwaPushConfigurationResult = {
  configured: boolean;
  reason?: "unsupported" | "wrong-runtime";
};

const PUSH_RUNTIME_DATABASE = "absolutejs-pwa-runtime-v1";
const PUSH_RUNTIME_STORE = "settings";
const PUSH_INSTALLATION_KEY = "push.installation-id";
const PUSH_ROUTE = "/auth/push";
const pushReceivedListeners = new Set<
  (notification: DevicePushNotification) => void
>();
const pushActionListeners = new Set<
  (action: DevicePushNotificationAction) => void
>();
let observedPushServiceWorker: ServiceWorkerContainer | undefined;
let removePushAdapter: (() => void) | undefined;

const pushPermission = () => {
  if (!supportsPush())
    return { canRequest: false, state: "unavailable" as const };
  if (Notification.permission === "granted")
    return { canRequest: false, state: "granted" as const };
  if (Notification.permission === "denied")
    return { canRequest: false, state: "denied" as const };
  return { canRequest: true, state: "prompt" as const };
};

const pushFailure = (error: unknown, message: string) => {
  if (error instanceof DeviceError) return error;
  const name =
    typeof error === "object" && error !== null
      ? Reflect.get(error, "name")
      : undefined;
  return new DeviceError(
    name === "NotAllowedError" ? "permission-denied" : "failed",
    message,
    { cause: error },
  );
};

const portableNotification = (
  value: unknown,
): DevicePushNotification | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const id = Reflect.get(value, "id");
  if (typeof id !== "string" || id.length === 0) return undefined;
  const data = Reflect.get(value, "data");
  if (typeof data !== "object" || data === null || Array.isArray(data))
    return undefined;
  const stringField = (name: string) => {
    const field = Reflect.get(value, name);
    return typeof field === "string" ? field : undefined;
  };

  return {
    ...(stringField("body") === undefined ? {} : { body: stringField("body") }),
    data: data as Record<string, unknown>,
    id,
    ...(stringField("subtitle") === undefined
      ? {}
      : { subtitle: stringField("subtitle") }),
    ...(stringField("title") === undefined
      ? {}
      : { title: stringField("title") }),
  };
};

const observePushEvents = () => {
  if (
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator) ||
    observedPushServiceWorker === navigator.serviceWorker
  )
    return;
  observedPushServiceWorker = navigator.serviceWorker;
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (typeof event.data !== "object" || event.data === null) return;
    const type = Reflect.get(event.data, "type");
    if (type === "ABSOLUTE_PUSH_RECEIVED") {
      const notification = portableNotification(
        Reflect.get(event.data, "notification"),
      );
      if (notification)
        pushReceivedListeners.forEach((listener) => listener(notification));
      return;
    }
    if (type !== "ABSOLUTE_PUSH_ACTION") return;
    const rawAction = Reflect.get(event.data, "action");
    if (typeof rawAction !== "object" || rawAction === null) return;
    const actionId = Reflect.get(rawAction, "actionId");
    const notification = portableNotification(
      Reflect.get(rawAction, "notification"),
    );
    if (typeof actionId !== "string" || !notification) return;
    pushActionListeners.forEach((listener) =>
      listener({ actionId, notification }),
    );
  });
};

const pushRuntimeDatabase = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(PUSH_RUNTIME_DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(PUSH_RUNTIME_STORE))
        request.result.createObjectStore(PUSH_RUNTIME_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const pushRuntimeSetting = async (value?: string | null) => {
  const database = await pushRuntimeDatabase();
  try {
    return await new Promise<string | null>((resolve, reject) => {
      const transaction = database.transaction(
        PUSH_RUNTIME_STORE,
        value === undefined ? "readonly" : "readwrite",
      );
      const store = transaction.objectStore(PUSH_RUNTIME_STORE);
      const request =
        value === undefined
          ? store.get(PUSH_INSTALLATION_KEY)
          : value === null
            ? store.delete(PUSH_INSTALLATION_KEY)
            : store.put(value, PUSH_INSTALLATION_KEY);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () =>
        resolve(
          value === undefined && typeof request.result === "string"
            ? request.result
            : null,
        );
      request.onerror = () => reject(request.error);
    });
  } finally {
    database.close();
  }
};

const subscriptionBody = (subscription: PushSubscription) => {
  const json = subscription.toJSON();
  if (
    typeof json.endpoint !== "string" ||
    typeof json.keys?.auth !== "string" ||
    typeof json.keys.p256dh !== "string"
  )
    throw new DeviceError(
      "failed",
      "The browser returned an invalid Web Push subscription.",
    );

  return {
    endpoint: json.endpoint,
    keys: { auth: json.keys.auth, p256dh: json.keys.p256dh },
  };
};

type Binding = {
  state: "active" | "pending" | "paused" | "starting";
  installationId?: string;
  revision?: string;
  endpoint: string;
  key: string;
};
const binding = async (): Promise<Binding | null> => {
  const raw = await pushRuntimeSetting();
  if (raw === null) return null;
  try {
    const row = JSON.parse(raw);
    if (row && typeof row.endpoint === "string" && typeof row.key === "string")
      return row;
  } catch {}
  throw Error("Legacy installation needs reviewed recovery");
};
const lockPush = <T>(work: () => Promise<T>) =>
  navigator.locks.request("absolute-push", work);
const saveBinding = (value: Binding) =>
  pushRuntimeSetting(JSON.stringify(value));
async function stopLocal(registration: ServiceWorkerRegistration) {
  const close = registration
    .getNotifications()
    .then((list) => {
      for (const n of list) n.close();
    })
    .catch(() => false);
  const sub = await registration.pushManager.getSubscription();
  if (
    sub &&
    !(await sub.unsubscribe()) &&
    (await registration.pushManager.getSubscription())
  )
    throw Error("Unsubscribe pending");
  if ((await close) === false) throw Error("Notification cleanup pending");
}
/** Invoke after independent server-side review of a lost response or legacy installation. */
export async function recoverPushInstallation(
  verify: (saved: string) => Promise<boolean>,
) {
  return lockPush(async () => {
    const raw = await pushRuntimeSetting();
    if (!raw || (await verify(raw)) !== true)
      throw Error("Verified removal required");
    await stopLocal(await navigator.serviceWorker.ready);
    await pushRuntimeSetting(null);
  });
}
const requirePushResponse = async (response: Response, operation: string) => {
  if (!response.ok)
    throw new DeviceError(
      "failed",
      `AbsoluteJS Web Push ${operation} failed with HTTP ${response.status}.`,
    );
  return response;
};

const createPwaPushCapability = (
  options: PwaPushOptions,
  registration: ServiceWorkerRegistration,
): DevicePushNotificationsCapability => {
  const endpoint = exactOriginUrl(options.endpoint ?? PUSH_ROUTE);
  const key = options.applicationServerKey;
  const register = async (
    subscription: PushSubscription,
    previous: Binding | null,
  ) =>
    fetch(endpoint, {
      body: JSON.stringify({
        ...(previous
          ? {
              installationId: previous.installationId,
              expectedRevision: previous.revision,
            }
          : {}),
        ...(navigator.language ? { locale: navigator.language } : {}),
        platform: "webpush",
        subscription: subscriptionBody(subscription),
      }),
      credentials: "include",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });

  return {
    capability: async () =>
      supportsPush()
        ? { available: true, fidelity: "web" }
        : {
            available: false,
            message: "Web Push is unavailable in this browser context.",
            reason: "unsupported",
          },
    disable: () =>
      lockPush(async () => {
        let row;
        try {
          row = await binding();
          if (row) await saveBinding({ ...row, state: "pending" });
        } finally {
          await stopLocal(registration);
        }
        if (!row) return;
        if (!row.installationId || !row.revision || row.endpoint !== endpoint)
          throw Error("Reviewed removal required");
        const response = await fetch(endpoint, {
          method: "DELETE",
          credentials: "same-origin",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            installationId: row.installationId,
            expectedRevision: row.revision,
          }),
          signal: AbortSignal.timeout(10000),
        });
        await requirePushResponse(response, "removal");
        if ((await response.json()).removed !== true)
          throw Error("Removal unverified");
        await pushRuntimeSetting(null);
      }),
    enable: () =>
      lockPush(async () => {
        const previous = await binding();
        if (
          previous &&
          (!["active", "paused"].includes(previous.state) ||
            !previous.installationId ||
            !previous.revision ||
            previous.key !== key ||
            previous.endpoint !== endpoint)
        )
          throw Error("Push removal or review required");
        const allowed = () => pushPermission().state === "granted";
        if (!allowed())
          throw new DeviceError(
            "permission-required",
            "Grant permission before enabling push",
          );
        let sub = await registration.pushManager.getSubscription();
        if (!previous && sub)
          throw Error("Unknown subscription requires removal");
        const applicationServerKey = urlBase64ToUint8Array(key);
        await saveBinding({ endpoint, key, ...previous, state: "starting" });
        try {
          sub ??= await registration.pushManager.subscribe({
            applicationServerKey,
            userVisibleOnly: true,
          });
          const actual = new Uint8Array(
            sub.options.applicationServerKey ?? new ArrayBuffer(0),
          );
          if (
            !allowed() ||
            actual.length !== applicationServerKey.length ||
            actual.some((v, i) => v !== applicationServerKey[i])
          )
            throw Error();
          const response = await register(sub, previous);
          await requirePushResponse(response, "registration");
          const { installationId, revision, registered } =
            await response.json();
          if (
            registered !== true ||
            ![installationId, revision].every(
              (v) => typeof v === "string" && v.trim() && v.length <= 128,
            ) ||
            (previous && installationId !== previous.installationId)
          )
            throw Error();
          await saveBinding({
            installationId,
            revision,
            key,
            endpoint,
            state: "pending",
          });
          if (
            !allowed() ||
            (await registration.pushManager.getSubscription())?.endpoint !==
              sub.endpoint
          )
            throw Error();
          await saveBinding({
            installationId,
            revision,
            key,
            endpoint,
            state: "active",
          });
        } catch {
          await stopLocal(registration);
          throw new DeviceError(
            "failed",
            "Web Push registration requires reconciliation.",
          );
        }
      }),
    onAction: async (listener) => {
      observePushEvents();
      pushActionListeners.add(listener);
      return () => {
        pushActionListeners.delete(listener);
      };
    },
    onReceived: async (listener) => {
      observePushEvents();
      pushReceivedListeners.add(listener);
      return () => {
        pushReceivedListeners.delete(listener);
      };
    },
    queryPermission: async () => pushPermission(),
    requestPermission: async () => {
      if (!supportsPush()) return pushPermission();
      try {
        await Notification.requestPermission();
        return pushPermission();
      } catch (error) {
        throw pushFailure(error, "Web Push permission request failed.");
      }
    },
  };
};

/** Install Web Push behind `@absolutejs/devices` for ordinary web pages. The
 * VAPID key and fixed authenticated endpoint are supplied by the build; page
 * code never receives a subscription credential. */
export const configurePwaPush = async (
  options: PwaPushOptions,
  suppliedRegistration?: ServiceWorkerRegistration,
): Promise<PwaPushConfigurationResult> => {
  if (!supportsPush()) return { configured: false, reason: "unsupported" };
  const current = getDeviceAdapter();
  if (current.runtime !== "web")
    return { configured: false, reason: "wrong-runtime" };
  const registration =
    suppliedRegistration ?? (await navigator.serviceWorker.ready);
  removePushAdapter?.();
  const capability = createPwaPushCapability({ ...options }, registration);
  const status = await navigator.permissions
    ?.query({ name: "notifications" })
    .catch(() => undefined);
  const withdraw = () => {
    if (Notification.permission !== "granted")
      void capability.disable().catch(() => {});
  };
  status?.addEventListener("change", withdraw);
  withdraw();

  const uninstall = installDeviceAdapter({
    ...current,
    pushNotifications: capability,
  });
  removePushAdapter = () => {
    status?.removeEventListener("change", withdraw);
    uninstall();
  };
  observePushEvents();

  return { configured: true };
};

export type PushStatus = {
  supported: boolean;
  permission: NotificationPermission | "unsupported";
  subscribed: boolean;
};

/** Whether push is supported here, the notification permission, and whether this
 *  device currently holds a push subscription. */
export const getPushStatus = async (): Promise<PushStatus> => {
  if (!supportsPush()) {
    return { permission: "unsupported", subscribed: false, supported: false };
  }
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();

  return {
    permission: Notification.permission,
    subscribed:
      subscription !== null &&
      Notification.permission === "granted" &&
      (await binding().catch(() => null))?.state === "active",
    supported: true,
  };
};

// ── Install prompt ───────────────────────────────────────────────────────────

const installListeners = new Set<(installable: boolean) => void>();
const notifyInstallable = (installable: boolean) => {
  installListeners.forEach((listener) => listener(installable));
};

export type InstallPromptOptions = {
  /** Suppress the browser's own install UI (mobile mini-infobar) by deferring
   *  the event. NOTE: Chrome logs a "Banner not shown" notice on every load when
   *  this is set, and modern Chrome no longer shows the mini-infobar anyway —
   *  so it defaults to false. The stashed event stays promptable either way. */
  suppressBrowserPrompt?: boolean;
};

/** Start listening for the browser's install signal. Call once at boot. The
 *  browser fires `beforeinstallprompt` only when the app is installable and not
 *  already installed — we stash it so a custom button can call promptInstall().
 *  By default we do NOT call preventDefault() (see {@link InstallPromptOptions}). */
export const initInstallPrompt = (options: InstallPromptOptions = {}) => {
  if (typeof window === "undefined") return;
  window.addEventListener("beforeinstallprompt", (event) => {
    if (options.suppressBrowserPrompt) event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    notifyInstallable(true);
  });
  window.addEventListener("appinstalled", () => {
    if (!deferredPrompt) return;
    deferredPrompt = null;
    notifyInstallable(false);
  });
};

/** Whether a deferred install prompt is currently available. */
export const canInstall = () => deferredPrompt !== null;

/** Subscribe to installability changes (true when a prompt becomes available,
 *  false once used or after install). Returns an unsubscribe fn. */
export const onInstallable = (listener: (installable: boolean) => void) => {
  installListeners.add(listener);

  return () => installListeners.delete(listener);
};

/** Show the native install prompt (must be called from a user gesture). Returns
 *  true if the user accepted. No-ops to false when no prompt is pending. */
export const promptInstall = async (): Promise<boolean> => {
  if (!deferredPrompt) return false;
  // Consume this one-shot event before yielding. Installation or another
  // prompt can arrive while the browser is waiting for the user's choice.
  const prompt = deferredPrompt;
  deferredPrompt = null;
  notifyInstallable(false);

  await prompt.prompt();
  return (await prompt.userChoice).outcome === "accepted";
};

// ── App icon badge ────────────────────────────────────────────────────────────

/** Set the installed-app icon badge to `count` (0 or omitted clears it). No-op
 *  where the Badging API is unavailable (most non-installed contexts). */
export const setAppBadge = (count?: number) => {
  if (typeof navigator === "undefined" || !("setAppBadge" in navigator)) return;
  if (count && count > 0) {
    void navigator.setAppBadge(count).catch(() => undefined);
  } else {
    void navigator.clearAppBadge().catch(() => undefined);
  }
};

/** Clear the app icon badge. */
export const clearAppBadge = () => setAppBadge(0);

// ── App update flow ───────────────────────────────────────────────────────────

export type AppUpdateSource = "release-probe" | "service-worker";

export type AppUpdate = {
  currentRelease?: string;
  newestRelease?: string;
  sources: readonly AppUpdateSource[];
};

export type AppUpdateSignal = {
  currentRelease?: string;
  newestRelease?: string;
  source: AppUpdateSource;
};

export type ApplyUpdateOptions = {
  /** Same-origin failed navigation destination. Used only after an explicit user action. */
  targetUrl?: string;
  /** Maximum wait for a waiting service worker to take control before a hard
   *  reload. Default 5000ms. */
  activationTimeoutMs?: number;
};

const updateListeners = new Set<(update: AppUpdate) => void>();
const updateSources = new Set<AppUpdateSource>();
let currentRelease: string | undefined;
let newestRelease: string | undefined;
let observingServiceWorker = false;
let applyingUpdate: Promise<void> | undefined;
// Set by startAppUpdateChecks({ currentRelease }): the release this page runs and
// a way to ask the server for the newest one.
let pageRelease: string | undefined;
let probeRelease: (() => Promise<string | undefined>) | undefined;

const updateSnapshot = (): AppUpdate => ({
  ...(currentRelease === undefined ? {} : { currentRelease }),
  ...(newestRelease === undefined ? {} : { newestRelease }),
  sources: [...updateSources],
});

/** Latch an app update discovered outside the service-worker lifecycle, such as
 *  a stale-release probe. Late subscribers are notified immediately, so boot
 *  order cannot lose the prompt. Repeated signals update the same state rather
 *  than scheduling reloads. */
export const announceUpdateAvailable = (signal: AppUpdateSignal): void => {
  updateSources.add(signal.source);
  currentRelease = signal.currentRelease ?? currentRelease;
  newestRelease = signal.newestRelease ?? newestRelease;
  const update = updateSnapshot();
  updateListeners.forEach((listener) => listener(update));
};

// A new worker isn't always a new app. When the server's newest release is the
// one this page already runs (the page loaded fresh during a deploy), let the
// worker take over quietly: no prompt, no reload. Otherwise it's a real update.
const settleWaitingWorker = async (registration: ServiceWorkerRegistration) => {
  if (pageRelease !== undefined && probeRelease !== undefined) {
    const newest = await probeRelease().catch(() => undefined);
    if (newest === pageRelease) {
      registration.waiting?.postMessage("SKIP_WAITING");
      return;
    }
  }
  announceUpdateAvailable({ source: "service-worker" });
};

const observeServiceWorkerUpdates = (): void => {
  if (
    observingServiceWorker ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  )
    return;
  observingServiceWorker = true;
  void navigator.serviceWorker.ready.then((registration) => {
    if (registration.waiting && navigator.serviceWorker.controller) {
      void settleWaitingWorker(registration);
    }
    registration.addEventListener("updatefound", () => {
      const next = registration.installing;
      if (!next) return;
      next.addEventListener("statechange", () => {
        if (next.state === "installed" && navigator.serviceWorker.controller) {
          void settleWaitingWorker(registration);
        }
      });
    });
  });
};

/** Fire `onAvailable` when a new app version is available from either a waiting
 *  service worker or announceUpdateAvailable(). The update state is latched, so
 *  subscribing after detection still displays the prompt. Returns an
 *  unsubscribe function. Passive detection never reloads the page. */
export const onUpdateAvailable = (
  onAvailable: (update: AppUpdate) => void,
): (() => void) => {
  updateListeners.add(onAvailable);
  observeServiceWorkerUpdates();
  if (updateSources.size > 0) onAvailable(updateSnapshot());

  return () => updateListeners.delete(onAvailable);
};

/** Ask the current service-worker registration to check for a newer script.
 *  Safe for focus/visibility polling and a no-op outside a browser. */
export const checkForUpdate = async (): Promise<void> => {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return;
  const registration = await navigator.serviceWorker.getRegistration();
  await registration?.update();
};

/** Apply the update after an explicit user action. A waiting worker is asked to
 *  activate; the page reloads once it takes control, with a bounded hard-reload
 *  fallback. Release-probe-only updates reload immediately. Concurrent calls
 *  share one operation, preventing reload loops from repeated clicks/signals. */
export const applyUpdate = (
  options: ApplyUpdateOptions = {},
): Promise<void> => {
  if (applyingUpdate !== undefined) return applyingUpdate;
  applyingUpdate = (async () => {
    if (typeof window === "undefined") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false)
      throw new Error("Reconnect to the internet before updating.");
    const target =
      options.targetUrl === undefined
        ? undefined
        : new URL(options.targetUrl, window.location.href);
    if (
      target &&
      (target.origin !== window.location.origin ||
        !/^https?:$/.test(target.protocol) ||
        target.username ||
        target.password)
    )
      throw new TypeError("Update destination must be same-origin");
    const navigate = () =>
      target ? window.location.replace(target.href) : window.location.reload();
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      navigate();
      return;
    }

    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration?.waiting) {
      navigate();
      return;
    }

    await new Promise<void>((resolve) => {
      let reloaded = false;
      const reload = () => {
        if (reloaded) return;
        reloaded = true;
        navigate();
        resolve();
      };
      navigator.serviceWorker.addEventListener("controllerchange", reload, {
        once: true,
      });
      window.setTimeout(
        reload,
        Math.max(0, options.activationTimeoutMs ?? 5000),
      );
      registration.waiting?.postMessage("SKIP_WAITING");
    });
  })();

  // A denied registration lookup must not permanently poison future clicks.
  applyingUpdate = applyingUpdate.catch((error) => {
    applyingUpdate = undefined;
    throw error;
  });
  return applyingUpdate;
};

export type ReleaseCheckAttempt = {
  startedAt: number;
  durationMs: number;
  outcome:
    | "success"
    | "transport"
    | "timeout"
    | "http"
    | "invalid-response"
    | "cancelled";
  status?: number;
  traceId?: string;
  errorName?: string;
};
export type ReleaseCheckDiagnostic = {
  checkId: string;
  previousFailedCheckId?: string;
  endpoint: string;
  trigger:
    | "initial"
    | "interval"
    | "focus"
    | "online"
    | "visible"
    | "asset-recovery"
    | "pageshow";
  outcome:
    | "failed"
    | "recovered"
    | "exhausted"
    | "cancelled"
    | "superseded"
    | "deferred";
  at: number;
  phase: "in-flight" | "awaiting-retry" | "settled";
  reason?: "cleanup" | "pagehide" | "hidden" | "offline" | "new-check";
  persisted?: boolean;
  attempts: ReleaseCheckAttempt[];
  online: boolean;
  visibility: string;
};

// Match the actual attempt, never every request to a common endpoint.
// The signal is local to the browser. No header, query or request ID is needed.
const releaseCheckRequests = new WeakMap<AbortSignal, string>();

/** True only during a diagnostic-enabled, retry-managed version GET.
 * Use this with a fetch observer when onReleaseCheck owns terminal alerts. */
export const isReleaseCheckRequest = (request: {
  method: string;
  url: string;
  signal?: AbortSignal | null;
}): boolean =>
  request.signal != null &&
  request.method === "GET" &&
  releaseCheckRequests.get(request.signal) === request.url;

export type AppUpdateCheckOptions = {
  /** Release embedded in this page. Omit to check only service workers. */
  currentRelease?: string;
  /** Same-origin JSON endpoint returning { release } or { commit }. Default /version. */
  endpoint?: string;
  /** Visible-tab polling interval; default 60000ms, minimum 1000ms. */
  intervalMs?: number;
  /** One bounded retry for transient failures, default 1000ms (250–10000ms). */
  retryDelayMs?: number;
  /** Per-attempt deadline, default 10000ms (250–30000ms). */
  timeoutMs?: number;
  /** Failure/recovery diagnostics only; normal successful polling stays quiet. */
  onReleaseCheck?: (diagnostic: ReleaseCheckDiagnostic) => void;
};

/** Keep open tabs informed without reloading them. Check immediately, every
 * visible minute, and on focus/visibility/reconnect. Release probes also work
 * without service workers. Offline/malformed responses leave the current page
 * usable; cleanup aborts in-flight probes and removes all polling listeners. */
export const startAppUpdateChecks = (
  options: AppUpdateCheckOptions = {},
): (() => void) => {
  if (typeof window === "undefined" || typeof document === "undefined")
    return () => {};
  let endpoint: URL | undefined;
  if (options.currentRelease) {
    try {
      const candidate = new URL(
        options.endpoint ?? "/version",
        window.location.href,
      );
      if (candidate.origin === window.location.origin) endpoint = candidate;
    } catch {
      /* Invalid optional probe must not break the app. */
    }
  }
  let stopped = false;
  let pageSuspended = false;
  let checking = false;
  let reported = false;
  let controller: AbortController | undefined;
  const fetchRelease = async (signal?: AbortSignal) => {
    if (!endpoint) return undefined;
    const response = await window.fetch(endpoint.href, {
      cache: "no-store",
      credentials: "same-origin",
      signal,
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (!body || typeof body !== "object") return undefined;
    return "commit" in body && typeof body.commit === "string"
      ? body.commit
      : "release" in body && typeof body.release === "string"
        ? body.release
        : undefined;
  };
  if (endpoint && options.currentRelease) {
    pageRelease = options.currentRelease;
    probeRelease = () => fetchRelease();
  }
  let retryTimer: number | undefined;
  let previousFailedCheckId: string | undefined;
  const timeoutMs = Math.min(
    30000,
    Math.max(
      250,
      Number.isFinite(options.timeoutMs) ? options.timeoutMs! : 10000,
    ),
  );
  const retryDelayMs = Math.min(
    10000,
    Math.max(
      250,
      Number.isFinite(options.retryDelayMs) ? options.retryDelayMs! : 1000,
    ),
  );
  type Interrupt = (
    outcome: "cancelled" | "superseded" | "deferred",
    reason: NonNullable<ReleaseCheckDiagnostic["reason"]>,
    persisted?: boolean,
  ) => void;
  let interrupt: Interrupt | undefined;
  const checkRelease = async (trigger: ReleaseCheckDiagnostic["trigger"]) => {
    if (!endpoint || checking || reported || stopped || pageSuspended) return;
    interrupt?.("superseded", "new-check");
    checking = true;
    const checkId =
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const priorFailedCheckId = previousFailedCheckId;
    const attempts: ReleaseCheckAttempt[] = [];
    let terminal = false;
    let phase: ReleaseCheckDiagnostic["phase"] = "in-flight";
    let pendingAttempt: ReleaseCheckAttempt | undefined;
    const report = (
      outcome: ReleaseCheckDiagnostic["outcome"],
      reason?: ReleaseCheckDiagnostic["reason"],
      persisted?: boolean,
    ) => {
      try {
        options.onReleaseCheck?.({
          checkId,
          ...(priorFailedCheckId
            ? { previousFailedCheckId: priorFailedCheckId }
            : {}),
          endpoint: endpoint!.pathname,
          trigger,
          outcome,
          phase,
          at: Date.now(),
          ...(reason ? { reason } : {}),
          ...(persisted === undefined ? {} : { persisted }),
          attempts: attempts.map((attempt) => ({ ...attempt })),
          online: navigator.onLine !== false,
          visibility: document.visibilityState,
        });
      } catch {
        /* Diagnostic consumers cannot break update recovery. */
      }
    };
    const finish = () => {
      terminal = true;
      interrupt = undefined;
      checking = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    interrupt = (outcome, reason, persisted) => {
      if (terminal) return;
      if (pendingAttempt) {
        attempts.push({
          ...pendingAttempt,
          durationMs: Math.max(0, Date.now() - pendingAttempt.startedAt),
          outcome: "cancelled",
        });
        pendingAttempt = undefined;
      }
      const activeController = controller;
      controller = undefined;
      finish();
      previousFailedCheckId = checkId;
      // Report synchronously before pagehide delivery/cleanup, including a queued
      // retry that has no active fetch. Abort completion must not emit again.
      report(outcome, reason, persisted);
      activeController?.abort();
    };
    const attempt = async (number: number): Promise<void> => {
      if (terminal || stopped || pageSuspended) return;
      phase = "in-flight";
      const startedAt = Date.now();
      const activeController = new AbortController();
      controller = activeController;
      const current: ReleaseCheckAttempt = {
        startedAt,
        durationMs: 0,
        outcome: "transport",
      };
      pendingAttempt = current;
      let timedOut = false;
      let timer: number | undefined;
      let release: string | undefined;
      let onAbort: (() => void) | undefined;
      try {
        release = await Promise.race([
          (async () => {
            if (options.onReleaseCheck)
              releaseCheckRequests.set(activeController.signal, endpoint!.href);
            const response = await window.fetch(endpoint!.href, {
              cache: "no-store",
              credentials: "same-origin",
              signal: activeController.signal,
            });
            if (terminal || activeController.signal.aborted) return undefined;
            current.status = response.status;
            const trace = response.headers.get("x-absolute-trace-id");
            if (trace && /^[a-f0-9]{32}$/i.test(trace)) current.traceId = trace;
            if (!response.ok) {
              current.outcome = "http";
              return undefined;
            }
            current.outcome = "invalid-response";
            const body: unknown = await response.json();
            if (terminal || activeController.signal.aborted) return undefined;
            const candidate =
              body && typeof body === "object"
                ? "commit" in body && typeof body.commit === "string"
                  ? body.commit
                  : "release" in body && typeof body.release === "string"
                    ? body.release
                    : undefined
                : undefined;
            if (!candidate?.trim()) return undefined;
            current.outcome = "success";
            return candidate;
          })(),
          new Promise<never>((_resolve, reject) => {
            onAbort = () =>
              reject(new DOMException("Release check aborted", "AbortError"));
            activeController.signal.addEventListener("abort", onAbort, {
              once: true,
            });
            timer = window.setTimeout(() => {
              timedOut = true;
              activeController.abort();
              reject(new Error("Release check timed out"));
            }, timeoutMs);
          }),
        ]);
      } catch (error) {
        current.errorName =
          error instanceof Error ? error.name : "UnknownError";
      } finally {
        if (timer !== undefined) window.clearTimeout(timer);
        if (onAbort)
          activeController.signal.removeEventListener("abort", onAbort);
        releaseCheckRequests.delete(activeController.signal);
        if (controller === activeController) controller = undefined;
      }
      if (terminal || stopped || pageSuspended) return;
      pendingAttempt = undefined;
      if (timedOut) current.outcome = "timeout";
      current.durationMs = Math.max(0, Date.now() - startedAt);
      attempts.push({ ...current });
      if (release) {
        phase = "settled";
        finish();
        const recovered =
          attempts.length > 1 || previousFailedCheckId !== undefined;
        previousFailedCheckId = undefined;
        if (recovered) report("recovered");
        if (stopped || pageSuspended) return;
        if (release !== options.currentRelease) {
          reported = true;
          announceUpdateAvailable({
            source: "release-probe",
            currentRelease: options.currentRelease,
            newestRelease: release,
          });
        }
        return;
      }
      const transient =
        current.outcome === "transport" ||
        current.outcome === "timeout" ||
        (current.outcome === "http" &&
          (current.status === 429 || (current.status ?? 0) >= 500));
      phase = number === 1 && transient ? "awaiting-retry" : "settled";
      previousFailedCheckId = checkId;
      report("failed");
      if (terminal || stopped || pageSuspended) return;
      if (number === 1 && transient) {
        if (
          document.visibilityState !== "visible" ||
          navigator.onLine === false
        ) {
          interrupt?.(
            "deferred",
            navigator.onLine === false ? "offline" : "hidden",
          );
          return;
        }
        checking = false;
        retryTimer = window.setTimeout(() => {
          retryTimer = undefined;
          if (terminal || stopped || pageSuspended) return;
          if (
            document.visibilityState !== "visible" ||
            navigator.onLine === false
          ) {
            interrupt?.(
              "deferred",
              navigator.onLine === false ? "offline" : "hidden",
            );
            return;
          }
          checking = true;
          void attempt(2);
        }, retryDelayMs);
        return;
      }
      finish();
      report("exhausted");
    };
    await attempt(1);
  };
  let checkingWorker = false;
  const check = (
    trigger: ReleaseCheckDiagnostic["trigger"] = "asset-recovery",
  ) => {
    if (stopped || pageSuspended) return;
    void checkRelease(trigger);
    if (!checkingWorker) {
      checkingWorker = true;
      void checkForUpdate()
        .catch(() => {})
        .finally(() => {
          checkingWorker = false;
        });
    }
  };
  const stopAssetRecovery = installAssetLoadRecovery(check);
  const whenVisible = (event?: Event) => {
    if (document.visibilityState === "visible")
      check(
        event?.type === "focus"
          ? "focus"
          : event?.type === "online"
            ? "online"
            : event?.type === "visibilitychange"
              ? "visible"
              : "interval",
      );
  };
  const onPageHide = (event: PageTransitionEvent) => {
    pageSuspended = true;
    interrupt?.("cancelled", "pagehide", event.persisted);
  };
  const onPageShow = () => {
    if (!pageSuspended || stopped) return;
    pageSuspended = false;
    if (document.visibilityState === "visible") check("pageshow");
  };
  const onUnavailable = () => {
    if (
      retryTimer !== undefined &&
      (document.visibilityState !== "visible" || navigator.onLine === false)
    )
      interrupt?.(
        "deferred",
        navigator.onLine === false ? "offline" : "hidden",
      );
  };
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("offline", onUnavailable);
  document.addEventListener("visibilitychange", onUnavailable);
  const interval = window.setInterval(
    whenVisible,
    Math.max(1000, options.intervalMs ?? 60000),
  );
  window.addEventListener("focus", whenVisible);
  window.addEventListener("online", whenVisible);
  document.addEventListener("visibilitychange", whenVisible);
  check("initial");
  return () => {
    if (stopped) return;
    stopped = true;
    interrupt?.("cancelled", "cleanup");
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("offline", onUnavailable);
    document.removeEventListener("visibilitychange", onUnavailable);
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    stopAssetRecovery();
    if (probeRelease !== undefined && pageRelease === options.currentRelease) {
      pageRelease = undefined;
      probeRelease = undefined;
    }
    controller?.abort();
    window.clearInterval(interval);
    window.removeEventListener("focus", whenVisible);
    window.removeEventListener("online", whenVisible);
    document.removeEventListener("visibilitychange", whenVisible);
  };
};

export type AutoUpdateOptions = {
  /** Quiet period (no pointer, key, wheel, touch or scroll input) a visible tab
   *  must reach before updating. Default 15000ms. */
  idleMs?: number;
  /** How often to re-check once an update is waiting but the page is busy.
   *  Default 5000ms. */
  retryMs?: number;
  /** App-specific veto, e.g. unsaved drafts. Return true to postpone. */
  isBusy?: () => boolean;
  /** Called once, just before the page reloads into the new release. */
  onApply?: () => void;
  applyOptions?: ApplyUpdateOptions;
};

const editableSelector =
  'input:not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable=""], [contenteditable="true"]';

/** Built-in "don't reload now" signals: an open dialog/modal, or focus in a
 *  field where someone may be typing. */
export const pageLooksBusy = (): boolean => {
  if (typeof document === "undefined") return false;
  const doc = document as Partial<Document>;
  if (
    typeof doc.querySelector === "function" &&
    doc.querySelector('dialog[open], [role="dialog"], [aria-modal="true"]')
  )
    return true;
  const active = doc.activeElement as Element | null | undefined;
  return (
    typeof active?.matches === "function" && active.matches(editableSelector)
  );
};

const interactionEvents = [
  "pointerdown",
  "keydown",
  "wheel",
  "touchstart",
  "scroll",
  "input",
] as const;

/** Apply app updates without asking, at a moment that cannot lose work: at once
 *  in a hidden tab, or after `idleMs` without input in a visible one, and never
 *  while a dialog is open, a field has focus or `isBusy()` returns true. Pairs
 *  with startAppUpdateChecks() for discovery; a banner from onUpdateAvailable()
 *  remains useful while the page is busy. Returns a stop function. */
export const startAutoUpdate = (
  options: AutoUpdateOptions = {},
): (() => void) => {
  if (typeof window === "undefined" || typeof document === "undefined")
    return () => {};
  const idleMs = Math.max(0, options.idleMs ?? 15000);
  const retryMs = Math.max(10, options.retryMs ?? 5000);
  let pending = false;
  let stopped = false;
  let applied = false;
  let lastInteraction = Date.now();
  let timer: number | undefined;

  const busy = () => {
    try {
      return pageLooksBusy() || options.isBusy?.() === true;
    } catch {
      return true; // An app check that fails never forces a reload.
    }
  };
  const schedule = (delay: number) => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(evaluate, Math.max(0, delay));
  };
  function evaluate() {
    timer = undefined;
    if (!pending || stopped || applied) return;
    const hidden = document.visibilityState === "hidden";
    const quietFor = Date.now() - lastInteraction;
    if (!hidden && quietFor < idleMs) return schedule(idleMs - quietFor);
    if (busy()) return schedule(retryMs);
    applied = true;
    options.onApply?.();
    void applyUpdate(options.applyOptions).catch(() => {
      applied = false; // Transient failure: try again on the next quiet moment.
      schedule(retryMs);
    });
  }
  const interacted = () => {
    lastInteraction = Date.now();
    if (pending && document.visibilityState !== "hidden") schedule(idleMs);
  };
  const visibility = () => {
    if (pending) schedule(0);
  };
  for (const event of interactionEvents)
    window.addEventListener(event, interacted, {
      capture: true,
      passive: true,
    });
  document.addEventListener("visibilitychange", visibility);
  const unsubscribe = onUpdateAvailable(() => {
    pending = true;
    schedule(0);
  });
  return () => {
    stopped = true;
    unsubscribe();
    if (timer !== undefined) window.clearTimeout(timer);
    for (const event of interactionEvents)
      window.removeEventListener(event, interacted, { capture: true });
    document.removeEventListener("visibilitychange", visibility);
  };
};
