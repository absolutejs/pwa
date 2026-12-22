# @absolutejs/pwa

Framework-agnostic primitives for turning any app into an installable,
offline-capable, push-capable PWA: a **web app manifest**, **finite background
Sync**, the **push service worker**, a **VAPID Web Push sender** that flags dead
endpoints, and **browser glue** for service-worker registration + subscription.

Its direct primitives remain storage- and framework-agnostic. AbsoluteJS builds
add the recommended path: Auth owns registration, Dispatch owns lifecycle and
fanout, and page code uses only `@absolutejs/devices`.

```bash
bun add @absolutejs/pwa
```

## Server

```ts
import {
  createWebAppManifest,
  pushServiceWorker,
  createWebPush,
} from "@absolutejs/pwa";

const ICON = "/icons/app-512.png";

// Serve as application/manifest+json at /manifest.webmanifest
export const manifest = createWebAppManifest({
  name: "My App",
  shortName: "MyApp",
  themeColor: "#6366f1",
  icons: [
    { src: ICON, sizes: "192x192", type: "image/png", purpose: "any" },
    { src: ICON, sizes: "512x512", type: "image/png", purpose: "any" },
  ],
});

// Serve as text/javascript at /sw.js with header `Service-Worker-Allowed: /`.
// Pass `offline` to also precache an app shell + serve a fallback page when a
// navigation fails offline, and cache same-origin assets cache-first.
export const sw = pushServiceWorker({
  icon: ICON,
  offline: { fallback: "/offline.html", assetPrefix: "/assets/" },
  sync: true,
});

// VAPID sender — pass empty/unset keys and it no-ops (isConfigured() === false),
// so push degrades gracefully to your email/in-app fallback.
const push = createWebPush({
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY,
  subject: "mailto:you@example.com",
});

// Fan out to a user's devices; prune whatever it reports gone.
const { gone, failed } = await push.sendMany(subscriptions, {
  title: "New match",
  body: "Acme Co. just replied.",
  url: "/inbox",
});
await pruneEndpoints(gone); // your storage
// Everything else that failed, with why. Never prune these: a 401/403 is
// your VAPID key, 413 the payload, 429 the push service's rate limit.
for (const { status, failure } of failed) log(status ?? failure);
```

