import { expect, test } from "bun:test";
import {
  isReleaseCheckRequest,
  startAppUpdateChecks,
  type ReleaseCheckDiagnostic,
} from "./client";

const setup = (
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  callback?: (event: ReleaseCheckDiagnostic) => void,
) => {
  const originals = ["window", "document", "navigator"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  const diagnostics: ReleaseCheckDiagnostic[] = [];
  let interval = () => {};
  const win = Object.assign(new EventTarget(), {
    location: { href: "https://example.com/", origin: "https://example.com" },
    fetch: fetcher,
    setTimeout,
    clearTimeout,
    setInterval: (fn: () => void) => {
      interval = fn;
      return 1;
    },
    clearInterval: () => {},
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const nav = { onLine: true };
  for (const [key, value] of [
    ["window", win],
    ["document", doc],
    ["navigator", nav],
  ] as const)
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const stop = startAppUpdateChecks({
    currentRelease: "a",
    retryDelayMs: 250,
    timeoutMs: 250,
    onReleaseCheck: (event) => {
      diagnostics.push(event);
      callback?.(event);
    },
  });
  return {
    diagnostics,
    win,
    doc,
    nav,
    interval: () => interval(),
    stop,
    cleanup: () => {
      stop();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
};

test("transient failure retries once and records recovery with both attempts and response trace", async () => {
  let calls = 0;
  const fixture = setup(async () => {
    if (++calls === 1) throw new TypeError("Load failed");
    return Response.json(
      { commit: "a" },
      { headers: { "x-absolute-trace-id": "1".repeat(32) } },
    );
  });
  try {
    await Bun.sleep(300);
    expect(calls).toBe(2);
    expect(fixture.diagnostics.map((event) => event.outcome)).toEqual([
      "failed",
      "recovered",
    ]);
    expect(fixture.diagnostics[1]?.attempts).toMatchObject([
      { outcome: "transport", errorName: "TypeError" },
      { outcome: "success", status: 200, traceId: "1".repeat(32) },
    ]);
    fixture.interval();
    await Bun.sleep(10);
    expect(fixture.diagnostics).toHaveLength(2);
  } finally {
    fixture.cleanup();
  }
});

test("repeated failures are bounded and a later periodic success links to the failed check", async () => {
  let calls = 0,
    failing = true;
  const fixture = setup(async () => {
    calls++;
    if (failing) throw new TypeError("Load failed");
    return Response.json({ release: "a" });
  });
  try {
    await Bun.sleep(300);
    expect(calls).toBe(2);
    const exhausted = fixture.diagnostics.at(-1);
    expect(exhausted?.outcome).toBe("exhausted");
    failing = false;
    fixture.interval();
    await Bun.sleep(10);
    expect(fixture.diagnostics.at(-1)).toMatchObject({
      outcome: "recovered",
      previousFailedCheckId: exhausted?.checkId,
    });
  } finally {
    fixture.cleanup();
  }
});

test("foreground checks can supersede a queued retry without creating a second delayed request", async () => {
  let calls = 0;
  const fixture = setup(async () => {
    if (++calls === 1) throw Error("offline");
    return Response.json({ release: "a" });
  });
  try {
    await Bun.sleep(10);
    fixture.win.dispatchEvent(new Event("online"));
    await Bun.sleep(300);
    expect(calls).toBe(2);
    expect(fixture.diagnostics.map((event) => event.outcome)).toEqual([
      "failed",
      "superseded",
      "recovered",
    ]);
    expect(fixture.diagnostics[1]).toMatchObject({
      reason: "new-check",
      phase: "awaiting-retry",
      checkId: fixture.diagnostics[0]?.checkId,
    });
    expect(fixture.diagnostics.at(-1)).toMatchObject({
      outcome: "recovered",
      previousFailedCheckId: fixture.diagnostics[0]?.checkId,
    });
  } finally {
    fixture.cleanup();
  }
});

test("hidden and offline states defer retry until a later visible reconnect", async () => {
  let calls = 0;
  const fixture = setup(async () => {
    calls++;
    throw Error("offline");
  });
  try {
    await Bun.sleep(10);
    fixture.doc.visibilityState = "hidden";
    fixture.nav.onLine = false;
    await Bun.sleep(300);
    expect(calls).toBe(1);
    expect(fixture.diagnostics.at(-1)).toMatchObject({
      outcome: "deferred",
      reason: "offline",
      phase: "awaiting-retry",
    });
  } finally {
    fixture.cleanup();
  }
});

test("a fetch that ignores abort still hits its deadline and exhausts after two attempts", async () => {
  let calls = 0;
  const fixture = setup(() => {
    calls++;
    return new Promise<Response>(() => {});
  });
  try {
    await Bun.sleep(800);
    expect(calls).toBe(2);
    expect(fixture.diagnostics.at(-1)).toMatchObject({
      outcome: "exhausted",
      attempts: [{ outcome: "timeout" }, { outcome: "timeout" }],
    });
  } finally {
    fixture.cleanup();
  }
});

test("cleanup cancels queued retries and never reports a late failure", async () => {
  let calls = 0;
  const fixture = setup(async () => {
    calls++;
    throw Error("offline");
  });
  try {
    await Bun.sleep(10);
    fixture.stop();
    expect(fixture.diagnostics.at(-1)).toMatchObject({
      outcome: "cancelled",
      reason: "cleanup",
      phase: "awaiting-retry",
    });
    const count = fixture.diagnostics.length;
    await Bun.sleep(300);
    expect(calls).toBe(1);
    expect(fixture.diagnostics).toHaveLength(count);
  } finally {
    fixture.cleanup();
  }
});

test("malformed 200 and permanent HTTP failures remain observable without immediate retry", async () => {
  for (const response of [
    Response.json({ commit: null }),
    new Response("denied", { status: 403 }),
  ]) {
    let calls = 0;
    const fixture = setup(
      async () => {
        calls++;
        return response;
      },
      () => {
        throw Error("diagnostic consumer failed");
      },
    );
    try {
      await Bun.sleep(300);
      expect(calls).toBe(1);
      expect(fixture.diagnostics.at(-1)?.outcome).toBe("exhausted");
    } finally {
      fixture.cleanup();
    }
  }
});

test("pagehide synchronously settles a queued retry and pageshow resumes with correlation", async () => {
  let calls = 0;
  const fixture = setup(async () => {
    if (++calls === 1) throw new TypeError("Load failed");
    return Response.json({ commit: "a" });
  });
  try {
    await Bun.sleep(10);
    fixture.win.dispatchEvent(
      Object.assign(new Event("pagehide"), { persisted: true }),
    );
    const cancelled = fixture.diagnostics.at(-1);
    expect(cancelled).toMatchObject({
      outcome: "cancelled",
      reason: "pagehide",
      phase: "awaiting-retry",
      persisted: true,
    });
    fixture.win.dispatchEvent(new Event("focus"));
    fixture.interval();
    await Bun.sleep(300);
    expect(calls).toBe(1);
    fixture.win.dispatchEvent(new Event("pageshow"));
    await Bun.sleep(10);
    expect(calls).toBe(2);
    expect(fixture.diagnostics.at(-1)).toMatchObject({
      outcome: "recovered",
      trigger: "pageshow",
      previousFailedCheckId: cancelled?.checkId,
    });
  } finally {
    fixture.cleanup();
  }
});

test("pagehide settles an in-flight ignored-abort request once and ignores its late result", async () => {
  let resolveOld: ((response: Response) => void) | undefined;
  let calls = 0;
  const fixture = setup(() => {
    if (++calls === 1)
      return new Promise<Response>((resolve) => {
        resolveOld = resolve;
      });
    return Promise.resolve(Response.json({ commit: "a" }));
  });
  try {
    fixture.win.dispatchEvent(
      Object.assign(new Event("pagehide"), { persisted: false }),
    );
    expect(fixture.diagnostics).toHaveLength(1);
    expect(fixture.diagnostics[0]).toMatchObject({
      outcome: "cancelled",
      reason: "pagehide",
      phase: "in-flight",
      persisted: false,
      attempts: [{ outcome: "cancelled" }],
    });
    fixture.win.dispatchEvent(new Event("pageshow"));
    await Bun.sleep(10);
    resolveOld?.(Response.json({ commit: "obsolete-late-value" }));
    await Bun.sleep(300);
    expect(calls).toBe(2);
    expect(fixture.diagnostics.map((event) => event.outcome)).toEqual([
      "cancelled",
      "recovered",
    ]);
    fixture.interval();
    await Bun.sleep(10);
    expect(calls).toBe(3);
  } finally {
    fixture.cleanup();
  }
});

test("hidden retry is explicitly deferred and resumes on visibility without a duplicate timer", async () => {
  let calls = 0;
  const fixture = setup(async () => {
    if (++calls === 1) throw Error("network");
    return Response.json({ commit: "a" });
  });
  try {
    await Bun.sleep(10);
    fixture.doc.visibilityState = "hidden";
    fixture.doc.dispatchEvent(new Event("visibilitychange"));
    expect(fixture.diagnostics.at(-1)).toMatchObject({
      outcome: "deferred",
      reason: "hidden",
    });
    fixture.doc.visibilityState = "visible";
    fixture.doc.dispatchEvent(new Event("visibilitychange"));
    await Bun.sleep(300);
    expect(calls).toBe(2);
    expect(fixture.diagnostics.at(-1)?.outcome).toBe("recovered");
  } finally {
    fixture.cleanup();
  }
});

test("cleanup of active work is synchronous, idempotent, removes listeners and survives a throwing observer", async () => {
  let calls = 0;
  const fixture = setup(
    () => {
      calls++;
      return new Promise<Response>(() => {});
    },
    () => {
      throw Error("observer");
    },
  );
  try {
    fixture.stop();
    fixture.stop();
    expect(fixture.diagnostics).toHaveLength(1);
    expect(fixture.diagnostics[0]).toMatchObject({
      outcome: "cancelled",
      reason: "cleanup",
      attempts: [{ outcome: "cancelled" }],
    });
    for (const type of ["focus", "online", "pageshow", "pagehide"])
      fixture.win.dispatchEvent(new Event(type));
    fixture.interval();
    await Bun.sleep(300);
    expect(calls).toBe(1);
    expect(fixture.diagnostics).toHaveLength(1);
  } finally {
    fixture.cleanup();
  }
});

test("only the active version check and its retry own request diagnostics", async () => {
  const signals: AbortSignal[] = [];
  const matches: boolean[][] = [];
  const fixture = setup(async (url, init) => {
    const signal = init.signal!;
    signals.push(signal);
    const request = { signal, method: "GET", url };
    matches.push([
      isReleaseCheckRequest(request),
      isReleaseCheckRequest({ ...request, method: "POST" }),
      isReleaseCheckRequest({ ...request, url: url + "/other" }),
      isReleaseCheckRequest({
        ...request,
        signal: new AbortController().signal,
      }),
      isReleaseCheckRequest({ ...request, signal: undefined }),
    ]);
    if (signals.length === 1) throw new TypeError("network");
    return Response.json({ commit: "a" });
  });
  try {
    await Bun.sleep(320);
    expect(matches).toEqual(Array(2).fill([true, false, false, false, false]));
    expect(signals[1]).not.toBe(signals[0]);
    for (const signal of signals)
      expect(
        isReleaseCheckRequest({
          signal,
          method: "GET",
          url: "https://example.com/version",
        }),
      ).toBe(false);
    expect(fixture.diagnostics.at(-1)?.outcome).toBe("recovered");
  } finally {
    fixture.cleanup();
  }
});
