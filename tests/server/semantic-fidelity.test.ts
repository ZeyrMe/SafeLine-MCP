import http from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";

import { buildConventionalTools } from "../../src/conventional/tools.js";
import { InstanceManager, type InstanceManagerOptions } from "../../src/instances/manager.js";
import { createSafeLineMcpServer } from "../../src/server/mcp-server.js";
import { createSafeLineClient } from "../../src/transport/http-client.js";
import type { InstanceConfig } from "../../src/types/contracts.js";

const TOKEN = "synthetic-configured-token-weolellj";

interface WireRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

interface Fixture {
  readonly port: number;
  readonly requests: WireRequest[];
  readonly writes: { count: number };
  readonly close: () => Promise<void>;
}

async function startFixture(): Promise<Fixture> {
  const requests: WireRequest[] = [];
  const writes = { count: 0 };
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (request.url === "/swagger/doc.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            swagger: "2.0",
            info: { title: "Synthetic", version: "1" },
            basePath: "/api",
            paths: {
              "/open/events": {
                get: {
                  summary: `Read events with token=${TOKEN}`,
                  description: "Bearer synthetic-bearer-value",
                  parameters: [
                    {
                      in: "query",
                      name: "tags",
                      type: "array",
                      items: { type: "string" },
                      collectionFormat: "csv",
                      description: "Bearer synthetic-bearer-value",
                      "x-example": `Bearer ${TOKEN}`,
                    },
                    { in: "query", name: "reserved", type: "string" },
                    { in: "header", name: "X-Count", type: "integer" },
                  ],
                  responses: {
                    200: {
                      description: `OK ${TOKEN}`,
                      schema: {
                        type: "object",
                        properties: { note: { type: "string", default: TOKEN } },
                        example: `Bearer ${TOKEN}`,
                      },
                    },
                  },
                },
              },
              "/open/site": {
                get: {
                  parameters: [
                    {
                      in: "header",
                      name: "X-Options",
                      required: true,
                      content: {
                        "application/json": {
                          schema: {
                            type: "object",
                            required: ["enabled"],
                            properties: { enabled: { type: "boolean" } },
                          },
                        },
                      },
                    },
                  ],
                  responses: { 200: { description: "OK" } },
                },
                post: {
                  parameters: [
                    {
                      in: "body",
                      name: "body",
                      required: true,
                      schema: { type: "object", properties: { name: { type: "string" } } },
                    },
                  ],
                  responses: { 201: { description: "Created" } },
                },
              },
              "/open/site/{id}": {
                get: {
                  parameters: [{ in: "path", name: "id", required: true, type: "string" }],
                  responses: { 200: { description: "OK" } },
                },
              },
            },
          }),
        );
        return;
      }
      if (request.url?.startsWith("/api/open/events?")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ err: 0, data: { items: [] } }));
        return;
      }
      if (request.url === "/api/open/site" && request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ err: null, data: { options: request.headers["x-options"] } }),
        );
        return;
      }
      if (request.url === "/api/open/site/limited" && request.method === "GET") {
        response.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "5",
        });
        response.end(JSON.stringify({ message: "synthetic rate limit" }));
        return;
      }
      if (request.url === "/api/open/site" && request.method === "POST") {
        writes.count += 1;
        if (Buffer.concat(chunks).toString("utf8").includes("disconnect")) {
          request.socket.destroy();
          return;
        }
        response.writeHead(503, {
          "content-type": "application/json",
          "retry-after": "5",
          "set-cookie": "never-forward=this-secret",
        });
        response.end(
          JSON.stringify({
            message: `temporary backend failure; token=${TOKEN}`,
            password: "synthetic-body-password-7fp6jigu",
          }),
        );
        return;
      }
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "license required" }));
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) reject(new Error("Missing port"));
      else resolve(address.port);
    });
  });
  return {
    port,
    requests,
    writes,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function connect(
  fixture: Fixture,
  codemode: boolean,
  permission: "readonly" | "full",
  options: InstanceManagerOptions = {},
) {
  const config: InstanceConfig = {
    name: "synthetic",
    url: `http://127.0.0.1:${fixture.port}/`,
    origin: `http://127.0.0.1:${fixture.port}`,
    tokenEnv: "SAFELINE_TOKEN",
    token: TOKEN,
    permission,
    insecure: false,
  };
  const manager = new InstanceManager([config], options);
  await manager.initializeAll();
  const server = createSafeLineMcpServer(manager, { codemode });
  const client = new Client({ name: "semantic-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    manager,
    async call(code: string, conventionalOperationKey = "GET /api/open/events") {
      if (codemode) {
        return client.callTool({ name: "execute", arguments: { code } });
      }
      const tool = buildConventionalTools(manager.getOperationSnapshots()).find(
        (candidate) => candidate.operationKey === conventionalOperationKey,
      );
      if (tool === undefined) throw new Error("Missing conventional operation tool");
      return client.callTool({
        name: tool.name,
        arguments: JSON.parse(code) as Record<string, unknown>,
      });
    },
    async close() {
      await client.close();
      await server.close();
      await manager.close();
    },
  };
}

const fixtures: Fixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async (fixture) => fixture.close()));
});

