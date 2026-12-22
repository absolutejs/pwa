// @absolutejs/pwa — framework-agnostic PWA + Web Push primitives (server).
//
// Provides the three server-side pieces every installable, push-capable app
// needs: a web app manifest, the push service-worker script, and a VAPID Web
// Push sender that classifies dead endpoints so you can prune them. It is
// storage- and framework-agnostic: you decide how subscriptions are stored and
// how routes are mounted. The browser glue lives in `@absolutejs/pwa/client`.
import webpush from "web-push";
import { syncWorkerBlock } from "./generatedSyncWorker";

// ── Web app manifest ────────────────────────────────────────────────────────

export type PwaIcon = {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
};

/** An app shortcut — a jump target the OS exposes on the icon's context menu
 *  (right-click the dock/taskbar icon, long-press on mobile). */
export type WebAppShortcut = {
  name: string;
  short_name?: string;
  description?: string;
  url: string;
  icons?: PwaIcon[];
};

/** Register the app as an OS share target. The OS posts the shared content to
 *  `action`; `params` maps the shared title/text/url onto your query/form keys. */
export type WebShareTarget = {
  action: string;
  method?: "GET" | "POST";
  enctype?: string;
  params: { title?: string; text?: string; url?: string };
};

export type WebAppManifestConfig = {
  name: string;
  shortName: string;
  icons: PwaIcon[];
  description?: string;
  themeColor?: string;
  backgroundColor?: string;
  display?: "standalone" | "fullscreen" | "minimal-ui" | "browser";
  startUrl?: string;
  scope?: string;
  shortcuts?: WebAppShortcut[];
  shareTarget?: WebShareTarget;
};

export type WebAppManifest = {
  name: string;
  short_name: string;
  description?: string;
  icons: PwaIcon[];
  theme_color: string;
  background_color: string;
  display: string;
  start_url: string;
  scope: string;
  shortcuts?: WebAppShortcut[];
  share_target?: WebShareTarget;
};

/** Build a spec-shaped web app manifest from a friendly config. Serve the
 *  result as `application/manifest+json` at e.g. `/manifest.webmanifest`. */
export const createWebAppManifest = (
  config: WebAppManifestConfig,
): WebAppManifest => ({
  background_color: config.backgroundColor ?? "#ffffff",
  description: config.description,
  display: config.display ?? "standalone",
  icons: config.icons,
  name: config.name,
  scope: config.scope ?? "/",
  ...(config.shareTarget ? { share_target: config.shareTarget } : {}),
  short_name: config.shortName,
  ...(config.shortcuts ? { shortcuts: config.shortcuts } : {}),
  start_url: config.startUrl ?? "/",
  theme_color: config.themeColor ?? "#000000",
});

// ── Service worker ──────────────────────────────────────────────────────────

/** Opt-in offline support for the service worker. When set, the SW precaches the
 *  `fallback` page (+ any `precache` URLs) on install, serves navigations
 *  network-first with the cached fallback when offline, and serves same-origin
 *  requests under `assetPrefix` stale-while-revalidate (instant from cache, then
 *  refetched in the background) so assets under a stable filename still update. */
export type OfflineConfig = {
  /** A precached page served when a navigation fails offline (e.g. "/offline.html"). */
  fallback: string;
  /** Extra same-origin URLs to precache on install. */
  precache?: string[];
  /** Same-origin path prefix served stale-while-revalidate (e.g. "/assets/"). */
  assetPrefix?: string;
  /** Cache bucket name — bump it to invalidate old caches. */
  cacheName?: string;
};

/** Re-register a rotated push subscription with no app open. Browsers
 *  occasionally rotate a push subscription's keys and fire
 *  `pushsubscriptionchange`; without handling it, the old endpoint silently
 *  goes dead and the user stops getting push. With this set, the worker
 *  re-subscribes with the same VAPID key and POSTs the fresh subscription to
 *  the same-origin trusted Auth route with its opaque installation identity. */
