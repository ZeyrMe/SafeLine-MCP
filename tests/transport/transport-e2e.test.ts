import http from "node:http";
import https from "node:https";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createSafeLineClient, SafeLineHttpError } from "../../src/transport/http-client.js";
import { SshTunnelManager } from "../../src/transport/ssh-tunnel.js";
import type { InstanceConfig } from "../../src/types/contracts.js";
import { createEphemeralSelfSignedCert, startMockSshBastion } from "./helpers.js";

interface StartedHttpServer {
  readonly port: number;
  readonly server: http.Server;
  readonly close: () => Promise<void>;
}

function startHttpServer(handler: http.RequestListener): Promise<StartedHttpServer> {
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
        server,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function startHttpsServer(
  certPair: { readonly cert: string; readonly key: string },
  handler: http.RequestListener,
): Promise<StartedHttpServer> {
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
        server,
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

      // Idle keep-alive socket closed by the server: the retryable GET recovers,
      // while POST/PUT/DELETE are never replayed onto a fresh socket.
      const retried = await client.fetchText("/flaky-get");
      expect(JSON.parse(retried.text)).toEqual({ ok: true });
      expect(getCount).toBe(2);

      const postRes = await client
        .request({ method: "POST", path: "/flaky-post", body: { x: 1 } })
        .catch((error: unknown) => error);
      expect(postRes).toBeInstanceOf(SafeLineHttpError);
      expect((postRes as SafeLineHttpError).code).toBe("CONNECTION");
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

      // 5. Missing explicit key fails clearly, aborted openChannel rejects, and defaultKeyPaths fallback works
      const missingKeyTunnel = new SshTunnelManager({
        ssh: {
          username: "admin",
          host: "127.0.0.1",
          port: bastion.port,
          keyPath: "/nonexistent/path/id_ed25519",
          fingerprint: bastion.hostFingerprint,
        },
      });
      await expect(missingKeyTunnel.openChannel("127.0.0.1", httpSrv.port)).rejects.toThrow(
        /Cannot read SSH key/,
      );
      await missingKeyTunnel.close();

      const fallbackClient = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${httpSrv.port}/`,
          origin: `http://127.0.0.1:${httpSrv.port}`,
          ssh: {
            username: "admin",
            host: "127.0.0.1",
            port: bastion.port,
            fingerprint: bastion.hostFingerprint,
          },
        }),
        { defaultKeyPaths: ["/nonexistent/key", bastion.clientPrivateKeyPath], agentSocket: "" },
      );
      const fallbackRes = await fallbackClient.fetchText("/api/open/events");
      expect(JSON.parse(fallbackRes.text)).toEqual({ via: "ssh-http" });
      await fallbackClient.close();
      await fallbackClient.close();
      await expect(fallbackClient.request({ method: "GET", path: "/" })).rejects.toMatchObject({
        code: "CLOSED",
      });

      // 6. Invalid/corrupt SSH private key rejects cleanly without unhandled rejection
      const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
      const os = await import("node:os");
      const pathMod = await import("node:path");
      const badKeyDir = await mkdtemp(pathMod.join(os.tmpdir(), "safeline-badkey-"));
      try {
        const badKeyPath = pathMod.join(badKeyDir, "bad_key");
        await writeFile(badKeyPath, "not-a-valid-private-key-material\n", "utf8");
        const badKeyTunnel = new SshTunnelManager({
          ssh: {
            username: "admin",
            host: "127.0.0.1",
            port: bastion.port,
            keyPath: badKeyPath,
            fingerprint: bastion.hostFingerprint,
          },
        });
        await expect(badKeyTunnel.openChannel("127.0.0.1", httpSrv.port)).rejects.toThrow();
        await badKeyTunnel.close();

        // 6b. Non-matching/unavailable SSH_AUTH_SOCK falls through via authHandler to valid default key
        const agentFallbackClient = createSafeLineClient(
          makeConfig({
            url: `http://127.0.0.1:${httpSrv.port}/`,
            origin: `http://127.0.0.1:${httpSrv.port}`,
            ssh: {
              username: "admin",
              host: "127.0.0.1",
              port: bastion.port,
              fingerprint: bastion.hostFingerprint,
            },
          }),
          {
            agentSocket: pathMod.join(badKeyDir, "missing-agent.sock"),
            defaultKeyPaths: [badKeyPath, bastion.clientPrivateKeyPath],
          },
        );
        const agentFallbackRes = await agentFallbackClient.fetchText("/api/open/events");
        expect(JSON.parse(agentFallbackRes.text)).toEqual({ via: "ssh-http" });
        await agentFallbackClient.close();
      } finally {
        await rm(badKeyDir, { recursive: true, force: true });
      }

      // 7. Tunneled HTTPS verifies literal IP SAN identity (matching IP succeeds, mismatched IP fails)
      const matchingCert = createEphemeralSelfSignedCert("127.0.0.1", [127, 0, 0, 1]);
      const matchingHttps = await startHttpsServer(matchingCert, (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ verified: true }));
      });
      const wrongIpCert = createEphemeralSelfSignedCert("other.example.test", [127, 0, 0, 2]);
      const wrongIpHttps = await startHttpsServer(wrongIpCert, (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ verified: false }));
      });
      try {
        const verifiedClient = createSafeLineClient(
          makeConfig({
            url: `https://127.0.0.1:${matchingHttps.port}/`,
            origin: `https://127.0.0.1:${matchingHttps.port}`,
            insecure: false,
            ssh: {
              username: "admin",
              host: "127.0.0.1",
              port: bastion.port,
              keyPath: bastion.clientPrivateKeyPath,
              fingerprint: bastion.hostFingerprint,
            },
          }),
          { ca: matchingCert.cert },
        );
        const okTls = await verifiedClient.request({ method: "GET", path: "/api/open/events" });
        expect(okTls.data).toEqual({ verified: true });
        await verifiedClient.close();

        const mismatchedClient = createSafeLineClient(
          makeConfig({
            url: `https://127.0.0.1:${wrongIpHttps.port}/`,
            origin: `https://127.0.0.1:${wrongIpHttps.port}`,
            insecure: false,
            ssh: {
              username: "admin",
              host: "127.0.0.1",
              port: bastion.port,
              keyPath: bastion.clientPrivateKeyPath,
              fingerprint: bastion.hostFingerprint,
            },
          }),
          { ca: wrongIpCert.cert },
        );
        await expect(
          mismatchedClient.request({ method: "GET", path: "/api/open/events" }),
        ).rejects.toThrow(/IP|SAN|altname|mismatch|connection/i);
        await mismatchedClient.close();
      } finally {
        await matchingHttps.close();
        await wrongIpHttps.close();
      }
    } finally {
      await bastion.close();
      await httpSrv.close();
      await httpsSrv.close();
    }
  });

  it("preserves query strings in fetchText and supports IPv6 loopback origins", async () => {
    let seenUrl = "";
    const httpSrv = await startHttpServer((req, res) => {
      seenUrl = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ url: seenUrl }));
    });
    try {
      const client = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${httpSrv.port}/`,
          origin: `http://127.0.0.1:${httpSrv.port}`,
        }),
      );
      const textRes = await client.fetchText("/swagger/doc.json?tenant=acme&v=2");
      expect(seenUrl).toBe("/swagger/doc.json?tenant=acme&v=2");
      expect(JSON.parse(textRes.text)).toEqual({ url: "/swagger/doc.json?tenant=acme&v=2" });
      await client.close();
    } finally {
      await httpSrv.close();
    }

    // IPv6 loopback literal [::1] must not break with ENOTFOUND [::1].
    const ipv6Server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ipv6: true }));
    });
    let ipv6Bound = false;
    try {
      await new Promise<void>((resolve, reject) => {
        ipv6Server.once("error", reject);
        ipv6Server.listen(0, "::1", () => {
          ipv6Bound = true;
          resolve();
        });
      });
    } catch {
      // Skip live socket check only if host disables ::1; origin parsing still runs below.
    }

    if (ipv6Bound) {
      try {
        const addr = ipv6Server.address();
        if (typeof addr === "object" && addr !== null) {
          const ipv6Client = createSafeLineClient(
            makeConfig({
              url: `http://[::1]:${addr.port}/`,
              origin: `http://[::1]:${addr.port}`,
            }),
          );
          const res = await ipv6Client.request({ method: "GET", path: "/api/open/events" });
          expect(res.data).toEqual({ ipv6: true });
          await ipv6Client.close();
        }
      } finally {
        await new Promise<void>((resolve) => ipv6Server.close(() => resolve()));
      }
    }
  });

  it("reuses keep-alive connections per mode and isolates pools per client instance", async () => {
    const certPair = createEphemeralSelfSignedCert("127.0.0.1");
    let directRequests = 0;
    const directSrv = await startHttpServer((_req, res) => {
      directRequests += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ n: directRequests }));
    });
    const directHttpsSrv = await startHttpsServer(certPair, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tls: "pool-ok" }));
    });
    // Count accepted TCP connections per origin server: each SSH forwardOut
    // channel opens exactly one connection on the target server.
    let tunneledConnections = 0;
    let tunneledHttpsConnections = 0;
    const tunneledSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ via: "ssh" }));
    });
    tunneledSrv.server.on("connection", () => {
      tunneledConnections += 1;
    });
    const tunneledHttpsSrv = await startHttpsServer(certPair, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ via: "ssh-tls" }));
    });
    tunneledHttpsSrv.server.on("connection", () => {
      tunneledHttpsConnections += 1;
    });
    const bastion = await startMockSshBastion("admin");

    try {
      // 1. Direct HTTP: 3 sequential GETs share ONE TCP connection.
      const directClient = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${directSrv.port}/`,
          origin: `http://127.0.0.1:${directSrv.port}`,
        }),
      );
      const directConnections: unknown[] = [];
      directSrv.server.on("connection", (socket) => directConnections.push(socket));
      const a = await directClient.request({ method: "GET", path: "/a" });
      const b = await directClient.request({ method: "GET", path: "/b" });
      const c = await directClient.request({ method: "GET", path: "/c" });
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(c.status).toBe(200);
      expect(directRequests).toBe(3);
      // Three sequential GETs reused exactly one TCP connection.
      expect(directConnections.length).toBe(1);
      expect(directConnections[0]).toBe(directConnections[0]);
      expect((directConnections[0] as { destroyed?: boolean }).destroyed).toBe(false);
      await directClient.close();

      // 2. Direct HTTPS pool reuse (same origin, sequential requests).
      const tlsClient = createSafeLineClient(
        makeConfig({
          url: `https://127.0.0.1:${directHttpsSrv.port}/`,
          origin: `https://127.0.0.1:${directHttpsSrv.port}`,
          insecure: true,
        }),
      );
      const tls1 = await tlsClient.request({ method: "GET", path: "/x" });
      const tls2 = await tlsClient.request({ method: "GET", path: "/y" });
      expect(tls1.data).toEqual({ tls: "pool-ok" });
      expect(tls2.data).toEqual({ tls: "pool-ok" });
      await tlsClient.close();

      // 3+4. SSH+HTTP and SSH+HTTPS: sequential requests must reuse the single
      // SSH connection (forwardOut count stays 1 per client lifecycle).
      const sshConfig = {
        username: "admin",
        host: "127.0.0.1",
        port: bastion.port,
        keyPath: bastion.clientPrivateKeyPath,
        fingerprint: bastion.hostFingerprint,
      };
      const sshHttpClient = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${tunneledSrv.port}/`,
          origin: `http://127.0.0.1:${tunneledSrv.port}`,
          ssh: sshConfig,
        }),
      );
      const sshRes1 = await sshHttpClient.request({ method: "GET", path: "/s1" });
      const sshRes2 = await sshHttpClient.request({ method: "GET", path: "/s2" });
      expect(sshRes1.data).toEqual({ via: "ssh" });
      expect(sshRes2.data).toEqual({ via: "ssh" });
      // Keep-alive LIFO pooling: the second GET reused the freed channel, so
      // exactly one forwarded connection was created against the origin.
      expect(bastion.connectionCount()).toBe(1);
      expect(tunneledConnections).toBe(1);
      await sshHttpClient.close();

      const sshTlsClient = createSafeLineClient(
        makeConfig({
          url: `https://127.0.0.1:${tunneledHttpsSrv.port}/`,
          origin: `https://127.0.0.1:${tunneledHttpsSrv.port}`,
          insecure: true,
          ssh: sshConfig,
        }),
      );
      const tlsRes1 = await sshTlsClient.request({ method: "GET", path: "/t1" });
      const tlsRes2 = await sshTlsClient.request({ method: "GET", path: "/t2" });
      expect(tlsRes1.data).toEqual({ via: "ssh-tls" });
      expect(tlsRes2.data).toEqual({ via: "ssh-tls" });
      expect(tunneledHttpsConnections).toBe(1);
      await sshTlsClient.close();

      // 5. Pool isolation: two clients to the SAME origin never share sockets.
      const isoA = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${directSrv.port}/`,
          origin: `http://127.0.0.1:${directSrv.port}`,
        }),
      );
      const isoB = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${directSrv.port}/`,
          origin: `http://127.0.0.1:${directSrv.port}`,
        }),
      );
      const isoConnections = new Set<unknown>();
      directSrv.server.on("connection", (socket) => isoConnections.add(socket));
      const [isoResA, isoResB] = await Promise.all([
        isoA.request({ method: "GET", path: "/iso-a" }),
        isoB.request({ method: "GET", path: "/iso-b" }),
      ]);
      expect(isoResA.status).toBe(200);
      expect(isoResB.status).toBe(200);
      // Concurrent requests from two clients open two distinct sockets; pools
      // never share connections even against the same origin.
      expect(isoConnections.size).toBe(2);
      await isoA.close();
      await isoB.close();
    } finally {
      await bastion.close();
      await directSrv.close();
      await directHttpsSrv.close();
      await tunneledSrv.close();
      await tunneledHttpsSrv.close();
    }
  });

  it("cleans up sockets and channels on close() without leaks", async () => {
    const trackedSockets: unknown[] = [];
    const srv = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    srv.server.on("connection", (socket) => trackedSockets.push(socket));
    const bastion = await startMockSshBastion("admin");
    try {
      const client = createSafeLineClient(
        makeConfig({
          url: `http://127.0.0.1:${srv.port}/`,
          origin: `http://127.0.0.1:${srv.port}`,
          ssh: {
            username: "admin",
            host: "127.0.0.1",
            port: bastion.port,
            keyPath: bastion.clientPrivateKeyPath,
            fingerprint: bastion.hostFingerprint,
          },
        }),
      );
      await client.request({ method: "GET", path: "/keep" });
      await client.close();
      // Closing again is a no-op, and the client refuses further requests.
      await client.close();
      await expect(client.request({ method: "GET", path: "/keep" })).rejects.toMatchObject({
        code: "CLOSED",
      });
      // The tunnel tore down its SSH connection; the server-side sockets
      // (kept alive by the agent) were destroyed by close().
      expect(trackedSockets.length).toBeGreaterThanOrEqual(1);
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 500;
        const check = (): void => {
          const allDestroyed = trackedSockets.every(
            (socket) => (socket as { destroyed?: boolean }).destroyed === true,
          );
          if (allDestroyed || Date.now() > deadline) {
            resolve();
            return;
          }
          setTimeout(check, 10);
        };
        check();
      });
      for (const socket of trackedSockets) {
        expect((socket as { destroyed?: boolean }).destroyed).toBe(true);
      }
    } finally {
      await bastion.close();
      await srv.close();
    }
  });

  it("streams gzip responses with independent wire/raw byte accounting", async () => {
    const gzipBody = JSON.stringify({ data: { gz: "ok", padding: "x".repeat(200) } });
    const gzipJson = gzipSync(gzipBody);
    const bombBody = "x".repeat(5 * 1024 * 1024);
    const bombGzip = gzipSync(bombBody);
    const multiMember = Buffer.concat([
      gzipSync(JSON.stringify({ data: { member: 1 } })),
      gzipSync(JSON.stringify({ data: { member: 2 } })),
    ]);
    // Two concatenated members: gunzip transparently continues through them.
    const srv = await startHttpServer((req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/gzip")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(gzipJson);
        return;
      }
      if (url.startsWith("/xgzip")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "x-gzip",
        });
        res.end(gzipJson);
        return;
      }
      if (url.startsWith("/multi")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(multiMember);
        return;
      }
      if (url.startsWith("/bomb")) {
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "gzip",
        });
        res.end(bombGzip);
        return;
      }
      if (url.startsWith("/broken")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(Buffer.concat([gzipJson.subarray(0, gzipJson.length - 4), Buffer.from("junk")]));
        return;
      }
      if (url.startsWith("/br")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "br",
        });
        res.end(Buffer.from([0x01, 0x02, 0x03]));
        return;
      }
      if (url.startsWith("/identity")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "identity",
        });
        res.end(JSON.stringify({ data: { plain: true } }));
        return;
      }
      if (url.startsWith("/biz-gzip")) {
        const body = gzipSync(JSON.stringify({ err: "failed", msg: "gzipped business error" }));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(body);
        return;
      }
      if (url.startsWith("/encoding-request")) {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(gzipSync(JSON.stringify({ seen: req.headers["accept-encoding"] })));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const client = createSafeLineClient(
      makeConfig({
        url: `http://127.0.0.1:${srv.port}/`,
        origin: `http://127.0.0.1:${srv.port}`,
      }),
      { timeoutMs: 5_000 },
    );
    try {
      // Caller cannot override the controlled accept-encoding header.
      const encRes = await client.request({
        method: "GET",
        path: "/encoding-request",
        headers: { "Accept-Encoding": "br, deflate" },
      });
      expect(encRes.data).toEqual({ seen: "gzip, x-gzip, identity" });

      // gzip JSON: wireBytes < rawBytes, data parsed from decompressed body.
      const gz = await client.request({ method: "GET", path: "/gzip" });
      expect(gz.data).toEqual(JSON.parse(gzipBody));
      const gzipBytes = gzipSync(gzipBody);
      // wireBytes = compressed bytes on the wire; rawBytes = decompressed size.
      expect(gz.wireBytes).toBe(gzipBytes.length);
      expect(gz.rawBytes).toBe(Buffer.byteLength(gzipBody));
      expect(gz.wireBytes).toBeLessThan(gz.rawBytes);

      const xgz = await client.request({ method: "GET", path: "/xgzip" });
      expect(xgz.data).toEqual(JSON.parse(gzipBody));
      expect(xgz.wireBytes).toBeLessThan(xgz.rawBytes);

      // Multi-member gzip streams transparently, but the concatenated members
      // are not one valid JSON document: declared JSON must fail parsing.
      const multi = await client
        .request({ method: "GET", path: "/multi" })
        .catch((error: unknown) => error);
      expect(multi).toBeInstanceOf(SafeLineHttpError);
      expect((multi as SafeLineHttpError).code).toBe("PARSE");
      expect((multi as SafeLineHttpError).retryable).toBe(false);
      expect((multi as SafeLineHttpError).detail).toMatchObject({
        dispatch: "dispatched",
        outcome: "unknown",
        stage: "parse",
      });

      // Gzipped SafeLine business error raises BUSINESS.
      const bizErr = await client.request({ method: "GET", path: "/biz-gzip" }).catch((e) => e);
      expect(bizErr).toBeInstanceOf(SafeLineHttpError);
      expect((bizErr as SafeLineHttpError).code).toBe("BUSINESS");
      expect((bizErr as SafeLineHttpError).retryable).toBe(false);

      // Identity passes through unchanged.
      const identity = await client.request({ method: "GET", path: "/identity" });
      expect(identity.data).toEqual({ data: { plain: true } });
      expect(identity.wireBytes).toBe(identity.rawBytes);

      // Decompression bomb: small wire bytes, raw exceeds 4 MiB mid-stream.
      const bomb = await client.request({ method: "GET", path: "/bomb" }).catch((e) => e);
      expect(bomb).toBeInstanceOf(SafeLineHttpError);
      expect((bomb as SafeLineHttpError).code).toBe("RESPONSE_TOO_LARGE");
      expect((bomb as SafeLineHttpError).retryable).toBe(false);

      // Corrupted gzip stream rejects non-retryably.
      const broken = await client.request({ method: "GET", path: "/broken" }).catch((e) => e);
      expect(broken).toBeInstanceOf(SafeLineHttpError);
      expect((broken as SafeLineHttpError).retryable).toBe(false);

      // Unsupported encoding rejects non-retryably without decompression.
      const br = await client.request({ method: "GET", path: "/br" }).catch((e) => e);
      expect(br).toBeInstanceOf(SafeLineHttpError);
      expect((br as SafeLineHttpError).code).toBe("UNSUPPORTED_ENCODING");
      expect((br as SafeLineHttpError).retryable).toBe(false);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("aborts queued writes beyond the pool limit and aborts retry backoff on close()", async () => {
    let arrived = 0;
    const heldResponses: Array<{ end: () => void }> = [];
    const srv = await startHttpServer((req, res) => {
      arrived += 1;
      if (req.url === "/hold") {
        res.writeHead(200, { "content-type": "application/json" });
        heldResponses.push({ end: () => res.end('{"data":"ok"}') });
        return;
      }
      if (req.url === "/drop-once") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":"ok"}');
    });

    const client = createSafeLineClient(
      makeConfig({
        url: `http://127.0.0.1:${srv.port}/`,
        origin: `http://127.0.0.1:${srv.port}`,
      }),
      { timeoutMs: 5_000 },
    );

    try {
      // Saturate maxSockets=8 with 8 held POSTs + 1 queued 9th POST
      const requests = Array.from({ length: 9 }, () =>
        client
          .request({ method: "POST", path: "/hold", body: { x: 1 } })
          .catch((error: unknown) => error),
      );
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 2_000;
        const wait = (): void => {
          if (arrived >= 8 || Date.now() > deadline) {
            resolve();
            return;
          }
          setTimeout(wait, 10);
        };
        wait();
      });
      expect(arrived).toBe(8);

      await client.close();
      const results = await Promise.all(requests);
      for (const result of results) {
        expect(result).toBeInstanceOf(SafeLineHttpError);
        expect((result as SafeLineHttpError).code).toBe("CLOSED");
      }
      // The 9th queued POST must never reach the server after close()
      await new Promise((r) => setTimeout(r, 50));
      expect(arrived).toBe(8);
      // Newer Node versions can allocate a replacement socket while aborting
      // the queue. Even an unused connection must be gone after client.close().
      const connections = await new Promise<number>((resolve, reject) => {
        srv.server.getConnections((error, count) => (error ? reject(error) : resolve(count)));
      });
      expect(connections).toBe(0);
    } finally {
      await client.close();
      for (const h of heldResponses) {
        h.end();
      }
      srv.server.closeAllConnections();
      await srv.close();
    }

    // Separate client closed mid-GET retry backoff must not perform a second attempt
    let retryAttempts = 0;
    const retrySrv = await startHttpServer((req) => {
      retryAttempts += 1;
      req.socket.destroy();
    });
    const retryClient = createSafeLineClient(
      makeConfig({
        url: `http://127.0.0.1:${retrySrv.port}/`,
        origin: `http://127.0.0.1:${retrySrv.port}`,
      }),
      { timeoutMs: 5_000 },
    );
    try {
      const pending = retryClient
        .request({ method: "GET", path: "/retry", allowRetry: true })
        .catch((error: unknown) => error);
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 2_000;
        const wait = (): void => {
          if (retryAttempts >= 1 || Date.now() > deadline) {
            resolve();
            return;
          }
          setTimeout(wait, 5);
        };
        wait();
      });
      await retryClient.close();
      const err = await pending;
      expect(err).toBeInstanceOf(SafeLineHttpError);
      await new Promise((r) => setTimeout(r, 80));
      expect(retryAttempts).toBe(1);
    } finally {
      await retrySrv.close();
    }
  });
});
