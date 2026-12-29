// Inspect literals only. Never call browser APIs, request permission or report option values.
const from = "@absolutejs/pwa";
const targets = [
  { from, name: "createWebAppManifest" },
  { from, name: "pushServiceWorker" },
  {
    from,
    name: "createWebPush",
    methods: ["adapterFor", "managed", "send", "isConfigured"],
  },
  { from: from + "/dispatch", name: "createWebPushDispatchAdapter" },
  ...[
    "configurePwaPush",
    "configurePwaSync",
    "registerServiceWorker",
    "initInstallPrompt",
    "onInstallable",
    "onUpdateAvailable",
    "onPwaSyncResult",
    "setAppBadge",
    "applyUpdate",
    "startAutoUpdate",
    "startAppUpdateChecks",
  ].map((name) => ({ from: from + "/client", name })),
];
function inspectPwa(r, { absent, unknown }) {
  const { call: c, get, errors, pending, warnings } = r;
  const text = (v) => typeof v === "string" && v.trim().length > 0;
  const bool = (v) => typeof v === "boolean";
  const int =
    (min = 1, max = 2147483647) =>
    (v) =>
      Number.isSafeInteger(v) && v >= min && v <= max;
  function check(v, key, test = text, optional = false) {
    if (optional && v === absent) return;
    if (v === unknown) pending.add(key);
    else if (!test(v)) errors.add("Check " + key);
  }
  function opt(key, test) {
    check(get(key), key, test, true);
  }
  function local(v, key, root = false) {
    if (v === absent && !root) return;
    if (v === unknown) {
      pending.add(key);
      return;
    }
    try {
      if (
        !text(v) ||
        v.includes("\\") ||
        v.startsWith("//") ||
        (root && !v.startsWith("/"))
      )
        throw Error();
      const url = new URL(v, "https://app.invalid");
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      )
        throw Error();
      if (/^[a-z][a-z0-9+.-]*:/i.test(v.trim()))
        pending.add(key + " same origin");
    } catch {
      errors.add(
        "Supply a " +
          (root ? "root-relative" : "same-origin") +
          " path for " +
          key,
      );
    }
  }
  function list(key, mode = "list") {
    const items = c.members(key, mode);
    if (!items) {
      if (get(key) === unknown && !r.structured(key)) pending.add(key);
      else errors.add("Check " + key + " collection");
    }
    return items ?? [];
  }
  function push(i, prefix) {
    check(
      c.argumentLiteral(i, prefix + "applicationServerKey"),
      "applicationServerKey",
    );
    local(c.argumentLiteral(i, prefix + "endpoint"), "endpoint");
  }
  function sync(i, prefix) {
    const read = (k) => c.argumentLiteral(i, prefix + k);
    for (const key of ["endpoint", "principalEndpoint"]) local(read(key), key);
    for (const key of ["databaseName", "backgroundTag"])
      check(read(key), key, text, true);
    for (const key of ["maxAttempts", "maxMutations", "maxPulls"])
      check(read(key), key, int(), true);
  }
  function registration(i) {
    const read = (k) => c.argumentLiteral(i, k);
    check(read("platform"), "webpush platform", (v) => v === "webpush");
    check(read("enabled"), "enabled registration", (v) => v === true);
    check(read("revision"), "registration revision");
    check(
      read("route"),
      "Web Push route",
      (v) => text(v) && v.startsWith("webpush:") && v.length > 8,
    );
    check(read("subscription.endpoint"), "subscription endpoint", (value) => {
      if (!text(value)) return false;
      try {
        const url = new URL(value);
        return url.protocol === "https:" && !url.username && !url.password;
      } catch {
        return false;
      }
    });
    for (const key of ["auth", "p256dh"])
      check(read("subscription.keys." + key), "subscription " + key);
  }
  if (c.method) {
    if (c.method === "adapterFor") registration(0);
    if (c.method === "send" || c.method === "managed") {
      r.methods("store", "list", "disable", "remove", "upsert");
      if (r.object("protection")) {
        for (const key of ["tenant", "account", "cutover"])
          r.text("protection." + key);
        for (const key of [
          "approve",
          "authorize",
          "retriesDisabled",
          "verifyAcceptance",
        ])
          r.callback("protection." + key);
        r.methods("protection.ledger", "execute");
        r.methods("protection.preferences", "verify");
      }
      if (c.method === "send") {
        check(c.argumentLiteral(1, "tenant"), "tenant");
        const ids = c.argumentLiteral(1, "subscriptionIds");
        const selectors = ["userId", "topic", "deviceId"].filter(
          (key) => c.argumentLiteral(1, key) !== absent,
        );
        if (!selectors.length && ids === absent)
          errors.add("Specify a push target");
        for (const key of selectors) check(c.argumentLiteral(1, key), key);
        if (ids !== absent) {
          const values = c.argumentMembers(1, "subscriptionIds", "list");
          if (!values && ids === unknown) pending.add("subscriptionIds");
          else if (!values?.length) errors.add("Provide subscription IDs");
          else
            for (const item of values)
              check(item.literal("$self"), "subscription ID");
        }
        check(c.argumentLiteral(2, "body"), "message body");
      }
    }
    return;
  }
  switch (c.name) {
    case "createWebAppManifest":
      r.text("name");
      r.text("shortName");
      opt("display", (v) =>
        ["standalone", "fullscreen", "minimal-ui", "browser"].includes(v),
      );
      for (const key of ["startUrl", "scope"]) local(get(key), key);
      for (const icon of list("icons"))
        for (const k of ["src", "type", "sizes"])
          check(icon.literal(k), "icon " + k);
      if (get("shortcuts") !== absent)
        for (const item of list("shortcuts")) {
          check(item.literal("name"), "shortcut name");
          check(item.literal("url"), "shortcut URL");
          local(item.literal("url"), "shortcut URL");
        }
      if (get("shareTarget") !== absent && r.object("shareTarget")) {
        r.text("shareTarget.action");
        local(get("shareTarget.action"), "shareTarget.action");
        r.object("shareTarget.params");
        opt("shareTarget.method", (v) => ["GET", "POST"].includes(v));
      }
      break;
    case "pushServiceWorker":
      opt("sync", bool);
      opt("skipWaiting", bool);
      if (get("offline") !== absent && r.object("offline")) {
        r.text("offline.fallback");
        local(get("offline.fallback"), "offline.fallback");
        local(get("offline.assetPrefix"), "offline.assetPrefix");
        r.optionalText("offline.cacheName");
        if (get("offline.precache") !== absent)
          for (const item of list("offline.precache"))
            local(item.literal("$self"), "precache");
        if (r.prod && get("offline.assetPrefix") === "/")
          warnings.add("Limit caching to public assets");
      }
      if (get("actionRoutes") !== absent)
        for (const item of list("actionRoutes", "registry")) {
          check(item.name, "action name");
          local(item.literal("$self"), "action route", true);
        }
      break;
    case "createWebPush": {
      opt("timeoutMs", int(1, 60000));
      for (const key of ["publicKey", "privateKey", "subject"])
        r.optionalText(key);
      if (r.prod && text(get("privateKey")))
        warnings.add("Load privateKey outside source");
      if (get("origins") !== absent) {
        for (const item of list("origins")) {
          const v = item.literal("$self");
          if (v === unknown) {
            pending.add("origins");
            continue;
          }
          try {
            const wildcard = v.startsWith("https://*.");
            const plain = wildcard ? "https://" + v.slice(10) : v;
            const url = new URL(plain);
            if (
              url.protocol !== "https:" ||
              url.origin !== plain ||
              plain.includes("*") ||
              (wildcard &&
                (url.port ||
                  !/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(url.hostname) ||
                  /^[\d.]+$/.test(url.hostname)))
            )
              throw Error();
          } catch {
            errors.add(
              "Use exact HTTPS push origins or a supported wildcard subdomain",
            );
          }
        }
      }
      if (
        r.prod &&
        (["origins", "publicKey", "privateKey", "subject"].some(
          (k) => get(k) === absent,
        ) ||
          c.members("origins", "list")?.length === 0)
      )
        warnings.add("Complete the Web Push sender before delivery");
      break;
    }
    case "createWebPushDispatchAdapter": {
      const f = c.argumentAdapters(0, false)?.[0];
      if (f?.name !== "createWebPush" || f.from !== from)
        r.callback("adapterFor");
      registration(1);
      break;
    }
    case "configurePwaPush":
      push(0, "");
      break;
    case "configurePwaSync":
      sync(0, "");
      break;
    case "registerServiceWorker":
      local(c.argumentLiteral(0), "worker path");
      check(
        c.argumentLiteral(1, "deferUntilLoad"),
        "deferUntilLoad",
        bool,
        true,
      );
      for (const key of ["maxAttempts", "retryDelayMs"])
        check(
          c.argumentLiteral(1, key),
          key,
          int(key === "maxAttempts" ? 1 : 0),
          true,
        );
      for (const key of ["push", "sync"]) {
        const v = c.argumentLiteral(1, key);
        if (v === false || v === absent) continue;
        if (v !== unknown)
          errors.add("Configure " + key + " with options or false");
        else if (key === "push") push(1, "push.");
        else sync(1, "sync.");
      }
      break;
    case "initInstallPrompt":
      opt("suppressBrowserPrompt", bool);
      break;
    case "onInstallable":
    case "onUpdateAvailable":
    case "onPwaSyncResult":
      check(c.argumentCallback(0), "listener", (v) => v === true);
      break;
    case "setAppBadge":
      check(
        c.argumentLiteral(0),
        "badge count",
        int(0, Number.MAX_SAFE_INTEGER),
        true,
      );
      break;
    case "startAppUpdateChecks":
      r.optionalText("currentRelease");
      local(get("endpoint"), "endpoint");
      if (get("endpoint") !== absent && get("currentRelease") === absent)
        warnings.add("Set currentRelease to enable release probes");
      opt("intervalMs", int(1000));
      opt("retryDelayMs", int(250, 10000));
      opt("timeoutMs", int(250, 30000));
      r.callback("onReleaseCheck", true);
      break;
    case "startAutoUpdate":
      opt("idleMs", int(0));
      opt("retryMs", int(10));
      r.callback("isBusy", true);
      r.callback("onApply", true);
      if (get("applyOptions") === absent || !r.object("applyOptions")) break;
      opt("applyOptions.activationTimeoutMs", int(0));
      local(get("applyOptions.targetUrl"), "targetUrl");
      break;
    case "applyUpdate":
      opt("activationTimeoutMs", int(0));
      local(get("targetUrl"), "targetUrl");
      break;
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "pwa diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectPwa);
  },
};