export type PushResubscribeConfig = {
  /** VAPID public key (base64url) — same one passed to `subscribeToPush`. */
  applicationServerKey: string;
  /** Root-relative Auth route. Cross-origin URLs are rejected before the
   *  worker is generated. Defaults to `/auth/push`. */
  subscribePath?: string;
};

export type ServiceWorkerOptions = {
  /** Icon shown on the notification + as its badge. */
  icon?: string;
  badge?: string;
  /** Enable offline caching + a fallback page. Omit for push-only (no fetch handler). */
  offline?: OfflineConfig;
  /** Activate a new worker immediately on install (default false). Leave false to
   *  support an in-app "new version — reload" prompt: the new SW waits until the
   *  client posts `SKIP_WAITING` (via applyUpdate). A fresh first install still
   *  activates right away regardless. */
  skipWaiting?: boolean;
  /** Auto-recover a rotated push subscription via `pushsubscriptionchange`. */
  resubscribe?: PushResubscribeConfig;
  /** Bundle Absolute Sync's finite IndexedDB runner into this worker. The page
   *  provisions its same-origin endpoint and opaque Auth namespace at runtime;
   *  neither credentials nor application data are embedded in this script. */
  sync?: boolean;
};

const requireRootRelativePath = (value: string) => {
  if (!value.startsWith("/") || value.startsWith("//"))
    throw new TypeError("Web Push registration must use a root-relative path.");
  const parsed = new URL(value, "https://absolute.invalid");
  if (parsed.origin !== "https://absolute.invalid")
    throw new TypeError("Web Push registration must remain same-origin.");
  return `${parsed.pathname}${parsed.search}`;
};

const resubscribeBlock = (resubscribe: PushResubscribeConfig): string => `
var PWA_VAPID_KEY = ${JSON.stringify(resubscribe.applicationServerKey)};
var PWA_SUBSCRIBE_PATH = ${JSON.stringify(requireRootRelativePath(resubscribe.subscribePath ?? "/auth/push"))};
var PWA_RUNTIME_DATABASE = 'absolutejs-pwa-runtime-v1';
var PWA_RUNTIME_STORE = 'settings';
var PWA_INSTALLATION_KEY = 'push.installation-id';
function pwaB64ToUint8(base64) {
  var padding = '='.repeat((4 - base64.length % 4) % 4);
  var b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  var raw = self.atob(b64);
  var out = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function pwaRuntimeSetting(value) {
  return new Promise(function (resolve, reject) {
    var request = indexedDB.open(PWA_RUNTIME_DATABASE, 1);
    request.onupgradeneeded = function () {
      if (!request.result.objectStoreNames.contains(PWA_RUNTIME_STORE)) request.result.createObjectStore(PWA_RUNTIME_STORE);
    };
    request.onerror = function () { reject(request.error); };
    request.onsuccess = function () {
      var database = request.result;
      var transaction = database.transaction(PWA_RUNTIME_STORE, value === undefined ? 'readonly' : 'readwrite');
      var store = transaction.objectStore(PWA_RUNTIME_STORE);
      var operation = value === undefined ? store.get(PWA_INSTALLATION_KEY) : value === null ? store.delete(PWA_INSTALLATION_KEY) : store.put(value, PWA_INSTALLATION_KEY);
      operation.onerror = function () { database.close(); reject(operation.error); };
      operation.onsuccess = function () {
        var result = value === undefined && typeof operation.result === 'string' ? operation.result : null;
        database.close();
        resolve(result);
      };
    };
  });
}
function pwaRegisterSubscription(sub, installationId) {
  var json = sub.toJSON();
  var body = { platform: 'webpush', subscription: { endpoint: sub.endpoint, keys: json.keys } };
  if (installationId) body.installationId = installationId;
  return fetch(new URL(PWA_SUBSCRIBE_PATH, self.location.origin).href, {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    credentials: 'include',
    redirect: 'error',
    body: JSON.stringify(body)
  }).then(function (response) {
    if (response.status === 409 && installationId) {
      return pwaRuntimeSetting(null).then(function () { return pwaRegisterSubscription(sub, null); });
    }
    if (!response.ok) throw new Error('Push registration failed with HTTP ' + response.status);
    return response.json();
  }).then(function (result) {
    if (!result || typeof result.installationId !== 'string' || !result.installationId) throw new Error('Push registration returned an invalid installation identity.');
    return pwaRuntimeSetting(result.installationId);
  });
}
// The browser rotated our subscription → re-subscribe with the same VAPID key
// and re-register the fresh endpoint so push keeps flowing.
self.addEventListener('pushsubscriptionchange', function (event) {
  event.waitUntil(
    self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: pwaB64ToUint8(PWA_VAPID_KEY)
    }).then(function (sub) {
      return pwaRuntimeSetting().then(function (installationId) {
        return pwaRegisterSubscription(sub, installationId);
      });
    }).catch(function () {})
  );
});`;

