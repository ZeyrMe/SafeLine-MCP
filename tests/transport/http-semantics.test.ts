import http from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createSafeLineClient, SafeLineHttpError } from "../../src/transport/http-client.js";
import type { InstanceConfig } from "../../src/types/contracts.js";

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

const TOKEN = "secret-api-token-999";
const BODY_SENTINEL = "body-password-sentinel";
const COOKIE_SENTINEL = "cookie-sentinel";
const SECRET_SENTINEL = "synthetic-error-password-sentinel";

function makeConfig(
  port: number,
  originPath = "",
  overrides: Partial<InstanceConfig> = {},
): InstanceConfig {
  return {
    name: "semantics",
    url: `http://127.0.0.1:${port}${originPath}/`,
    origin: `http://127.0.0.1:${port}${originPath}`,
    tokenEnv: "SAFELINE_TOKEN",
    token: TOKEN,
    permission: "full",
    insecure: false,
    ...overrides,
  };
}

async function captureError(promise: Promise<unknown>): Promise<SafeLineHttpError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(SafeLineHttpError);
  return error as SafeLineHttpError;
}

describe("HTTP response/error semantics", () => {
  it("reports bounded upstream diagnostics for non-2xx JSON without leaking secrets", async () => {
    const srv = await startHttpServer((_req, res) => {
      res.writeHead(502, {
        "content-type": "application/json; charset=utf-8",
        "retry-after": "7",
        "x-request-id": "req-abc-123",
        "cf-ray": "ray-should-be-ignored",
        "set-cookie": COOKIE_SENTINEL,
        "x-private-header": "do-not-leak",
      });
      res.end(
        JSON.stringify({
          err: "E_BACKEND",
          msg: `backend\u202Efailed\u0000 with ${TOKEN} at https://user:pass@internal.example/x?token=${SECRET_SENTINEL}`,
          code: "E_UPSTREAM",
          details: ["detail one", "detail two"],
          data: { password: BODY_SENTINEL },
        }),
      );
    });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      const error = await captureError(client.request({ method: "GET", path: "/upstream-502" }));
      expect(error.code).toBe("HTTP");
      expect(error.status).toBe(502);
      expect(error.retryable).toBe(false);
      expect(error.detail).toMatchObject({
        kind: "upstream-5xx",
        source: "upstream",
        stage: "response",
        instance: "semantics",
        method: "GET",
        path: "/upstream-502",
        dispatch: "dispatched",
        outcome: "failure",
        status: 502,
        upstream: {
          message:
            "backend failed with [REDACTED] at https://[REDACTED]@internal.example/x?[REDACTED]",
          code: "E_UPSTREAM",
          details: ["detail one", "detail two"],
          requestId: "req-abc-123",
        },
        retry: { later: true, replay: "safe", afterSeconds: 7 },
      });
      expect(error.detail?.contentType).toContain("application/json");
      expect(error.safeMessage).not.toContain(TOKEN);
      expect(error.safeMessage).not.toContain("user:pass");
      const serialized = JSON.stringify(error.detail);
      expect(serialized).not.toContain(BODY_SENTINEL);
      expect(serialized).not.toContain(COOKIE_SENTINEL);
      expect(serialized).not.toContain("do-not-leak");
      expect(serialized).not.toContain("ray-should-be-ignored");
      expect(serialized).not.toContain(SECRET_SENTINEL);
      expect(serialized).not.toContain("\u202e");
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("marks non-2xx writes as failures with unknown/unsafe replay", async () => {
    const srv = await startHttpServer((_req, res) => {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "invalid rule" }));
    });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      const error = await captureError(
        client.request({ method: "POST", path: "/write-422", body: { name: "x" } }),
      );
      expect(error.status).toBe(422);
      expect(error.detail).toMatchObject({
        method: "POST",
        path: "/write-422",
        dispatch: "dispatched",
        outcome: "unknown",
        source: "upstream",
        upstream: { message: "invalid rule" },
        retry: { later: false, replay: "unsafe" },
      });
      expect(error.detail?.retry.afterSeconds).toBeUndefined();
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("only treats non-empty strings and plain objects in err as business errors", async () => {
    const srv = await startHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      switch (req.url) {
        case "/zero":
          res.end(JSON.stringify({ err: 0, msg: "ok" }));
          return;
        case "/false":
          res.end(JSON.stringify({ err: false, msg: "ok" }));
          return;
        case "/null":
          res.end(JSON.stringify({ err: null, msg: "ok" }));
          return;
        case "/empty":
          res.end(JSON.stringify({ err: "", msg: "ok" }));
          return;
        case "/number":
          res.end(JSON.stringify({ err: 1, msg: "ok" }));
          return;
        case "/error-field":
          res.end(JSON.stringify({ error: "not a business error", data: { ok: true } }));
          return;
        case "/object":
          res.end(
            JSON.stringify({
              err: { code: "E_OBJECT", msg: `object failure ${TOKEN}` },
            }),
          );
          return;
        case "/object-sensitive":
          res.end(
            JSON.stringify({
              err: {
                secret: "summary-secret-sentinel",
                nested: { password: "nested-password-sentinel" },
              },
            }),
          );
          return;
        default:
          res.end(JSON.stringify({ err: "string failure" }));
      }
    });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      for (const path of ["/zero", "/false", "/null", "/empty", "/number", "/error-field"]) {
        const response = await client.request({ method: "GET", path });
        expect(response.status).toBe(200);
      }

      const objectError = await captureError(client.request({ method: "GET", path: "/object" }));
      expect(objectError.code).toBe("BUSINESS");
      expect(objectError.detail).toMatchObject({
        kind: "business-error",
        source: "business",
        stage: "response",
        dispatch: "dispatched",
        outcome: "failure",
        upstream: {
          message: "object failure [REDACTED]",
          code: "E_OBJECT",
        },
        retry: { later: false, replay: "safe" },
      });
      expect(objectError.safeMessage).not.toContain(TOKEN);

      const sensitiveSummary = await captureError(
        client.request({ method: "GET", path: "/object-sensitive" }),
      );
      expect(sensitiveSummary.code).toBe("BUSINESS");
      expect(sensitiveSummary.safeMessage).not.toContain("summary-secret-sentinel");
      expect(sensitiveSummary.safeMessage).not.toContain("nested-password-sentinel");
      expect(sensitiveSummary.detail?.upstream?.message).toContain("[REDACTED]");
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("raises a parse error for malformed declared JSON but keeps HTTP failures intact", async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === "/malformed-200") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"data":');
        return;
      }
      if (req.url === "/malformed-500") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end('{"err":');
        return;
      }
      if (req.url === "/plain") {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end(`plain failure ${TOKEN}\u0000 line\nbreak`);
        return;
      }
      if (req.url === "/html") {
        res.writeHead(503, { "content-type": "text/html" });
        res.end(`<html><body>secret html ${TOKEN}</body></html>`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      const parseError = await captureError(
        client.request({ method: "GET", path: "/malformed-200" }),
      );
      expect(parseError.code).toBe("PARSE");
      expect(parseError.retryable).toBe(false);
      expect(parseError.detail).toMatchObject({
        kind: "response-parse",
        source: "response",
        stage: "parse",
        dispatch: "dispatched",
        outcome: "unknown",
        status: 200,
        retry: { later: false, replay: "safe" },
      });

      const malformedHttp = await captureError(
        client.request({ method: "GET", path: "/malformed-500" }),
      );
      expect(malformedHttp.code).toBe("HTTP");
      expect(malformedHttp.status).toBe(500);
      expect(malformedHttp.detail).toMatchObject({
        dispatch: "dispatched",
        outcome: "failure",
      });
      expect(malformedHttp.detail?.upstream).toBeUndefined();

      const plain = await captureError(client.request({ method: "GET", path: "/plain" }));
      expect(plain.status).toBe(400);
      expect(plain.detail?.upstream?.message).toBe("plain failure [REDACTED] line break");
      expect(plain.safeMessage).toContain("[REDACTED]");

      const html = await captureError(client.request({ method: "GET", path: "/html" }));
      expect(html.status).toBe(503);
      expect(html.detail?.upstream).toBeUndefined();
      expect(html.safeMessage).not.toContain("secret html");
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("preserves encoded paths, appends repeated query values, and keeps the origin base path pinned", async () => {
    let seenUrl = "";
    const srv = await startHttpServer((req, res) => {
      seenUrl = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const client = createSafeLineClient(makeConfig(srv.port, "/base"));
    try {
      await client.request({
        method: "GET",
        path: "/api/open/site/%E4%B8%AD",
        query: { tag: ["a%20b", "c%3Fd%23e"], id: ["1"] },
      });
      expect(seenUrl).toBe("/base/api/open/site/%E4%B8%AD?tag=a%20b&tag=c%3Fd%23e&id=1");
      expect(seenUrl).not.toContain("%25E4");
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("reports not-dispatched on connection refusal across retries", async () => {
    // A released ephemeral port can be reused by another parallel test before
    // the retry. Fail at the Agent boundary so both attempts observe refusal.
    const connect = vi
      .spyOn(http.Agent.prototype, "createConnection")
      .mockImplementation((_options, callback) => {
        queueMicrotask(() => {
          callback?.(
            Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
            new Socket().destroy(),
          );
        });
        return undefined;
      });
    const refusedClient = createSafeLineClient(makeConfig(80));
    try {
      let observedAttempts = 0;
      const refused = await captureError(
        refusedClient.request({
          method: "GET",
          path: "/refused",
          allowRetry: true,
          onAttempt: () => {
            observedAttempts += 1;
          },
        }),
      );
      expect(refused.code).toBe("CONNECTION");
      expect(refused.retryable).toBe(true);
      expect(refused.detail).toMatchObject({
        stage: "dispatch",
        dispatch: "not-dispatched",
        outcome: "failure",
        retry: { later: true, replay: "safe" },
        attempts: 2,
      });
      expect(observedAttempts).toBe(2);
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      connect.mockRestore();
      await refusedClient.close();
    }
  });

  it("numbers observation hooks per real attempt across a GET retry", async () => {
    // Only a connection-level failure is retried, so fail the first connect at
    // the Agent boundary and let the second connect reach a real server.
    const srv = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true } }));
    });
    const originalCreateConnection = http.Agent.prototype.createConnection;
    let connectCalls = 0;
    const connect = vi
      .spyOn(http.Agent.prototype, "createConnection")
      .mockImplementation((options, callback) => {
        connectCalls += 1;
        if (connectCalls === 1) {
          queueMicrotask(() => {
            callback?.(
              Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
              new Socket().destroy(),
            );
          });
          return undefined;
        }
        return originalCreateConnection.call(this, options, callback);
      });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      const observed: string[] = [];
      const response = await client.request({
        method: "GET",
        path: "/retry-observed",
        allowRetry: true,
        onAttempt: (attempt) => {
          observed.push(`count:${String(attempt)}`);
        },
        observation: {
          onAttemptStart: (attemptNo) => {
            observed.push(`start:${String(attemptNo)}`);
          },
          onAttemptEnd: (facts) => {
            observed.push(`end:${String(facts.attemptNo)}:${facts.dispatch}`);
          },
        },
      });
      expect(response.status).toBe(200);
      expect(connectCalls).toBe(2);
      // Every hook sees the real attempt number, so the retry is reconstructable.
      // The failed connect sent nothing; only the retry is `dispatched`.
      expect(observed).toEqual([
        "start:1",
        "count:1",
        "end:1:not-dispatched",
        "start:2",
        "count:2",
        "end:2:dispatched",
      ]);
      // The failure aggregate and the per-attempt records describe the same run.
      expect(observed.filter((entry) => entry.startsWith("start:"))).toHaveLength(2);
    } finally {
      connect.mockRestore();
      await client.close();
      srv.server.closeAllConnections();
      await srv.close();
    }
  });

  it("keeps distinct attempt numbers when every retry fails", async () => {
    const connect = vi
      .spyOn(http.Agent.prototype, "createConnection")
      .mockImplementation((_options, callback) => {
        queueMicrotask(() => {
          callback?.(
            Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
            new Socket().destroy(),
          );
        });
        return undefined;
      });
    const client = createSafeLineClient(makeConfig(80));
    try {
      const ends: string[] = [];
      const failure = await captureError(
        client.request({
          method: "GET",
          path: "/always-refused",
          allowRetry: true,
          observation: {
            onAttemptEnd: (facts) => {
              ends.push(`${String(facts.attemptNo)}:${facts.dispatch}`);
            },
          },
        }),
      );
      expect(failure.detail?.attempts).toBe(2);
      // Both attempts are recorded and remain distinguishable.
      expect(ends).toEqual(["1:not-dispatched", "2:not-dispatched"]);
    } finally {
      connect.mockRestore();
      await client.close();
    }
  });

  it("never numbers an attempt for a request rejected before dispatch", async () => {
    const client = createSafeLineClient(makeConfig(80));
    try {
      const observed: string[] = [];
      await captureError(
        client.request({
          method: "POST",
          path: "/never-sent",
          body: {
            get boom(): never {
              throw new Error("unserializable");
            },
          },
          observation: {
            onAttemptStart: (attemptNo) => {
              observed.push(`start:${String(attemptNo)}`);
            },
            onAttemptEnd: (facts) => {
              observed.push(`end:${String(facts.attemptNo)}:${facts.dispatch}`);
            },
          },
        }),
      );
      expect(observed).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("retains success statuses", async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === "/created") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: 1 } }));
        return;
      }
      if (req.url === "/partial") {
        res.writeHead(206, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: 2 } }));
        return;
      }
      res.writeHead(204);
      res.end();
    });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      const created = await client.request({ method: "GET", path: "/created" });
      expect(created.status).toBe(201);
      expect(created.data).toEqual({ data: { id: 1 } });
      expect(created.rawBytes).toBeGreaterThan(0);

      const empty = await client.request({ method: "GET", path: "/empty" });
      expect(empty.status).toBe(204);
      expect(empty.data).toBeNull();
      expect(empty.rawBytes).toBe(0);

      const partial = await client.request({ method: "GET", path: "/partial" });
      expect(partial.status).toBe(206);
      expect(partial.data).toEqual({ data: { id: 2 } });
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("omits afterSeconds for HTTP-date Retry-After values", async () => {
    const srv = await startHttpServer((_req, res) => {
      res.writeHead(503, {
        "content-type": "text/plain",
        "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT",
      });
      res.end("try later");
    });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      const error = await captureError(client.request({ method: "GET", path: "/date" }));
      expect(error.status).toBe(503);
      expect(error.detail?.retry.later).toBe(true);
      expect(error.detail?.retry.afterSeconds).toBeUndefined();
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it("does not claim an interrupted write was rolled back or safe to replay", async () => {
    const srv = await startHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.flushHeaders();
        res.socket?.destroy();
      });
    });
    const client = createSafeLineClient(makeConfig(srv.port));
    try {
      const error = await captureError(
        client.request({ method: "POST", path: "/write-interrupted", body: { value: true } }),
      );
      expect(error.detail).toMatchObject({
        source: "cancellation",
        dispatch: "dispatched",
        outcome: "unknown",
        status: 200,
        retry: { later: false, replay: "unsafe" },
      });
    } finally {
      await client.close();
      await srv.close();
    }
  });
});
