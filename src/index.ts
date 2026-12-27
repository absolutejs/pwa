import {
  consumeNativePushPermit,
  createPushLifecycle,
  type DispatchProtection,
  type DispatchPolicy,
  type PushSubscriptionStore,
  type PushAdapter,
  type PushMessage,
  type PushSubscription as Registration,
} from "@absolutejs/dispatch";
import { createHash } from "node:crypto";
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
  actionRoutes?: Record<string, string>;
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

const stateBlock = `
var PWA_RUNTIME_DATABASE = 'absolutejs-pwa-runtime-v1';
var PWA_RUNTIME_STORE = 'settings';
var PWA_INSTALLATION_KEY = 'push.installation-id';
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
      transaction.onabort = function(){database.close();reject(transaction.error)};
      transaction.oncomplete = function(){database.close();resolve(operation.result)};
    };
  });
}
async function currentPush(revision){
 if(typeof revision!=="string"||!revision||self.Notification.permission!=="granted")return false;
 var row=JSON.parse(await pwaRuntimeSetting()||"null");
 return row&&row.state==="active"&&row.revision===revision;
}
self.addEventListener("pushsubscriptionchange",function(event){
 event.waitUntil(self.navigator.locks.request("absolute-push",async function(){
  var row=JSON.parse(await pwaRuntimeSetting()||"null");
  if(row&&row.state==="active")await pwaRuntimeSetting(JSON.stringify(Object.assign({},row,{state:"paused"})));
  (await self.registration.getNotifications()).forEach(function(n){n.close()});
 }))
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

/** Serve at the application origin. Action routes must verify the current session, revision and exact acceptance before acting. */
export const pushServiceWorker = (
  options: ServiceWorkerOptions = {},
): string => {
  const icon = options.icon ?? "";
  const badge = options.badge ?? options.icon ?? "";
  const offline = options.offline ? offlineBlock(options.offline) : "";
  const routes = Object.entries(options.actionRoutes ?? {}).map(
    ([key, url]) => [key, requireRootRelativePath(url)],
  );
  const sync = options.sync ? syncWorkerBlock : "";

  const installBody = options.skipWaiting ? "self.skipWaiting();" : "";

  return `${offline}${stateBlock}${sync}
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
  event.waitUntil((async function(){ var data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (e) { data = { title: 'Notification', body: event.data ? event.data.text() : '' }; }
  if(!data||!await currentPush(data.revision))return;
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
    data: Object.assign({},data.data,{absolutePushReceipt:data.absolutePushReceipt,revision:data.revision})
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
      revision:data.revision, receipt:data.absolutePushReceipt,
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
  await Promise.all([display, notifyClients]);})());
});
function pwaSameOriginUrl(value, fallback) {
  try {
    var parsed = new URL(value, self.location.origin);
    return parsed.origin === self.location.origin && !parsed.username && !parsed.password ? parsed : fallback;
  } catch (error) {
    return fallback;
  }
}
self.addEventListener('notificationclick', function (event) {
  var d = event.notification.data || {};
  event.notification.close();
 event.waitUntil((async function(){
 if(!await currentPush(d.revision))return;
 var reqs = new Map(${JSON.stringify(routes)});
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
  if(event.action&&reqs.has(event.action)){
   if(typeof d.receipt!=="string"||!d.receipt)return;
   var u=pwaSameOriginUrl(reqs.get(event.action),null);
   if(!u||!await currentPush(d.revision))return;
   var res=await fetch(u.href,{method:"POST",credentials:"same-origin",redirect:"error",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:event.action,receipt:d.receipt,revision:d.revision})});
   if(!res.ok)throw Error("Action refused");
   return notifyClients;
  }
  var targetUrl = pwaSameOriginUrl((event.action && links[event.action]) || d.url || '/', new URL('/', self.location.origin));
  var target = targetUrl.pathname + targetUrl.search + targetUrl.hash;
  await Promise.all([notifyClients,
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var client = list[i];
        if (client.url.indexOf(target) !== -1 && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl.href);
    })
  ]);})());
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
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      endpoint.href !== value.endpoint ||
      endpoint.href.length > 8192 ||
      !/^[A-Za-z0-9_-]{22}$/.test(auth) ||
      !/^[A-Za-z0-9_-]{87}$/.test(p256dh) ||
      Buffer.from(p256dh, "base64url")[0] !== 4
    )
      return null;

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
  /** Push services that may be called: exact HTTPS origins, or
   *  `https://*.notify.windows.com` where a service numbers its hosts. */
  origins: readonly string[];
  publicKey: string;
  privateKey: string;
  /** A `mailto:` or URL identifying the application server to push services. */
  subject: string;
  /** How long a push service may take to answer. Default 10000 ms. */
  timeoutMs?: number;
};

/* Longer than a healthy push service answer; a hung send is a failure. */
const DEFAULT_TIMEOUT_MS = 10_000;

// HTTP codes the push service returns for a subscription that no longer exists.
const GONE = 410;
const NOT_FOUND = 404;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const payloadFor = (message: PushMessage): WebPushPayload => ({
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

const TIMED_OUT = 408;
const IN_CONFLICT = 409;
const BAD_REQUEST = 400;
const SERVER_ERROR = 500;
/** A 4xx names a request the service did not take. 408 and 409 can follow one
 *  it did, and anything else says nothing either way. */
const isRefusal = (status: number) =>
  status >= BAD_REQUEST &&
  status < SERVER_ERROR &&
  status !== TIMED_OUT &&
  status !== IN_CONFLICT;

/** The push service said no to this message, so it was not sent. The browser
 *  stays registered. A ledger that sees this error knows the attempt had no
 *  effect; every other failure is still unclear. */
export class WebPushRefusedError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`The push service refused the message with HTTP ${status}`);
    this.name = "WebPushRefusedError";
    this.status = status;
  }
}