const offlineBlock = (offline: OfflineConfig): string => {
  const cacheName = offline.cacheName ?? "pwa-cache-v1";
  const precache = [offline.fallback, ...(offline.precache ?? [])];
  const assetPrefix = offline.assetPrefix ?? "";

  return `
var PWA_CACHE = ${JSON.stringify(cacheName)};
var PWA_PRECACHE = ${JSON.stringify(precache)};
var PWA_FALLBACK = ${JSON.stringify(offline.fallback)};
var PWA_ASSET_PREFIX = ${JSON.stringify(assetPrefix)};
self.addEventListener('install', function (event) {
  event.waitUntil(caches.open(PWA_CACHE).then(function (c) { return c.addAll(PWA_PRECACHE); }));
});
self.addEventListener('activate', function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== PWA_CACHE; }).map(function (k) { return caches.delete(k); }));
  }));
});
self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(function () { return caches.match(PWA_FALLBACK); }));
    return;
  }
  if (PWA_ASSET_PREFIX && url.pathname.indexOf(PWA_ASSET_PREFIX) === 0) {
    // Stale-while-revalidate: serve the cached copy instantly (fast + offline),
    // but ALWAYS refetch in the background and update the cache. Plain cache-first
    // would pin an asset served under a STABLE (non-content-hashed) filename —
    // e.g. a generated CSS bundle — forever, so a new deploy never reached an
    // installed PWA until cacheName was bumped. SWR self-heals: the next load
    // gets the fresh asset. Only cache successful, non-opaque responses.
    event.respondWith(caches.open(PWA_CACHE).then(function (c) {
      return c.match(req).then(function (cached) {
        var fetching = fetch(req).then(function (res) {
          if (res && res.status === 200 && res.type === 'basic') {
            c.put(req, res.clone());
          }
          return res;
        }).catch(function () { return cached; });

        // When serving from cache, keep the worker alive until the background
        // revalidation lands. Without waitUntil the browser may terminate the
        // SW as soon as the cached response is returned — the refetch dies
        // mid-flight, the cache never updates, and SWR silently degrades back
        // to cache-first (stale assets across deploys).
        if (cached) event.waitUntil(fetching.catch(function () {}));

        return cached || fetching;
      });
    }));
  }
});`;
};

/** The push service-worker script (a string to serve at e.g. `/sw.js` with a
 *  `Service-Worker-Allowed: /` header). Handles `push` (renders the payload as a
 *  notification) and `notificationclick` (focuses an open tab on the payload's
 *  `url`, or opens it). If the payload carries `actions` + `actionRequests`, the
 *  notification renders buttons and tapping one fires the matching authenticated
 *  request (same-origin, with cookies) instead of opening a tab. Pass `offline`
 *  to also cache an app shell + fallback page, or `resubscribe` to auto-recover
 *  a browser-rotated subscription. The push payload should be JSON:
 *  `{ title, body, url, tag, icon, badge, actions, actionRequests,
 *  quietWhenFocused }`. */