Each send says why it failed: `status` when the push service answered,
otherwise `failure` (`not-configured`, `unreachable`, `timeout` after
`timeoutMs`, default 10 s, or `invalid-subscription` for a device whose keys
can't be encrypted for). Pushes go out through `fetch` with a real deadline;
under Bun, `node:https` never times out a stalled TLS handshake.

Mounting is yours. With Elysia:

```ts
new Elysia()
  .get("/manifest.webmanifest", ({ set }) => {
    set.headers["content-type"] = "application/manifest+json";
    return manifest;
  })
  .get("/sw.js", ({ set }) => {
    set.headers["content-type"] = "text/javascript";
    set.headers["service-worker-allowed"] = "/";
    return sw;
  });
```

## Portable push in AbsoluteJS

In an AbsoluteJS application, importing `pushNotifications` and enabling `pwa`
automatically generates the browser adapter and subscription-rotation worker.
Set the public `VAPID_PUBLIC_KEY` in the build environment; keep
`VAPID_PRIVATE_KEY` only in the trusted delivery process. Configure Auth once
with a Dispatch lifecycle at `auth({ push: ... })`. The browser can submit only
its provider credential and opaque installation ID—Auth derives user, tenant,
and topics on the server.

```ts
import { pushNotifications } from "@absolutejs/devices";

await pushNotifications.requestPermission();
await pushNotifications.enable();
```

The same page code uses APNs/FCM in a Capacitor shell and Web Push in a browser.
For direct PWA integrations, pass `push` to `registerServiceWorker()` or call
`configurePwaPush()` explicitly. Installation identity is shared with the
service worker in IndexedDB so browser subscription rotation updates the same
trusted server record even when no page is open.

Dispatch users can import `createWebPushDispatchAdapter` from
`@absolutejs/pwa/dispatch`; it maps provider-neutral messages to the Web Push
sender and says what each failure means: the push service's own status
(so Dispatch reads a wrong VAPID key as credentials, not an outage), or a
`dispatchFailure` hint (`not-configured`, `timeout`, `down`, or `person` for
one dead or malformed device). Dispatch's health then judges Web Push like
any other provider.

## Client

```ts
import {
  registerServiceWorker,
  getPushStatus,
  subscribeToPush,
  unsubscribeFromPush,
} from "@absolutejs/pwa/client";

// At boot. By default this waits for page load, then retries transient
// browser/network failures up to three total attempts.
await registerServiceWorker(); // defaults to "/sw.js"

// Toggle on: returns the subscription JSON — send it through your typed API.
const subscription = await subscribeToPush(vapidPublicKey);
await api.push.subscriptions.post(subscription);

// Toggle off: returns the endpoint to drop server-side.
const endpoint = await unsubscribeFromPush();
await api.push.subscriptions.delete({ endpoint });

const status = await getPushStatus(); // { supported, permission, subscribed }
```

### Offline Sync

`@absolutejs/pwa` can provision `@absolutejs/sync` automatically for an
authenticated browser app. Generate the worker with `sync: true`, then enable
the client bridge during registration:

```ts
await registerServiceWorker("/sw.js", { sync: {} });
```

The Sync browser runtime is loaded lazily only when this bridge is enabled, so
manifest-, install-, and push-only applications do not pay its client cost.

AbsoluteJS supplies `storageSchema` automatically by composing the app schema
with declarative metadata from installed Sync packs. The same JSON-safe plan is
used by the foreground client and service worker, so IndexedDB upgrades before
either runtime reads cached rows or flushes the durable outbox. Direct PWA
integrations may pass that component bundle through `sync.storageSchema`.

The bundle also carries local-data sensitivity, retention, and quota rules.
Browsers do not receive pretend encryption backed by a key stored beside the
ciphertext: an encryption-required record fails closed unless the direct PWA
integration supplies an audited Sync protection provider. Portable packs can
instead declare `onProtectionUnavailable: "memory-only"`; the feature keeps its
live browser state and online-only mutations without writing sensitive rows or
arguments to IndexedDB, while the same bundle is durably encrypted by the
native Keychain/Keystore-backed adapter.
Quota pressure evicts complete cached projections and never the durable outbox.

With `@absolutejs/auth` and `syncSocket()` mounted, no page-level token or
collection list is needed. The client performs a strict same-origin JSON `POST`
to `/__absolute/sync/principal` using the existing HTTP-only session cookie. The
response contains only an opaque account namespace. Foreground Sync clients and
the worker share a namespaced IndexedDB store; the worker discovers persisted
`id`-keyed collection descriptors, flushes the durable outbox, and pulls finite
updates through `/__absolute/sync/background`.

Background Sync is best-effort because browser support and scheduling vary.
Online, focus, and visible-page events also reconnect and flush active clients,
so foreground/resume remains the correctness path. Native apps continue using
their Bearer-based Auth transport rather than this cookie-session bridge.

Advanced endpoints, limits, and the shared database name are configurable:

```ts
await registerServiceWorker("/sw.js", {
  sync: {
    endpoint: "/__absolute/sync/background",
    principalEndpoint: "/__absolute/sync/principal",
    databaseName: "absolutejs-sync-v1",
    maxMutations: 50,
    maxPulls: 50,
  },
});
```

Both endpoints must resolve to the page's exact origin and redirects are
refused. Cookies, bearer tokens, mutation arguments, and application rows are
never embedded in the worker script or service-worker messages. If the session
is absent, the worker configuration is cleared. On focus, online, and visible
page transitions, the bridge resolves the principal again before syncing. An
account change aborts the old run, clears its runtime, and installs the new
opaque namespace before any new work starts. `configurePwaSync()` is also
exported for hosts that register their worker separately.

Observe sanitized run outcomes without sending application data to AbsoluteJS:

```ts
import { getLastPwaSyncResult, onPwaSyncResult } from "@absolutejs/pwa/client";

const unsubscribe = onPwaSyncResult((result) => {
  // { ok, durationMs, trigger, acknowledged?, pulled?, ... }
  console.log(result);
});

const latest = getLastPwaSyncResult();
```

The same aggregate result is dispatched on `window` as the
`absolute:pwa-sync-result` custom event. Its contract permits only status,
duration, trigger, and aggregate counts; namespaces, endpoints, credentials,
mutation arguments, and rows are discarded at the page boundary. This is an
application-observable signal, not built-in analytics or a phone-home channel.

### Install prompt

Capture the browser's install signal and drive it from your own button:

```ts
import {
  initInstallPrompt,
  onInstallable,
  promptInstall,
  canInstall,
} from "@absolutejs/pwa/client";

initInstallPrompt(); // once at boot

// React to availability (show/hide your install button):
const off = onInstallable((installable) => setShowInstall(installable));

// From a click handler (must be a user gesture):
const accepted = await promptInstall();
```

### Embedded browsers and capability UX

Feature-detect before offering browser-dependent actions, then use embedded-
browser identity only to explain an unavailable capability:

```ts
import {
  detectEmbeddedBrowser,
  getBrowserCapabilities,
} from "@absolutejs/pwa/client";

const capabilities = getBrowserCapabilities();
if (!capabilities.pushNotifications && capabilities.embeddedBrowser) {
  showOpenInBrowserHelp(capabilities.embeddedBrowser.app);
}

// Pure user-agent classification is also available for SSR/tests.
detectEmbeddedBrowser(request.headers.get("user-agent") ?? "");
```

Detection is deliberately conservative: Facebook, Instagram, and Messenger are
identified only from their explicit host-app markers. Unknown WebViews return
`null`; capability checks remain authoritative.

### App update prompt

One latched update flow handles both waiting service workers and release probes.
Detection never reloads the page; only the user's update action does:

```ts
import {
  announceUpdateAvailable,
  applyUpdate,
  checkForUpdate,
  onUpdateAvailable,
} from "@absolutejs/pwa/client";

// Render your framework's branded prompt. A signal received before this
// subscription is retained and delivered immediately.
const off = onUpdateAvailable(() => showUpdatePrompt());

// Bridge any release detector, including @absolutejs/beacon's releaseProbe:
const onStale = (release: { currentRelease: string; newestRelease: string }) =>
  announceUpdateAvailable({ ...release, source: "release-probe" });

// Safe to call on focus, visibility change, or an interval.
await checkForUpdate();

// Call only from the prompt's button. This activates a waiting worker when one
// exists, then performs exactly one bounded reload.
await applyUpdate();
```

The service worker must be built without `skipWaiting` (the default) so it waits
for explicit user consent. Repeated release-probe and service-worker signals
merge into one prompt instead of creating competing reload paths.

Every client function is feature-safe (no-ops when the APIs are missing or during
SSR). `subscribeToPush` throws `Error("notification-permission-denied")` on a hard
permission denial so you can message it.

### Long-lived tab updates

Subscribe with `onUpdateAvailable` before calling `startAppUpdateChecks({
currentRelease, endpoint: "/version" })` from `@absolutejs/pwa/client`. Serve a
non-cached `{ release }` or `{ commit }` response and embed the same release in
each rendered page. The package checks immediately, once a minute while visible,
and on focus, visibility and reconnect. Return the cleanup on unmount. The probe
works even without service workers, ignores offline/malformed responses, and
never reloads automatically. Render your app's persistent Update now button and
call `applyUpdate()` only from that user action. A waiting worker activates first;
otherwise it performs one reload. Failed activation lookups can be retried.

When your `onReleaseCheck` callback handles terminal failures, pass
`isReleaseCheckRequest` from `@absolutejs/pwa/client` to your fetch observer
to identify individual monitored attempts by method, URL and abort signal.
Keep request breadcrumbs and report `exhausted` once. Recovery, page exits
and deferred retries remain available as diagnostics. Other requests to the
same endpoint retain their usual reporting.

### Automatic updates

`startAutoUpdate()` applies a discovered update on its own, at a moment that
cannot lose work: immediately in a hidden tab, or after `idleMs` (default 15s)
without pointer, key, wheel, touch or scroll input in a visible one. It never
reloads while a `dialog[open]`, `[role="dialog"]` or `[aria-modal="true"]`
element is present, while a text field has focus, or while your `isBusy()`
returns true (a throwing check counts as busy); it re-checks every `retryMs`.

```ts
import {
  onUpdateAvailable,
  startAppUpdateChecks,
  startAutoUpdate,
} from "@absolutejs/pwa/client";

const offPrompt = onUpdateAvailable(() => showUpdateBanner()); // fallback while busy
const stopChecks = startAppUpdateChecks({
  currentRelease,
  endpoint: "/version",
});
const stopAuto = startAutoUpdate({ isBusy: () => hasUnsavedDrafts() });
```

The page reloads at its current URL. Keep an Update now banner for the busy case.

### Recovering asset loads without losing the current page

`startAppUpdateChecks()` also monitors same-origin script, stylesheet, and module-preload failures. It never reloads automatically. Subscribe to `onAssetLoadFailure` alongside `onUpdateAvailable` to show one retry/update action. A failure captured before the UI subscribes is replayed to that subscriber. The original error remains available to error tracking.

Feed handled router errors into `reportAssetLoadFailure(error, destination)`. It returns `false` for unrelated errors or external destinations. After a successful navigation, call `clearAssetLoadFailure()`. On the user's explicit retry, call `applyUpdate({ targetUrl: failure?.targetUrl })`: this activates a waiting worker if necessary and replaces the failed destination once. Offline or failed activation attempts remain retryable; no timer reloads the page without that explicit action.

Release-check diagnostics distinguish `failed` attempts from final `exhausted`,
`recovered`, `cancelled`, `superseded`, and `deferred` outcomes. Each diagnostic
includes a check ID, event time, phase, and bounded attempt details; subsequent
checks link through `previousFailedCheckId`. A cancelled attempt is intentional
lifecycle interruption, not proof of a network outage or successful recovery.
`reason` identifies cleanup, pagehide, hidden/offline retry deferral, or replacement
by a new check. Pagehide reports synchronously and pauses polling; pageshow resumes
it, including restored back/forward-cache pages. Stopping removes all listeners.

Consumers upgrading to 0.18 should accept these additional outcomes and the
`pageshow` trigger. Flush lifecycle diagnostics with an unload-safe transport;
delivery when the browser process is killed remains best-effort. No diagnostics
are persisted by this package, and ordinary successful polls stay quiet.

## License

Business Source License 1.1. Production use is free except offering it as a competing hosted web push notification or progressive web app delivery service (such as OneSignal, Pusher Beams, or Braze); see the Additional Use Grant in [LICENSE](./LICENSE). Converts to Apache 2.0 on December 9, 2030.
