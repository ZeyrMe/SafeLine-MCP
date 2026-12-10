import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { WorkerPool } from "../../src/codemode/sandbox.js";
import { InstanceManager } from "../../src/instances/manager.js";
import { createSafeLineMcpServer } from "../../src/server/mcp-server.js";
import type { InstanceConfig } from "../../src/types/contracts.js";

const SWAGGER = JSON.stringify({
  swagger: "2.0",
  info: { title: "SafeLine", version: "9.4.7" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "List attack events",
        parameters: [{ in: "query", name: "page", type: "integer" }],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/site": {
      post: {
        summary: "Create site",
        parameters: [
          {
            in: "body",
            name: "body",
            required: true,
            schema: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
            },
          },
        ],
        responses: { 200: { description: "OK" } },
      },
    },
  },
});

function makeInstance(overrides: Partial<InstanceConfig> = {}): InstanceConfig {
  return {
    name: "default",
    url: "https://waf.example.com:9443/",
    origin: "https://waf.example.com:9443",
    tokenEnv: "SAFELINE_TOKEN",
    token: "secret-mcp-token-123",
    permission: "readonly",
    insecure: false,
    ...overrides,
  };
}

async function connectTestPair(configs: readonly InstanceConfig[]) {
  const manager = new InstanceManager(configs, {
    clientFactory: (config) => ({
      async fetchText(path) {
        if (path === "/swagger/doc.json") {
          return { status: 200, contentType: "application/json", text: SWAGGER };
        }
        return { status: 404, contentType: "text/plain", text: "" };
      },
      async request(req) {
        return {
          status: 200,
          headers: {},
          data: {
            instance: config.name,
            method: req.method,
            path: req.path,
            query: req.query,
            body: req.body,
          },
          rawBytes: 48,
          contentType: "application/json",
        };
      },
      async close() {},
    }),
  });
  await manager.initializeAll();

  const pool = new WorkerPool(4);
  const server = createSafeLineMcpServer(manager, { version: "1.0.0", workerPool: pool });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    manager,
    server,
    client,
    async cleanup() {
      await client.close();
      await server.close();
      await manager.close();
    },
  };
}