export const pushServiceWorker = (
  options: ServiceWorkerOptions = {},
): string => {
  const icon = options.icon ?? "";
  const badge = options.badge ?? options.icon ?? "";
  const offline = options.offline ? offlineBlock(options.offline) : "";
  const resubscribe = options.resubscribe
    ? resubscribeBlock(options.resubscribe)
    : "";
  const sync = options.sync ? syncWorkerBlock : "";

  const installBody = options.skipWaiting ? "self.skipWaiting();" : "";

  return `${offline}${resubscribe}${sync}
self.addEventListener('install', function () { ${installBody} });
self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});
// The client posts this (applyUpdate) to swap to a freshly-installed worker.
self.addEventListener('message', function (event) {
  if (event.data === 'SKIP_WAITING' || (event.data && event.data.type === 'SKIP_WAITING')) {
    self.skipWaiting();
  }
});
self.addEventListener('push', function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (e) { data = { title: 'Notification', body: event.data ? event.data.text() : '' }; }
  // Reflect an unread count onto the app icon, even when no window is open.
  if (typeof data.badgeCount === 'number' && self.navigator && self.navigator.setAppBadge) {
    if (data.badgeCount > 0) self.navigator.setAppBadge(data.badgeCount);
    else if (self.navigator.clearAppBadge) self.navigator.clearAppBadge();
  }
  var title = data.title || 'Notification';
  var portable = {
    id: typeof data.id === 'string' && data.id ? data.id : String(Date.now()),
    title: title,
    body: typeof data.body === 'string' ? data.body : '',
    data: data.data && typeof data.data === 'object' ? data.data : {}
  };
  var notifyClients = self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    list.forEach(function (client) {
      client.postMessage({ type: 'ABSOLUTE_PUSH_RECEIVED', notification: portable });
    });
  });
  var display = self.registration.showNotification(title, {
    body: data.body || '',
    icon: data.icon || ${JSON.stringify(icon)},
    badge: data.badge || ${JSON.stringify(badge)},
    tag: data.tag,
    actions: Array.isArray(data.actions) ? data.actions : [],
    data: {
      url: data.url || '/',
      actionLinks: data.actionLinks || {},
      actionRequests: data.actionRequests || {},
      portable: portable
    }
  });
  // Someone already looking at the page the notice is about doesn't need it.
  // Browsers expect every push to show something, so it is shown and closed
  // straight away rather than skipped.
  if (data.quietWhenFocused) {
    var quietTarget = pwaSameOriginUrl(data.url || '/', null);
    display = display.then(function () {
      if (!quietTarget) return;
      return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
        var watching = list.some(function (client) {
          return client.focused && client.visibilityState === 'visible' &&
            pwaSameOriginUrl(client.url, null) !== null &&
            pwaSameOriginUrl(client.url, null).pathname.indexOf(quietTarget.pathname) === 0;
        });
        if (!watching) return;
        return self.registration.getNotifications().then(function (shown) {
          shown.forEach(function (notice) {
            if (notice.data && notice.data.portable && notice.data.portable.id === portable.id) notice.close();
          });
        });
      });
    });
  }
  event.waitUntil(Promise.all([display, notifyClients]));
});
function pwaSameOriginUrl(value, fallback) {
  try {
    var parsed = new URL(value, self.location.origin);
    return parsed.origin === self.location.origin ? parsed : fallback;
  } catch (error) {
    return fallback;
  }
}
self.addEventListener('notificationclick', function (event) {
  var d = event.notification.data || {};
  var reqs = d.actionRequests || {};
  var links = d.actionLinks || {};
  var portable = d.portable || { id: String(Date.now()), data: {} };
  var notifyClients = self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    list.forEach(function (client) {
      client.postMessage({
        type: 'ABSOLUTE_PUSH_ACTION',
        action: { actionId: event.action || 'tap', notification: portable }
      });
    });
  });
  // An action button with a configured request → fire it (same-origin, with
  // cookies) and dismiss, without opening a tab. The server re-checks the caller.
  if (event.action && reqs[event.action]) {
    var r = reqs[event.action];
    event.notification.close();
    var requestUrl = pwaSameOriginUrl(r.url, null);
    event.waitUntil(Promise.all([
      notifyClients,
      requestUrl ? fetch(requestUrl.href, {
        method: r.method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(r.body || {})
      }).catch(function () {}) : Promise.resolve()
    ]));
    return;
  }
  event.notification.close();
  var targetUrl = pwaSameOriginUrl((event.action && links[event.action]) || d.url || '/', new URL('/', self.location.origin));
  var target = targetUrl.pathname + targetUrl.search + targetUrl.hash;
  event.waitUntil(Promise.all([notifyClients,
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var client = list[i];
        if (client.url.indexOf(target) !== -1 && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  ]));
});
`.trim();
};

