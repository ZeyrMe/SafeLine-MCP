import http from "node:http";
import https from "node:https";
import { describe, expect, it } from "vitest";
import { createSafeLineClient, SafeLineHttpError } from "../../src/transport/http-client.js";
import { SshTunnelManager } from "../../src/transport/ssh-tunnel.js";
import type { InstanceConfig } from "../../src/types/contracts.js";
import { createEphemeralSelfSignedCert, startMockSshBastion } from "./helpers.js";

function startHttpServer(
  handler: http.RequestListener,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr !== "object" || addr === null) {
        reject(new Error("Missing port"));
        return;
      }
      resolve({
        port: addr.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function startHttpsServer(
  certPair: { readonly cert: string; readonly key: string },
  handler: http.RequestListener,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const server = https.createServer(certPair, handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr !== "object" || addr === null) {
        reject(new Error("Missing port"));
        return;
      }
      resolve({
        port: addr.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function makeConfig(overrides: Partial<InstanceConfig>): InstanceConfig {
  return {
    name: "test",
    url: "http://127.0.0.1:80/",
    origin: "http://127.0.0.1:80",
    tokenEnv: "SAFELINE_TOKEN",
    token: "secret-api-token-999",
    permission: "full",
    insecure: false,
    ...overrides,
  };
}

describe("transport HTTP/HTTPS/SSH integration", () => {
  it("injects X-SLCE-API-TOKEN in host, strips controlled headers, and rejects redirects", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    let seenBody = "";
    const srv = await startHttpServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "https://evil.example.com" });
        res.end();
        return;
      }
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ msg: "ok", data: { id: 1 } }));
      });
    });

    const client = createSafeLineClient(
      makeConfig({
        url: `http://127.0.0.1:${srv.port}/`,
        origin: `http://127.0.0.1:${srv.port}`,
      }),
    );

    try {
      const res = await client.request({
        method: "POST",
        path: "/api/open/site",
        body: { name: "demo" },
        headers: {
          "X-SLCE-API-TOKEN": "spoofed",
          Authorization: "Bearer evil",
          Cookie: "a=b",
          Host: "evil.com",
          "X-Custom": "allowed",
        },
      });
      expect(res.status).toBe(200);
      expect(res.data).toEqual({ msg: "ok", data: { id: 1 } });
      expect(seenHeaders["x-slce-api-token"]).toBe("secret-api-token-999");
      expect(seenHeaders["authorization"]).toBeUndefined();
      expect(seenHeaders["cookie"]).toBeUndefined();
      expect(seenHeaders["x-custom"]).toBe("allowed");
      expect(JSON.parse(seenBody)).toEqual({ name: "demo" });

      await expect(client.request({ method: "GET", path: "/redirect" })).rejects.toMatchObject({
        code: "REDIRECT",
        status: 302,
      });
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("rejects self-signed HTTPS by default and allows it only when insecure is true", async () => {
    const certPair = createEphemeralSelfSignedCert("127.0.0.1");
    const srv = await startHttpsServer(certPair, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: "secure-ok" }));
    });

    const strictClient = createSafeLineClient(
      makeConfig({
        url: `https://127.0.0.1:${srv.port}/`,
        origin: `https://127.0.0.1:${srv.port}`,
        insecure: false,
      }),
    );
    const insecureClient = createSafeLineClient(
      makeConfig({
        url: `https://127.0.0.1:${srv.port}/`,
        origin: `https://127.0.0.1:${srv.port}`,
        insecure: true,
      }),
    );

    try {
      await expect(
        strictClient.request({ method: "GET", path: "/api/open/events" }),
      ).rejects.toThrow(SafeLineHttpError);
      const ok = await insecureClient.request({ method: "GET", path: "/api/open/events" });
      expect(ok.data).toEqual({ data: "secure-ok" });
    } finally {
      await strictClient.close();
      await insecureClient.close();
      await srv.close();
    }
  });

  it("enforces streaming byte cap, business err vs msg, 401/403/204, timeout, abort, and GET-only retry", async () => {
    let getCount = 0;
    let postCount = 0;

    const srv = await startHttpServer((req, res) => {
      if (req.url === "/huge") {
        res.writeHead(200, { "content-type": "text/plain" });
        const chunk = Buffer.alloc(1024, 0x41);
        for (let i = 0; i < 20; i += 1) {
          res.write(chunk);
        }
        res.end();
        return;
      }
      if (req.url === "/biz-err") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ err: "invalid_rule", msg: "bad regex secret-api-token-999" }));
        return;
      }
      if (req.url === "/unauth") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ err: "unauthorized" }));
        return;
      }
      if (req.url === "/empty") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === "/slow") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end("late");
          }
        }, 500).unref();
        return;
      }
      if (req.url === "/flaky-get") {
        getCount += 1;
        if (getCount === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/flaky-post") {
        postCount += 1;
        req.socket.destroy();
      }
    });

    const client = createSafeLineClient(
      makeConfig({
        url: `http://127.0.0.1:${srv.port}/`,
        origin: `http://127.0.0.1:${srv.port}`,
      }),
      { timeoutMs: 120, maxResponseBytes: 4096 },
    );

    try {
      await expect(client.request({ method: "GET", path: "/huge" })).rejects.toMatchObject({
        code: "RESPONSE_TOO_LARGE",
        retryable: false,
      });

      const bizErr = await client
        .request({ method: "GET", path: "/biz-err" })
        .catch((e: unknown) => e);
      expect(bizErr).toBeInstanceOf(SafeLineHttpError);
      expect((bizErr as SafeLineHttpError).code).toBe("BUSINESS");
      expect((bizErr as SafeLineHttpError).safeMessage).not.toContain("secret-api-token-999");

      await expect(client.request({ method: "GET", path: "/unauth" })).rejects.toMatchObject({
        code: "AUTHORIZATION",
        status: 401,
      });

      const empty = await client.request({ method: "GET", path: "/empty" });
      expect(empty.data).toBeNull();

      await expect(client.request({ method: "GET", path: "/slow" })).rejects.toMatchObject({
        code: "TIMEOUT",
        retryable: false,
      });

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 20);
      await expect(
        client.request({ method: "GET", path: "/slow", signal: ac.signal }),
      ).rejects.toMatchObject({
        code: "ABORTED",
        retryable: false,
      });

      const retried = await client.request({
        method: "GET",
        path: "/flaky-get",
        allowRetry: true,
      });
      expect(retried.data).toEqual({ ok: true });
      expect(getCount).toBe(2);

      await expect(
        client.request({ method: "POST", path: "/flaky-post", body: { x: 1 }, allowRetry: true }),
      ).rejects.toMatchObject({ code: "CONNECTION" });
      expect(postCount).toBe(1);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("tunnels HTTP and HTTPS over SSH2 forwardOut, coalesces connects, verifies host keys, and reconnects", async () => {
    const certPair = createEphemeralSelfSignedCert("127.0.0.1");
    const httpSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ via: "ssh-http" }));
    });
    const httpsSrv = await startHttpsServer(certPair, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ via: "ssh-https" }));
    });
    const bastion = await startMockSshBastion("admin");

    try {
      // 1. Fingerprint match + HTTP over SSH + concurrent coalescing + reconnect on drop
      const tunnel = new SshTunnelManager({
        ssh: {
          username: "admin",
          host: "127.0.0.1",
          port: bastion.port,
          keyPath: bastion.clientPrivateKeyPath,
          fingerprint: bastion.hostFingerprint,
        },
      });
      const [c1, c2] = await Promise.all([
        tunnel.openChannel("127.0.0.1", httpSrv.port),
        tunnel.openChannel("127.0.0.1", httpSrv.port),
      ]);
      c1.destroy();
      c2.destroy();
      expect(bastion.connectionCount()).toBe(1);

      bastion.dropAllConnections();
      await new Promise((r) => setTimeout(r, 30));
      const c3 = await tunnel.openChannel("127.0.0.1", httpSrv.port);
      c3.destroy();
      expect(bastion.connectionCount()).toBe(2);
      await tunnel.close();

      // 2. HTTP client via SSH (known_hosts)
      const sshHttpClient = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${httpSrv.port}/`,
          origin: `http://127.0.0.1:${httpSrv.port}`,
          ssh: {
            username: "admin",
            host: "127.0.0.1",
            port: bastion.port,
            keyPath: bastion.clientPrivateKeyPath,
          },
        }),
        { knownHostsPaths: [bastion.knownHostsPath] },
      );
      const httpRes = await sshHttpClient.request({ method: "GET", path: "/api/open/events" });
      expect(httpRes.data).toEqual({ via: "ssh-http" });
      await sshHttpClient.close();

      // 3. HTTPS client via SSH: strict rejects self-signed, insecure accepts
      const sshHttpsStrict = createSafeLineClient(
        makeConfig({
          url: `https://127.0.0.1:${httpsSrv.port}/`,
          origin: `https://127.0.0.1:${httpsSrv.port}`,
          insecure: false,
          ssh: {
            username: "admin",
            host: "127.0.0.1",
            port: bastion.port,
            keyPath: bastion.clientPrivateKeyPath,
            fingerprint: bastion.hostFingerprint,
          },
        }),
      );
      await expect(
        sshHttpsStrict.request({ method: "GET", path: "/api/open/events" }),
      ).rejects.toThrow(SafeLineHttpError);
      await sshHttpsStrict.close();

      const sshHttpsInsecure = createSafeLineClient(
        makeConfig({
          url: `https://127.0.0.1:${httpsSrv.port}/`,
          origin: `https://127.0.0.1:${httpsSrv.port}`,
          insecure: true,
          ssh: {
            username: "admin",
            host: "127.0.0.1",
            port: bastion.port,
            keyPath: bastion.clientPrivateKeyPath,
            fingerprint: bastion.hostFingerprint,
          },
        }),
      );
      const httpsRes = await sshHttpsInsecure.request({ method: "GET", path: "/api/open/events" });
      expect(httpsRes.data).toEqual({ via: "ssh-https" });
      await sshHttpsInsecure.close();

      // 4. Wrong fingerprint rejected
      const badFpClient = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${httpSrv.port}/`,
          origin: `http://127.0.0.1:${httpSrv.port}`,
          ssh: {
            username: "admin",
            host: "127.0.0.1",
            port: bastion.port,
            keyPath: bastion.clientPrivateKeyPath,
            fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          },
        }),
      );
      await expect(
        badFpClient.request({ method: "GET", path: "/api/open/events" }),
      ).rejects.toThrow(/fingerprint|connection/i);
      await badFpClient.close();
    } finally {
      await bastion.close();
      await httpSrv.close();
      await httpsSrv.close();
    }
  });
});
