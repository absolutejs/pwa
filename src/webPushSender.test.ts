import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import webpush from "web-push";
import { createWebPush } from "./index";

const keys = webpush.generateVAPIDKeys();
const configured = (timeoutMs?: number) =>
  createWebPush({
    privateKey: keys.privateKey,
    publicKey: keys.publicKey,
    subject: "mailto:ops@example.test",
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
const device = (endpoint: string) => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint,
    keys: {
      auth: randomBytes(16).toString("base64url"),
      p256dh: ecdh.getPublicKey().toString("base64url"),
    },
  };
};
const payload = { body: "b", id: "1", title: "t" };

/* A push service that answers whatever status is asked of it, over TLS with a
 * throwaway certificate. */
let certs: string;
let server: ReturnType<typeof Bun.serve>;
let silent: Bun.TCPSocketListener<undefined>;
const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
beforeAll(() => {
  certs = mkdtempSync(join(tmpdir(), "pwa-push-"));
  Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
    "-days",
    "1",
    "-keyout",
    join(certs, "key.pem"),
    "-out",
    join(certs, "cert.pem"),
  ]);
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  server = Bun.serve({
    fetch: (request) =>
      new Response(null, {
        status: Number(new URL(request.url).pathname.slice(1)) || 201,
      }),
    port: 0,
    tls: {
      cert: readFileSync(join(certs, "cert.pem"), "utf8"),
      key: readFileSync(join(certs, "key.pem"), "utf8"),
    },
  });
  // Takes the connection and never says anything.
  silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: () => undefined },
  });
});
afterAll(() => {
  server.stop(true);
  silent.stop(true);
  rmSync(certs, { force: true, recursive: true });
  if (previousTls === undefined)
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls;
});
const at = (status: number) => `https://127.0.0.1:${server.port}/${status}`;

describe("createWebPush says why a send failed", () => {
  test("delivered", async () => {
    expect(await configured().send(device(at(201)), payload)).toEqual({
      gone: false,
      ok: true,
    });
  });

  test("the push service's own status: a wrong key, a big payload, gone", async () => {
    const sender = configured();
    expect(await sender.send(device(at(403)), payload)).toEqual({
      gone: false,
      ok: false,
      status: 403,
    });
    expect(await sender.send(device(at(413)), payload)).toMatchObject({
      status: 413,
    });
    expect(await sender.send(device(at(410)), payload)).toEqual({
      gone: true,
      ok: false,
      status: 410,
    });
  });

  test("no keys, no answer, no service, a malformed device", async () => {
    expect(await createWebPush().send(device(at(201)), payload)).toEqual({
      failure: "not-configured",
      gone: false,
      ok: false,
    });
    expect(
      await configured(200).send(
        device(`https://127.0.0.1:${silent.port}/`),
        payload,
      ),
    ).toMatchObject({ failure: "timeout" });
    const closed = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: () => undefined },
    });
    const port = closed.port;
    closed.stop(true);
    expect(
      await configured().send(device(`https://127.0.0.1:${port}/`), payload),
    ).toMatchObject({ failure: "unreachable" });
    expect(
      await configured().send(
        { endpoint: at(201), keys: { auth: "x", p256dh: "short" } },
        payload,
      ),
    ).toMatchObject({ failure: "invalid-subscription" });
  });

  test("sendMany names every failure, not only the gone ones", async () => {
    const result = await configured().sendMany(
      [device(at(201)), device(at(410)), device(at(401))],
      payload,
    );
    expect(result.gone).toEqual([at(410)]);
    expect(result.failed).toEqual([
      { endpoint: at(401), gone: false, ok: false, status: 401 },
    ]);
  });
});
