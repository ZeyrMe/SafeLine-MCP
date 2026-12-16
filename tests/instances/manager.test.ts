import { getEventListeners } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { InstanceManager } from "../../src/instances/manager.js";
import * as context from "../../src/observability/context.js";
import * as converter from "../../src/openapi/converter.js";
import type { CallOutcome, RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder } from "../../src/observability/record.js";
import type {
  InstanceConfig,
  NormalizedOperation,
  SafeLineClient,
} from "../../src/types/contracts.js";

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

const SWAGGER_RESPONSE = { status: 200, contentType: "application/json", text: SAMPLE_SWAGGER };
const CANCELLED_INITIALIZATION = {
  detail: {
    kind: "cancelled",
    source: "cancellation",
    stage: "selection",
    dispatch: "not-dispatched",
    instance: "default",
  },
};

function pendingDiscovery() {
  const response = Promise.withResolvers<typeof SWAGGER_RESPONSE>();
  const fetchText = vi.fn<SafeLineClient["fetchText"]>(() => response.promise);
  const request = vi.fn<SafeLineClient["request"]>();
  const close = vi.fn<SafeLineClient["close"]>(async () => {});
  const events: RuntimeEvent[] = [];
  const manager = new InstanceManager([makeConfig({ swaggerUrl: "/swagger/doc.json" })], {
    clientFactory: () => ({ fetchText, request, close }),
    recorder: new EventRecorder({ sinks: [(event) => events.push(event)] }),
  });
  function expectDiscoveries(...outcomes: (CallOutcome | "pending")[]) {
    const instanceId = manager.getObservabilityInstanceId("default");
    const starts = events.filter((event) => event.eventName === "discovery.start");
    expect(new Set(starts.map((start) => start.eventId)).size).toBe(outcomes.length);
    expect(events).toMatchObject(
      outcomes.flatMap((outcome, index) => {
        const start = { eventName: "discovery.start", instanceId };
        if (outcome === "pending") return [start];
        return [
          start,
          { eventName: "discovery.end", instanceId, parentId: starts[index]?.eventId, outcome },
        ];
      }),
    );
  }
  return { manager, response, fetchText, request, close, expectDiscoveries };
}

async function expectCancelled(operation: Promise<unknown>): Promise<void> {
  await expect(Promise.race([operation, nextTurn()])).rejects.toMatchObject(
    CANCELLED_INITIALIZATION,
  );
}