// ── Web Push (VAPID) sender ──────────────────────────────────────────────────

export type WebPushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

/** Validate and normalize browser `PushSubscription.toJSON()` output at a
 * server boundary. Returns null for malformed or non-HTTPS subscriptions so
 * hosts do not have to hand-roll credential parsing. */
export const parseWebPushSubscription = (
  value: unknown,
): WebPushSubscription | null => {
  if (!isRecord(value) || typeof value.endpoint !== "string") return null;
  if (!isRecord(value.keys)) return null;
  const { auth, p256dh } = value.keys;
  if (typeof auth !== "string" || typeof p256dh !== "string") return null;
  if (auth.length === 0 || p256dh.length === 0) return null;
  try {
    const endpoint = new URL(value.endpoint);
    if (endpoint.protocol !== "https:") return null;

    return {
      endpoint: endpoint.toString(),
      keys: { auth, p256dh },
    };
  } catch {
    return null;
  }
};

/** A notification action button (rendered by the OS under the notification). */
export type WebPushAction = {
  /** Identifies the button; echoed back as `event.action` on click. */
  action: string;
  title: string;
  icon?: string;
};

/** Tells the service worker what authenticated request to fire when a given
 *  notification action is tapped — keyed by the action id. The fetch is sent
 *  same-origin with `credentials: 'include'`, so the server re-validates the
 *  caller from the session cookie (a spoofed push can't forge it). */
export type WebPushActionRequest = {
  url: string;
  /** Defaults to "POST". */
  method?: string;
  /** JSON-serialized as the request body. */
  body?: unknown;
};

export type WebPushPayload = {
  /** Stable receipt identity forwarded to open clients; never a subscription credential. */
  id: string;
  title: string;
  body: string;
  /** Provider-neutral application data forwarded to receipt listeners. */
  data?: Record<string, unknown>;
  url?: string;
  tag?: string;
  icon?: string;
  badge?: string;
  /** Action buttons shown on the notification. */
  actions?: WebPushAction[];
  /** Per-action request the SW fires on tap (action id → request). When an
   *  action has a request, the SW fetches it instead of opening `url`. */
  actionRequests?: Record<string, WebPushActionRequest>;
  /** Per-action application route opened when no authenticated request is configured. */
  actionLinks?: Record<string, string>;
  /** Close the notification as soon as it is shown when a focused, visible
   *  window of this origin is already on `url` (or a page under it): the
   *  person is looking at what it is about. Browsers expect each push to show
   *  a notification, so it is shown and closed rather than skipped. */
  quietWhenFocused?: boolean;
  /** Unread/pending count to show on the app icon badge (0 clears it). The SW
   *  applies it on receipt, so the badge updates even with no window open. */
  badgeCount?: number;
};

export type WebPushConfig = {
  publicKey: string;
  privateKey: string;
  /** A `mailto:` or URL identifying the application server to push services. */
  subject: string;
  /** How long a push service may take to answer. Default 10000 ms. */
  timeoutMs?: number;
};

/** Why a send failed when the push service gave no status: VAPID keys aren't
 *  set, the push service couldn't be reached or didn't answer in time, or the
 *  subscription itself is malformed (one device's problem). */
