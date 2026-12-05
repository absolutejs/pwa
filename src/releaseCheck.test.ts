import { expect, test } from "bun:test";
import { startAppUpdateChecks, type ReleaseCheckDiagnostic } from "./client";

const setup = (
  fetcher: () => Promise<Response>,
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
    expect(fixture.diagnostics.at(-1)?.outcome).toBe("recovered");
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
    expect(fixture.diagnostics.at(-1)?.outcome).toBe("exhausted");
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