describe("InstanceManager initialization cancellation", () => {
  it.each(["first", "second"])("isolates cancellation of the %s caller", async (who) => {
    const { manager, response, fetchText, expectDiscoveries } = pendingDiscovery();
    const first = new AbortController();
    const second = new AbortController();
    const initial = manager.getSchemaDocument(undefined, first.signal);
    const joined = manager.getSchemaDocument(undefined, second.signal);
    const leaving = who === "first" ? initial : joined;
    const remaining = who === "first" ? joined : initial;
    const caller = who === "first" ? first : second;
    caller.abort();

    await expectCancelled(leaving);
    expectDiscoveries("pending");
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(fetchText.mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(manager.getStatuses()[0]).toMatchObject({
      status: "initializing",
      docsStatus: "pending",
    });

    response.resolve(SWAGGER_RESPONSE);
    await expect(remaining).resolves.toMatchObject({ instanceName: "default" });
    expectDiscoveries("success");
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(manager.getStatuses()[0]?.status).toBe("ready");
    expect(getEventListeners(first.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(second.signal, "abort")).toHaveLength(0);
    await manager.close();
  });

  it("abandons discovery when everyone leaves and ignores its late success during a retry", async () => {
    const { manager, response, fetchText, request, expectDiscoveries } = pendingDiscovery();
    const first = new AbortController();
    const second = new AbortController();
    const initial = manager.getSchemaDocument(undefined, first.signal);
    const joined = manager.executeRequest(
      undefined,
      { method: "GET", path: "/api/open/events" },
      second.signal,
    );
    const cancelled = Promise.allSettled([initial, joined]);
    second.abort();
    expect(fetchText.mock.calls[0]?.[1]?.aborted).toBe(false);
    first.abort();
    expect(fetchText.mock.calls[0]?.[1]?.aborted).toBe(true);
    expectDiscoveries("cancelled");

    const replacement = Promise.withResolvers<typeof SWAGGER_RESPONSE>();
    fetchText.mockReturnValueOnce(replacement.promise);
    const retry = manager.getSchemaDocument();
    expect(fetchText).toHaveBeenCalledTimes(2);
    await expect(Promise.race([cancelled, nextTurn()])).resolves.toMatchObject([
      { status: "rejected", reason: CANCELLED_INITIALIZATION },
      { status: "rejected", reason: CANCELLED_INITIALIZATION },
    ]);
    response.resolve(SWAGGER_RESPONSE);
    await nextTurn();
    expectDiscoveries("cancelled", "pending");
    expect(manager.getOperationSnapshots()[0]?.docsStatus).toBe("pending");
    const peer = manager.getSchemaDocument();
    expect(fetchText).toHaveBeenCalledTimes(2);
    replacement.resolve(SWAGGER_RESPONSE);
    await Promise.all([retry, peer]);
    expectDiscoveries("cancelled", "success");
    expect(request).not.toHaveBeenCalled();
    await manager.close();
  });

  it("never starts or joins discovery for a pre-aborted caller", async () => {
    const { manager, response, fetchText, expectDiscoveries } = pendingDiscovery();
    const signal = AbortSignal.abort();
    await expectCancelled(manager.getSearchContext(undefined, signal));
    await manager.initializeAll(signal);
    expect(fetchText).not.toHaveBeenCalled();
    expectDiscoveries();

    const startup = manager.initializeAll();
    await expectCancelled(manager.getSchemaDocument(undefined, signal));
    expect(fetchText.mock.calls[0]?.[1]?.aborted).toBe(false);
    response.resolve(SWAGGER_RESPONSE);
    await startup;
    expectDiscoveries("success");
    expect(manager.getStatuses()[0]?.status).toBe("ready");
    await manager.close();
  });

  it("releases all waiters on close and prevents late publication", async () => {
    const { manager, response, fetchText, close, expectDiscoveries } = pendingDiscovery();
    const caller = new AbortController();
    const startup = manager.initializeAll();
    const search = manager.getSearchContext(undefined, caller.signal);
    const settled = Promise.allSettled([startup, search]);
    await Promise.all([manager.close(), manager.close()]);
    expectDiscoveries("cancelled");
    await expect(Promise.race([settled, nextTurn()])).resolves.toMatchObject([
      { status: "fulfilled" },
      { status: "rejected", reason: CANCELLED_INITIALIZATION },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fetchText.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    response.resolve(SWAGGER_RESPONSE);
    await nextTurn();
    expectDiscoveries("cancelled");
    expect(manager.getOperationSnapshots()[0]).toMatchObject({
      docsStatus: "pending",
      operations: undefined,
    });
    await expect(manager.getSchemaDocument()).rejects.toThrow(/closed/);
  });

  it("preserves the last failure across a cancelled retry and ignores late failure after recovery", async () => {
    const { manager, response, fetchText, expectDiscoveries } = pendingDiscovery();
    const caller = new AbortController();
    fetchText.mockRejectedValueOnce(new Error("temporary failure"));
    await expect(manager.getSchemaDocument(undefined, caller.signal)).rejects.toThrow(
      /temporary failure/,
    );
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    const previous = manager.getStatuses();
    const retry = manager.getSchemaDocument(undefined, caller.signal);
    caller.abort();
    await expectCancelled(retry);
    expectDiscoveries("failure", "cancelled");
    expect(manager.getStatuses()).toEqual(previous);

    fetchText.mockResolvedValueOnce(SWAGGER_RESPONSE);
    await manager.getSchemaDocument();
    response.reject(new Error("late failure"));
    await nextTurn();
    expectDiscoveries("failure", "cancelled", "success");
    expect(manager.getStatuses()[0]?.status).toBe("ready");
    expect(fetchText).toHaveBeenCalledTimes(3);
    await manager.close();
  });
});

function diagnosticManager(configs: InstanceConfig[]) {
  const fetchText = vi.fn<SafeLineClient["fetchText"]>(async () => ({
    status: 200,
    contentType: "application/json",
    text: SAMPLE_SWAGGER,
  }));
  const request = vi.fn<SafeLineClient["request"]>();
  const manager = new InstanceManager(configs, {
    clientFactory: () => ({ fetchText, request, async close() {} }),
  });
  return { manager, fetchText, request };
}

describe("passive diagnostic authority", () => {
  it("keeps failed discovery inspectable without starting or retrying it", async () => {
    const { manager, fetchText, request } = diagnosticManager([
      makeConfig({
        swaggerUrl: "/swagger/doc.json",
        ssh: { username: "user", host: "ssh.example.com", port: 22 },
      }),
    ]);
    const initial = manager.getDiagnosticAuthority("default");
    expect(initial).toEqual({
      instanceId: manager.getObservabilityInstanceId("default"),
      status: "initializing",
      transport: "ssh",
      operations: new Map(),
    });
    expect(manager.getDiagnosticAuthority("unknown")).toBeUndefined();
    expect(fetchText).not.toHaveBeenCalled();
    fetchText.mockRejectedValueOnce(new Error("discovery unavailable"));
    await manager.initializeAll();
    expect(manager.getDiagnosticAuthority("default")).toEqual({ ...initial, status: "error" });
    expect(manager.getChainAuthorities()).toEqual([]);
    await manager.close();
    expect(manager.getDiagnosticAuthority("default")).toBeUndefined();
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("shares current permission and collision filtering with chain reads for the selected instance", async () => {
    const { manager, fetchText, request } = diagnosticManager([
      makeConfig({ name: "reader" }),
      makeConfig({ name: "writer", permission: "full" }),
    ]);
    await manager.initializeAll();
    const chains = manager.getChainAuthorities();
    const hash = vi.spyOn(context, "operationKeyHash");
    try {
      const reader = manager.getDiagnosticAuthority("reader");
      expect(manager.getCallInstanceId({ instance: " reader " })).toBe(reader?.instanceId);
      expect(hash).toHaveBeenCalledTimes(2);
      expect(reader).toEqual({
        instanceId: chains[0]?.instanceId,
        status: "ready",
        transport: "direct",
        operations: chains[0]?.operations,
      });
      const writer = manager.getDiagnosticAuthority("writer");
      expect(writer?.operations).toEqual(chains[1]?.operations);
      const writeKey = context.operationKeyHash("POST /api/open/site");
      expect(reader?.operations.has(writeKey)).toBe(false);
      expect(writer?.operations.get(writeKey)).toEqual({ method: "POST", path: "/api/open/site" });
      expect(writer?.operations.has(context.operationKeyHash("GET /api/open/auth/token"))).toBe(
        false,
      );
      hash.mockReturnValue("0000000000000000");
      expect(manager.getDiagnosticAuthority("reader")?.operations.size).toBe(0);
      expect(manager.getChainAuthorities()[0]?.operations.size).toBe(0);
      expect(fetchText).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalled();
    } finally {
      hash.mockRestore();
      await manager.close();
    }
  });

  it("admits 64 configured instances and fails closed above that bound", async () => {
    const configs = Array.from({ length: 65 }, (_, index) => makeConfig({ name: `waf-${index}` }));
    const atLimit = diagnosticManager(configs.slice(0, 64));
    const beyond = diagnosticManager(configs);
    expect(atLimit.manager.getDiagnosticAuthority("waf-0")?.status).toBe("initializing");
    expect(beyond.manager.getDiagnosticAuthority("waf-0")).toBeUndefined();
    for (const { manager, fetchText, request } of [atLimit, beyond]) {
      expect(fetchText).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      await manager.close();
    }
  });

  it("counts all index entries against 16,384 without walking another instance's descriptors", async () => {
    const { manager, fetchText, request } = diagnosticManager([
      makeConfig({ name: "other" }),
      makeConfig({ name: "selected" }),
    ]);
    const byKey = new Map<string, NormalizedOperation>();
    const size = vi.spyOn(byKey, "size", "get").mockReturnValue(16381);
    const walk = vi.spyOn(byKey, "values");
    const build = vi.spyOn(converter, "buildOpenApiIndex").mockResolvedValueOnce({
      basePath: "/api",
      totalDiscovered: byKey.size,
      operations: [],
      byKey,
    });
    try {
      await manager.getSchemaDocument("other");
      await manager.getSchemaDocument("selected");
      expect(manager.getDiagnosticAuthority("selected")?.operations.size).toBe(2);
      size.mockReturnValue(16382);
      expect(manager.getDiagnosticAuthority("selected")).toBeUndefined();
      expect(manager.getChainAuthorities()).toEqual([]);
      expect(walk).not.toHaveBeenCalled();
      expect(fetchText).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalled();
    } finally {
      build.mockRestore();
      walk.mockRestore();
      size.mockRestore();
      await manager.close();
    }
  });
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