export type WebPushFailure =
  | "not-configured"
  | "unreachable"
  | "timeout"
  | "invalid-subscription";

/** Outcome of one send. `gone` means the push service reported the endpoint
 *  permanently dead (404/410) — drop it from your store. A failure says why:
 *  `status` when the push service answered (401/403 is your VAPID key, 413
 *  the payload, 429 its rate limit), otherwise `failure`. */
export type WebPushSendResult = {
  ok: boolean;
  gone: boolean;
  status?: number;
  failure?: WebPushFailure;
};

/* Longer than a healthy push service answer; a hung send is a failure. */
const DEFAULT_TIMEOUT_MS = 10_000;

// HTTP codes the push service returns for a subscription that no longer exists.
const GONE = 410;
const NOT_FOUND = 404;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Create a Web Push sender bound to your VAPID keys. Pass a partial/empty
 *  config (e.g. unset env) and `isConfigured()` returns false and sends no-op —
 *  so push degrades gracefully to your email/in-app fallback. */
export const createWebPush = (config: Partial<WebPushConfig> = {}) => {
  const configured = Boolean(config.publicKey && config.privateKey);
  if (configured && config.publicKey && config.privateKey) {
    webpush.setVapidDetails(
      config.subject ?? "mailto:admin@example.com",
      config.publicKey,
      config.privateKey,
    );
  }

  const send = async (
    subscription: WebPushSubscription,
    payload: WebPushPayload,
  ): Promise<WebPushSendResult> => {
    if (!configured)
      return { failure: "not-configured", gone: false, ok: false };
    let request: ReturnType<typeof webpush.generateRequestDetails>;
    try {
      request = webpush.generateRequestDetails(
        subscription,
        JSON.stringify(payload),
      );
    } catch {
      // web-push refuses a subscription it can't encrypt for.
      return { failure: "invalid-subscription", gone: false, ok: false };
    }
    let status: number;
    try {
      /* Sent with fetch, not web-push's own request: under Bun, node:https
       * never times out a stalled TLS handshake, and a send must end. */
      const response = await fetch(request.endpoint, {
        body: request.body ?? null,
        headers: Object.fromEntries(
          Object.entries(request.headers)
            .filter(([name]) => name.toLowerCase() !== "content-length")
            .map(([name, value]) => [name, String(value)]),
        ),
        method: request.method,
        redirect: "error",
        signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      status = response.status;
      await response.body?.cancel();
    } catch (error) {
      return {
        failure:
          isRecord(error) && error.name === "TimeoutError"
            ? "timeout"
            : "unreachable",
        gone: false,
        ok: false,
      };
    }
    if (status >= 200 && status < 300) return { gone: false, ok: true };

    return {
      gone: status === GONE || status === NOT_FOUND,
      ok: false,
      status,
    };
  };

  /** Fan a payload out to many devices. Returns the endpoints that are gone so
   *  the caller can prune them in one batch. */
  const sendMany = async (
    subscriptions: WebPushSubscription[],
    payload: WebPushPayload,
  ): Promise<{
    gone: string[];
    failed: Array<{ endpoint: string } & WebPushSendResult>;
  }> => {
    if (subscriptions.length === 0) return { failed: [], gone: [] };
    const results = await Promise.all(
      subscriptions.map(async (subscription) => ({
        endpoint: subscription.endpoint,
        result: await send(subscription, payload),
      })),
    );

    return {
      // Everything else that failed, with why: a wrong VAPID key fails every
      // one of these, and isn't a reason to prune anything.
      failed: results
        .filter((entry) => !entry.result.ok && !entry.result.gone)
        .map((entry) => ({ endpoint: entry.endpoint, ...entry.result })),
      gone: results
        .filter((entry) => entry.result.gone)
        .map((entry) => entry.endpoint),
    };
  };

  return { isConfigured: () => configured, send, sendMany };
};

export type WebPushSender = ReturnType<typeof createWebPush>;