describe("both MCP modes against real synthetic HTTP", () => {
  it.each([true, false])(
    "preserves identical request semantics (codemode=%s)",
    async (codemode) => {
      const fixture = await startFixture();
      fixtures.push(fixture);
      const ctx = await connect(fixture, codemode, "readonly");
      try {
        const result = await ctx.call(
          codemode
            ? `const response = await safeline.request({method: "GET", path: "/api/open/events", query: {tags: ["a b", "x/y"], reserved: "a?b#c&d=e%"}, headers: {"X-Count": "2"}}); return response.data;`
            : JSON.stringify({
                query: { tags: ["a b", "x/y"], reserved: "a?b#c&d=e%" },
                headers: { "X-Count": 2 },
              }),
        );
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          ok: true,
          requestCount: 1,
          httpAttempts: 1,
          value: { err: 0, data: { items: [] } },
        });
        const businessRequests = fixture.requests.filter(({ url }) => url.startsWith("/api/"));
        expect(businessRequests.map(({ method, url }) => ({ method, url }))).toEqual([
          {
            method: "GET",
            url: "/api/open/events?tags=a%20b,x%2Fy&reserved=a%3Fb%23c%26d%3De%25",
          },
        ]);
        expect(businessRequests[0]?.headers["x-count"]).toBe("2");
        expect(businessRequests[0]?.headers["x-slce-api-token"]).toBe(TOKEN);
      } finally {
        await ctx.close();
      }
    },
  );

  it.each([true, false])(
    "serializes JSON content headers identically (codemode=%s)",
    async (codemode) => {
      const fixture = await startFixture();
      fixtures.push(fixture);
      const ctx = await connect(fixture, codemode, "readonly");
      try {
        const result = await ctx.call(
          codemode
            ? `return await safeline.request({method: "GET", path: "/api/open/site", headers: {"X-Options": {enabled: true}}});`
            : JSON.stringify({ headers: { "X-Options": { enabled: true } } }),
          "GET /api/open/site",
        );
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          ok: true,
          value: codemode
            ? { data: { err: null, data: { options: '{"enabled":true}' } } }
            : { err: null, data: { options: '{"enabled":true}' } },
        });
        const request = fixture.requests.find(
          ({ method, url }) => method === "GET" && url === "/api/open/site",
        );
        expect(request?.headers["x-options"]).toBe('{"enabled":true}');
      } finally {
        await ctx.close();
      }
    },
  );

  it.each([true, false])(
    "rejects undeclared query values before dispatch (codemode=%s)",
    async (codemode) => {
      const fixture = await startFixture();
      fixtures.push(fixture);
      const ctx = await connect(fixture, codemode, "readonly");
      try {
        const result = await ctx.call(
          codemode
            ? `await safeline.request({method: "GET", path: "/api/open/events", query: {unknown: "1"}});`
            : JSON.stringify({ query: { unknown: "1" } }),
        );
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { detail: { dispatch: "not-dispatched", outcome: "failure" } },
        });
        expect(fixture.requests.filter(({ url }) => url.startsWith("/api/"))).toEqual([]);
      } finally {
        await ctx.close();
      }
    },
  );

  it("distinguishes local readonly denial from an upstream error without dispatch", async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const ctx = await connect(fixture, true, "readonly");
    try {
      const local = await ctx.call(
        `await safeline.request({method: "POST", path: "/api/open/site", body: {name: "local-only"}});`,
      );
      expect(local.isError).toBe(true);
      expect(local.structuredContent).toMatchObject({
        error: {
          detail: {
            source: "local",
            kind: "permission_denied",
            method: "POST",
            path: "/api/open/site",
            dispatch: "not-dispatched",
            outcome: "failure",
          },
        },
      });
      expect(fixture.writes.count).toBe(0);

      const upstream = await ctx.call(
        `await safeline.request({method: "GET", path: "/api/open/site/1"});`,
      );
      expect(upstream.isError).toBe(true);
      expect(upstream.structuredContent).toMatchObject({
        httpAttempts: 1,
        error: {
          detail: {
            source: "upstream",
            method: "GET",
            path: "/api/open/site/{id}",
            dispatch: "dispatched",
            status: 403,
            attempts: 1,
            upstream: { message: "license required" },
          },
        },
      });
      expect(fixture.writes.count).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it.each([true, false])(
    "preserves uncertainty when the client throws an unclassified write error (codemode=%s)",
    async (codemode) => {
      const fixture = await startFixture();
      fixtures.push(fixture);
      const ctx = await connect(fixture, codemode, "full", {
        clientFactory(config) {
          const client = createSafeLineClient(config);
          return {
            fetchText: client.fetchText.bind(client),
            close: client.close.bind(client),
            async request(input) {
              try {
                return await client.request(input);
              } catch {
                throw new Error(`Unexpected transport failure ${TOKEN}`);
              }
            },
          };
        },
      });
      try {
        const result = await ctx.call(
          codemode
            ? `await safeline.request({method:"POST",path:"/api/open/site",body:{name:"write"}});`
            : JSON.stringify({ body: { name: "write" } }),
          "POST /api/open/site",
        );
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            detail: {
              method: "POST",
              dispatch: "unknown",
              outcome: "unknown",
              retry: { later: false, replay: "unknown" },
            },
          },
        });
        expect(JSON.stringify(result)).not.toContain(TOKEN);
        expect(fixture.writes.count).toBe(1);
      } finally {
        await ctx.close();
      }
    },
  );

  it("does not claim a failed write was rolled back or safe to replay", async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const ctx = await connect(fixture, false, "full");
    try {
      const tool = buildConventionalTools(ctx.manager.getOperationSnapshots()).find(
        (candidate) => candidate.operationKey === "POST /api/open/site",
      );
      if (tool === undefined) throw new Error("Missing conventional write tool");
      const result = await ctx.client.callTool({
        name: tool.name,
        arguments: { body: { name: "synthetic-side-effect" } },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          detail: {
            source: "upstream",
            dispatch: "dispatched",
            outcome: "unknown",
            status: 503,
            retry: { later: true, replay: "unsafe", afterSeconds: 5 },
          },
        },
      });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain("never-forward");
      expect(fixture.writes.count).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it("lets Code Mode explicitly wait after 429 without automatic pacing or replay", async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const ctx = await connect(fixture, true, "readonly");
    try {
      const result = await ctx.call(`
        const detail = await safeline.request({
          method: "GET",
          path: "/api/open/site/limited",
        }).catch((error) => error.detail);
        const budget = await runtime.budget();
        await runtime.sleep(5);
        return { detail, budget };
      `);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        requestCount: 1,
        httpAttempts: 1,
        executionSummary: { requested: 1, dispatched: 1, failed: 1, unknown: 0, waits: 1 },
        value: {
          detail: { status: 429, retry: { later: true, afterSeconds: 5 } },
          budget: { remainingRequests: 49 },
        },
      });
      expect(fixture.requests.filter(({ url }) => url === "/api/open/site/limited")).toHaveLength(
        1,
      );
    } finally {
      await ctx.close();
    }
  });

  it("retains partial output and unknown execution facts after a write disconnect", async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const ctx = await connect(fixture, true, "full");
    try {
      const result = await ctx.call(`
        text("write submitted; response pending");
        await safeline.request({
          method: "POST",
          path: "/api/open/site",
          body: { name: "disconnect" },
        });
      `);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        requestCount: 1,
        httpAttempts: 1,
        executionSummary: {
          requested: 1,
          dispatched: 1,
          succeeded: 0,
          failed: 0,
          unknown: 1,
          notDispatched: 0,
          unsettled: 0,
        },
        error: {
          detail: { dispatch: "dispatched", outcome: "unknown", retry: { replay: "unsafe" } },
        },
        logs: ["write submitted; response pending"],
      });
      expect(fixture.writes.count).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it("redacts schema discovery metadata before it reaches the guest", async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);
    const ctx = await connect(fixture, true, "readonly");
    try {
      const result = await ctx.client.callTool({
        name: "search",
        arguments: {
          code: `
            const catalog = await safeline.catalog({ path: "/api/open/events" });
            const inferred = await safeline.catalog({ query: "${TOKEN}", limit: 0 });
            const redactedMatch = await safeline.catalog({ query: "[REDACTED]", limit: 0 });
            const operation = await safeline.operation("GET", "/api/open/events");
            const schema = await safeline.schema();
            const encode = (value) => Array.from(JSON.stringify(value)).map((c) => c.charCodeAt(0));
            return [encode(catalog), encode(operation), encode(schema), inferred.matchedOperations, redactedMatch.matchedOperations];
          `,
        },
      });
      expect(result.isError).not.toBe(true);
      const structuredContent = result.structuredContent;
      if (structuredContent === null || structuredContent === undefined) {
        throw new Error("Missing structured discovery result");
      }
      const { value } = structuredContent as {
        value: [number[], number[], number[], number, number];
      };
      expect(value[3]).toBe(0);
      expect(value[4]).toBeGreaterThan(0);
      const strings = [value[0], value[1], value[2]].map((codes) => String.fromCharCode(...codes));
      for (const text of strings) {
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain("synthetic-bearer-value");
        expect(text).toContain("[REDACTED]");
      }
    } finally {
      await ctx.close();
    }
  });
});