describe("SafeLine MCP server", () => {
  it("exposes exactly instances, search, and execute tools and accurate readonly/full annotations", async () => {
    const ro = await connectTestPair([makeInstance({ name: "ro", permission: "readonly" })]);
    try {
      const list = await ro.client.listTools();
      expect(list.tools.map((t) => t.name).sort()).toEqual(["execute", "instances", "search"]);
      const execTool = list.tools.find((t) => t.name === "execute");
      expect(execTool?.annotations?.readOnlyHint).toBe(true);
      expect(execTool?.annotations?.destructiveHint).toBe(false);
    } finally {
      await ro.cleanup();
    }

    const rw = await connectTestPair([makeInstance({ name: "rw", permission: "full" })]);
    try {
      const list = await rw.client.listTools();
      const execTool = list.tools.find((t) => t.name === "execute");
      expect(execTool?.annotations?.readOnlyHint).toBe(false);
      expect(execTool?.annotations?.destructiveHint).toBe(true);
    } finally {
      await rw.cleanup();
    }
  });

  it("supports single-instance omitted instance name and full search + execute flow", async () => {
    const ctx = await connectTestPair([makeInstance({ name: "prod-ro", permission: "readonly" })]);
    try {
      const instResult = await ctx.client.callTool({ name: "instances", arguments: {} });
      expect(instResult.isError).not.toBe(true);
      expect(instResult.structuredContent).toEqual({
        instances: [
          {
            name: "prod-ro",
            status: "ready",
            permission: "readonly",
            docsStatus: "loaded",
            availableOperations: 1,
          },
        ],
      });

      const searchResult = await ctx.client.callTool({
        name: "search",
        arguments: {
          code: "const s = await safeline.schema(); return s.operations.map(o => o.path);",
        },
      });
      expect(searchResult.isError).not.toBe(true);
      expect(searchResult.structuredContent).toMatchObject({
        instance: "prod-ro",
        ok: true,
        value: ["/api/open/events"],
      });

      const execOk = await ctx.client.callTool({
        name: "execute",
        arguments: {
          code: "const r = await safeline.request({ method: 'GET', path: '/api/open/events', query: { page: 2 } }); return r.data;",
        },
      });
      expect(execOk.isError).not.toBe(true);
      expect(execOk.structuredContent).toMatchObject({
        instance: "prod-ro",
        ok: true,
        value: {
          instance: "prod-ro",
          method: "GET",
          path: "/api/open/events",
          query: { page: ["2"] },
        },
      });

      // Readonly blocks full write
      const execDenied = await ctx.client.callTool({
        name: "execute",
        arguments: {
          code: "return await safeline.request({ method: 'POST', path: '/api/open/site', body: { name: 'a' } });",
        },
      });
      expect(execDenied.isError).toBe(true);
      expect(execDenied.structuredContent).toMatchObject({
        ok: false,
        error: {
          kind: "permission_denied",
          detail: {
            source: "local",
            instance: "prod-ro",
            dispatch: "not-dispatched",
            outcome: "failure",
          },
        },
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("requires explicit instance name in multi-instance mode and rejects unknown instances", async () => {
    const ctx = await connectTestPair([
      makeInstance({ name: "hk", permission: "readonly" }),
      makeInstance({ name: "us", permission: "full" }),
    ]);
    try {
      const missingSearch = await ctx.client.callTool({
        name: "search",
        arguments: { code: "return await safeline.schema();" },
      });
      expect(missingSearch.isError).toBe(true);

      const unknownExec = await ctx.client.callTool({
        name: "execute",
        arguments: { instance: "unknown", code: "return 1;" },
      });
      expect(unknownExec.isError).toBe(true);

      const usExec = await ctx.client.callTool({
        name: "execute",
        arguments: {
          instance: "us",
          code: "const r = await safeline.request({ method: 'POST', path: '/api/open/site', body: { name: 'demo' } }); return r.data;",
          truncate: false,
        },
      });
      expect(usExec.isError).not.toBe(true);
      expect(usExec.structuredContent).toMatchObject({
        instance: "us",
        ok: true,
        value: {
          instance: "us",
          method: "POST",
          path: "/api/open/site",
        },
      });

      const searchTruncateFalse = await ctx.client.callTool({
        name: "search",
        arguments: {
          instance: "hk",
          code: "return await safeline.schema();",
          truncate: false,
        },
      });
      expect(searchTruncateFalse.isError).not.toBe(true);

      const unknownSearch = await ctx.client.callTool({
        name: "search",
        arguments: { instance: "unknown", code: "return 1;" },
      });
      expect(unknownSearch.isError).toBe(true);

      const oversizedCode = await ctx.client.callTool({
        name: "execute",
        arguments: { instance: "us", code: "a".repeat(70_000) },
      });
      expect(oversizedCode.isError).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it("supports lightweight catalog and single-operation lookup with permission isolation", async () => {
    const ctx = await connectTestPair([
      makeInstance({ name: "ro", permission: "readonly" }),
      makeInstance({ name: "rw", permission: "full" }),
    ]);
    try {
      const roSearch = await ctx.client.callTool({
        name: "search",
        arguments: {
          instance: "ro",
          code: `
            const cat = await safeline.catalog();
            const ev = await safeline.operation("get", "/api/open/events");
            const blocked = await safeline.operation("POST", "/api/open/site");
            return { cat, ev, blocked };
          `,
        },
      });
      expect(roSearch.isError).not.toBe(true);
      const roValue = (roSearch.structuredContent as { value: Record<string, unknown> }).value;
      const roCat = roValue["cat"] as {
        totalOperations: number;
        operations: { method: string; path: string }[];
      };
      expect(roCat.totalOperations).toBe(1);
      expect(roCat.operations.map((o) => `${o.method} ${o.path}`)).toEqual([
        "GET /api/open/events",
      ]);
      expect((roValue["ev"] as { path: string }).path).toBe("/api/open/events");
      expect(roValue["blocked"]).toBeNull();

      // text and structuredContent match parsed JSON
      const textContent = roSearch.content as { type: string; text: string }[];
      expect(textContent[0]?.type).toBe("text");
      expect(JSON.parse(textContent[0]?.text ?? "{}")).toEqual(roSearch.structuredContent);

      const rwSearch = await ctx.client.callTool({
        name: "search",
        arguments: {
          instance: "rw",
          code: `
            const cat = await safeline.catalog({ query: "site" });
            const op = await safeline.operation("POST", "/api/open/site");
            return { total: cat.totalOperations, matched: cat.matchedOperations, hasBody: Boolean(op?.requestBodySchema) };
          `,
        },
      });
      expect(rwSearch.isError).not.toBe(true);
      expect(rwSearch.structuredContent).toMatchObject({
        ok: true,
        value: { total: 2, matched: 1, hasBody: true },
      });
    } finally {
      await ctx.cleanup();
    }
  });
});
