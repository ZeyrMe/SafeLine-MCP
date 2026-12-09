import { describe, expect, it, vi } from "vitest";
import { InstanceManager } from "../../src/instances/manager.js";
import type { InstanceConfig, SafeLineClient } from "../../src/types/contracts.js";

function makeConfig(overrides: Partial<InstanceConfig> = {}): InstanceConfig {
  return {
    name: "default",
    url: "https://waf.example.com:9443/",
    origin: "https://waf.example.com:9443",
    tokenEnv: "SAFELINE_TOKEN",
    token: "super-secret-token-xyz",
    permission: "readonly",
    insecure: false,
    ...overrides,
  };
}

const SAMPLE_SWAGGER = JSON.stringify({
  swagger: "2.0",
  info: { title: "SafeLine", version: "9.4.7" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "List events",
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/site": {
      post: {
        summary: "Create site",
        parameters: [
          {
            in: "body",
            name: "req",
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
    "/open/site/{id}/static": {
      get: {
        summary: "Static files",
        parameters: [
          { in: "path", name: "id", required: true, type: "integer" },
          { in: "query", name: "path", required: true, type: "string" },
        ],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/auth/token": {
      get: {
        summary: "Get token",
        responses: { 200: { description: "OK" } },
      },
    },
  },
});

describe("InstanceManager", () => {
  it("initializes multiple instances in parallel and isolates single-instance failure", async () => {
    const manager = new InstanceManager(
      [
        makeConfig({ name: "healthy", permission: "readonly" }),
        makeConfig({ name: "broken", token: "broken-secret-abc", permission: "full" }),
      ],
      {
        clientFactory: (config) => ({
          async fetchText(path) {
            if (config.name === "broken") {
              throw new Error(`connect failed using ${config.token}`);
            }
            if (path === "/swagger/doc.json") {
              return { status: 200, contentType: "application/json", text: SAMPLE_SWAGGER };
            }
            return { status: 404, contentType: "text/plain", text: "" };
          },
          async request() {
            throw new Error("unused");
          },
          async close() {},
        }),
      },
    );

    await manager.initializeAll();
    const statuses = manager.getStatuses();
    expect(statuses).toHaveLength(2);
    expect(statuses[0]).toEqual({
      name: "healthy",
      status: "ready",
      permission: "readonly",
      docsStatus: "loaded",
      availableOperations: 2,
    });
    expect(statuses[1]).toMatchObject({
      name: "broken",
      status: "error",
      permission: "full",
      docsStatus: "error",
      availableOperations: 0,
    });
    expect(statuses[1]?.error).not.toContain("broken-secret-abc");
    expect(statuses[1]?.error).toContain("[REDACTED]");

    // Single healthy instance still serves schema while multi-instance requires explicit name
    await expect(manager.getSchemaDocument()).rejects.toThrow(/required/);
    const { schemaDocument } = await manager.getSchemaDocument("healthy");
    expect(schemaDocument.operations.map((o) => o.path)).toEqual([
      "/api/open/events",
      "/api/open/site/{id}/static",
    ]);

    await manager.close();
  });

  it("recovers a previously failed instance on subsequent call and coalesces concurrent init", async () => {
    let docAttempts = 0;
    const manager = new InstanceManager([makeConfig({ name: "single" })], {
      clientFactory: () => ({
        async fetchText(path) {
          if (path === "/swagger/doc.json") {
            docAttempts += 1;
            if (docAttempts === 1) {
              throw new Error("temporary failure");
            }
            return { status: 200, contentType: "application/json", text: SAMPLE_SWAGGER };
          }
          return { status: 404, contentType: "text/plain", text: "" };
        },
        async request() {
          return {
            status: 200,
            headers: {},
            data: { items: [] },
            rawBytes: 12,
            contentType: "application/json",
          };
        },
        async close() {},
      }),
    });

    await manager.initializeAll();
    expect(manager.getStatuses()[0]?.status).toBe("error");

    const [a, b] = await Promise.all([manager.getSchemaDocument(), manager.getSchemaDocument()]);
    expect(a.instanceName).toBe("single");
    expect(b.instanceName).toBe("single");
    expect(docAttempts).toBe(2);
    expect(manager.getStatuses()[0]?.status).toBe("ready");

    await manager.close();
  });

  it("enforces permissions, redacts response fields, and never retries writes", async () => {
    const requestSpy = vi.fn<SafeLineClient["request"]>(async (req) => {
      if (req.path === "/api/open/site/7/static") {
        return {
          status: 200,
          headers: {},
          data: { data: [{ name: "index.html", content: "SECRET_STATIC_CONTENT" }] },
          rawBytes: 64,
          contentType: "application/json",
        };
      }
      return {
        status: 200,
        headers: {},
        data: { id: 1 },
        rawBytes: 10,
        contentType: "application/json",
      };
    });

    const roManager = new InstanceManager([makeConfig({ name: "ro", permission: "readonly" })], {
      clientFactory: () => ({
        async fetchText() {
          return { status: 200, contentType: "application/json", text: SAMPLE_SWAGGER };
        },
        request: requestSpy,
        async close() {},
      }),
    });
    await roManager.initializeAll();

    // Readonly allows GET /api/open/site/{id}/static and redacts content field
    const staticRes = await roManager.executeRequest(undefined, {
      method: "GET",
      path: "/api/open/site/7/static",
      query: { path: "/" },
    });
    expect(staticRes.data).toEqual({
      data: [{ name: "index.html", content: "[REDACTED]" }],
    });
    expect(requestSpy.mock.calls[0]?.[0].allowRetry).toBe(true);

    // Readonly rejects full write operation
    await expect(
      roManager.executeRequest(undefined, {
        method: "POST",
        path: "/api/open/site",
        body: { name: "app" },
      }),
    ).rejects.toThrow(/requires full permission/);

    await roManager.close();

    // Full mode allows POST /api/open/site with allowRetry: false
    const fullManager = new InstanceManager([makeConfig({ name: "rw", permission: "full" })], {
      clientFactory: () => ({
        async fetchText() {
          return { status: 200, contentType: "application/json", text: SAMPLE_SWAGGER };
        },
        request: requestSpy,
        async close() {},
      }),
    });
    await fullManager.initializeAll();

    const postRes = await fullManager.executeRequest(undefined, {
      method: "POST",
      path: "/api/open/site",
      body: { name: "app" },
    });
    expect(postRes.data).toEqual({ id: 1 });
    expect(requestSpy.mock.calls[1]?.[0].allowRetry).toBe(false);

    await fullManager.close();
  });

  it("handles constructor validation, aborted/failed requests, and post-close calls cleanly", async () => {
    expect(() => new InstanceManager([])).toThrow(/At least one/);
    expect(
      () => new InstanceManager([makeConfig({ name: "dup" }), makeConfig({ name: "dup" })]),
    ).toThrow(/Duplicate/);

    const manager = new InstanceManager(
      [
        makeConfig({
          name: "alpha",
          token: "alpha-secret-token",
          ssh: { username: "u", host: "h", port: 22, keyPath: "/tmp/secret-key" },
        }),
      ],
      {
        clientFactory: () => ({
          async fetchText() {
            return { status: 200, contentType: "application/json", text: SAMPLE_SWAGGER };
          },
          async request() {
            throw new Error("boom with alpha-secret-token and /tmp/secret-key");
          },
          async close() {},
        }),
      },
    );

    await manager.initializeAll();
    expect(manager.getSecretsForInstance("alpha")).toContain("alpha-secret-token");
    expect(manager.getSecretsForInstance("missing")).toContain("alpha-secret-token");
    expect(() => manager.resolveInstanceName("   ")).toThrow(/must not be empty/);
    expect(() => manager.resolveInstanceName("nope")).toThrow(/Unknown instance/);

    const ac = new AbortController();
    ac.abort();
    await expect(
      manager.executeRequest("alpha", { method: "GET", path: "/api/open/events" }, ac.signal),
    ).rejects.toThrow(/aborted/i);

    const err = await manager
      .executeRequest("alpha", { method: "GET", path: "/api/open/events" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("alpha-secret-token");
    expect((err as Error).message).not.toContain("/tmp/secret-key");

    await manager.close();
    await manager.close();
    await expect(manager.getSchemaDocument("alpha")).rejects.toThrow(/closed/);
  });

  it("scrubs configured instance secrets echoed inside upstream response data before returning", async () => {
    const token = "echoed-live-api-token-999";
    const manager = new InstanceManager([makeConfig({ name: "prod", token })], {
      clientFactory: () => ({
        async fetchText() {
          return { status: 200, contentType: "application/json", text: SAMPLE_SWAGGER };
        },
        async request() {
          return {
            status: 200,
            headers: {},
            data: {
              data: [
                { id: 1, debug: `upstream echoed ${token} here` },
                { id: 2, nested: { list: [token, "safe"] } },
              ],
            },
            rawBytes: 120,
            contentType: "application/json",
          };
        },
        async close() {},
      }),
    });
    await manager.initializeAll();

    const res = await manager.executeRequest("prod", { method: "GET", path: "/api/open/events" });
    const serialized = JSON.stringify(res.data);
    expect(serialized).not.toContain(token);
    expect(serialized).toContain("[REDACTED]");
    await manager.close();
  });

  it("derives catalog, operation, schemaDocument, and stderr warnings from one authoritative index", async () => {
    const partialSwagger = JSON.stringify({
      swagger: "2.0",
      info: { title: "SafeLine", version: "9.4.7" },
      basePath: "/api",
      paths: {
        "/open/events": {
          get: { summary: "List events", responses: { 200: { description: "OK" } } },
        },
        "/open/site": {
          get: {
            summary: "Broken operation skipped in isolation",
            responses: { 200: { description: "OK", schema: { $ref: "#/definitions/Missing" } } },
          },
          post: {
            summary: "Create site",
            responses: { 200: { description: "OK" } },
          },
        },
      },
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const roManager = new InstanceManager([makeConfig({ name: "ro", permission: "readonly" })], {
      clientFactory: () => ({
        async fetchText(path) {
          if (path === "/swagger/doc.json") {
            return { status: 200, contentType: "application/json", text: partialSwagger };
          }
          return { status: 404, contentType: "text/plain", text: "" };
        },
        async request() {
          return {
            status: 200,
            headers: {},
            data: { ok: true },
            wireBytes: 24,
            rawBytes: 64,
            contentType: "application/json",
          };
        },
        async close() {},
      }),
    });

    try {
      await roManager.initializeAll();
      expect(roManager.getStatuses()[0]?.availableOperations).toBe(1);
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining("Skipped operation GET /api/open/site"),
      );

      const context = await roManager.getSearchContext("ro");
      expect(context.catalog().totalOperations).toBe(1);
      expect(context.catalog().operations.map((o) => `${o.method} ${o.path}`)).toEqual([
        "GET /api/open/events",
      ]);
      expect(context.operation("GET", "/api/open/events")?.path).toBe("/api/open/events");
      expect(context.operation("POST", "/api/open/site")).toBeNull();

      const execRes = await roManager.executeRequest("ro", {
        method: "GET",
        path: "/api/open/events",
      });
      expect(execRes.wireBytes).toBe(24);
      expect(execRes.rawBytes).toBe(64);
    } finally {
      stderrSpy.mockRestore();
      await roManager.close();
    }
  });

  it("redacts credential patterns in Swagger x-s2o warnings emitted to stderr", async () => {
    const noisySwagger = JSON.stringify({
      swagger: "2.0",
      info: { title: "SafeLine", version: "9.4.7" },
      basePath: "/api",
      "x-s2o-warning-test": "failed near password=super_secret_pw api_key=key_live_123",
      paths: {
        "/open/events": {
          get: { summary: "List events", responses: { 200: { description: "OK" } } },
        },
      },
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const manager = new InstanceManager([makeConfig({ name: "ro", permission: "readonly" })], {
      clientFactory: () => ({
        async fetchText(path) {
          if (path === "/swagger/doc.json") {
            return { status: 200, contentType: "application/json", text: noisySwagger };
          }
          return { status: 404, contentType: "text/plain", text: "" };
        },
        async request() {
          throw new Error("unused");
        },
        async close() {},
      }),
    });

    try {
      await manager.initializeAll();
      const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stderrText).toContain("password=[REDACTED]");
      expect(stderrText).toContain("api_key=[REDACTED]");
      expect(stderrText).not.toContain("super_secret_pw");
      expect(stderrText).not.toContain("key_live_123");
    } finally {
      stderrSpy.mockRestore();
      await manager.close();
    }
  });
});