const WILDCARD = "https://*.";
/** Exact HTTPS origins, and `https://*.example.org` for hosts under one name. */
const originMatcher = (origins: readonly string[]) => {
  const exact = new Set<string>();
  const suffixes: string[] = [];
  for (const origin of origins) {
    const wildcard = origin.startsWith(WILDCARD);
    const plain = wildcard
      ? "https://" + origin.slice(WILDCARD.length)
      : origin;
    const url = new URL(plain);
    if (
      url.origin !== plain ||
      url.protocol !== "https:" ||
      plain.includes("*") ||
      // Two labels at least: never a whole top-level domain.
      (wildcard &&
        (url.port !== "" ||
          !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(url.hostname) ||
          /^[\d.]+$/.test(url.hostname)))
    )
      throw Error("Exact HTTPS origin required");
    if (wildcard) suffixes.push("." + url.hostname);
    else exact.add(origin);
  }

  return (endpoint: URL) =>
    exact.has(endpoint.origin) ||
    (endpoint.protocol === "https:" &&
      endpoint.port === "" &&
      suffixes.some((suffix) => endpoint.hostname.endsWith(suffix)));
};

export const createWebPush = (config: Partial<WebPushConfig> = {}) => {
  const {
    subject,
    publicKey,
    privateKey,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = config;
  const nativeRoute = "webpush:" + publicKey;
  const acceptsOrigin = originMatcher(config.origins ?? []);
  const isConfigured = () =>
    !!(
      subject &&
      publicKey &&
      privateKey &&
      config.origins?.length &&
      Number.isSafeInteger(timeoutMs) &&
      timeoutMs > 0 &&
      timeoutMs <= 60000
    );
  function adapterFor(row: Registration): PushAdapter {
    if (
      row.platform !== "webpush" ||
      row.route !== nativeRoute ||
      !row.revision ||
      !row.enabled
    )
      throw Error("Verified Web Push installation required");
    const subscription = parseWebPushSubscription(row.subscription);
    if (
      !subscription ||
      !acceptsOrigin(new URL(subscription.endpoint)) ||
      !isConfigured()
    )
      throw Error("Web Push route unavailable");
    const revision = row.revision;
    return Object.freeze({
      name: "webpush",
      nativeRoute,
      async send(message: PushMessage) {
        const permit = consumeNativePushPermit(
          message,
          "webpush",
          nativeRoute,
          subscription,
        );
        if (message.to !== subscription.endpoint)
          throw Error("Web Push destination changed");
        const payload = {
          ...payloadFor(message),
          revision,
          absolutePushReceipt: permit.key,
        };
        try {
          const request = webpush.generateRequestDetails(
            subscription,
            JSON.stringify(payload),
            {
              vapidDetails: {
                subject: subject!,
                privateKey: privateKey!,
                publicKey: publicKey!,
              },
            },
          );
          if (
            request.endpoint !== subscription.endpoint ||
            request.method !== "POST" ||
            !request.body
          )
            throw Error();
          return await permit.dispatch(async () => {
            const response = await fetch(subscription.endpoint, {
              method: "POST",
              body: request.body!,
              headers: Object.fromEntries(
                Object.entries(request.headers)
                  .filter(([key]) => key.toLowerCase() !== "content-length")
                  .map(([k, v]) => [k, String(v)]),
              ),
              redirect: "error",
              credentials: "omit",
              signal: AbortSignal.timeout(timeoutMs),
            });
            void response.body?.cancel().catch(() => {});
            const status = response.status;
            if (response.redirected) throw Error();
            if (status === GONE || status === NOT_FOUND) return { status };
            if (isRefusal(status)) throw new WebPushRefusedError(status);
            if (status !== 201) throw Error();
            const location = response.headers.get("location");
            // Accepted (RFC 8030, 5), by a service that names no message.
            // The attempt names it instead.
            if (location === null)
              return {
                status,
                id: createHash("sha256")
                  .update("webpush-attempt:" + permit.key)
                  .digest("hex"),
              };
            if (
              location.length > 8192 ||
              location.includes(",") ||
              !location.trim()
            )
              throw Error();
            const resource = new URL(location, subscription.endpoint);
            if (
              resource.origin !== new URL(subscription.endpoint).origin ||
              resource.username ||
              resource.password ||
              resource.hash ||
              resource.href === subscription.endpoint
            )
              throw Error();
            return {
              status,
              id: createHash("sha256").update(resource.href).digest("hex"),
            };
          });
        } catch (error) {
          if (error instanceof WebPushRefusedError) throw error;
          throw Error("Web Push submission requires review");
        }
      },
    });
  }
  const managed = (options: {
    protection: DispatchProtection;
    policies?: ReadonlyArray<DispatchPolicy>;
    store: PushSubscriptionStore;
  }) =>
    createPushLifecycle({
      protection: options.protection,
      ...(options.policies ? { policies: options.policies } : {}),
      store: options.store,
      adapterFor,
      maxAttempts: 1,
    });
  return Object.freeze({
    isConfigured,
    nativeRoute,
    adapterFor,
    managed,
    send: (
      options: Parameters<typeof managed>[0],
      ...args: Parameters<ReturnType<typeof managed>["send"]>
    ) => managed(options).send(...args),
  });
};
export type WebPushSender = ReturnType<typeof createWebPush>;
