import { describe, expect, it, vi } from "vitest";
import { InstanceManager } from "../../src/instances/manager.js";
import {
  buildOpenApiIndex,
  getApiOperation,
  getVisibleOperations,
  toApiCatalog,
  toSanitizedSchemaDocument,
} from "../../src/openapi/converter.js";
import { resolveWhitelistTier } from "../../src/security/whitelist.js";
import type {
  HttpMethod,
  InstanceConfig,
  PermissionLevel,
  SafeLineClient,
} from "../../src/types/contracts.js";

type SwaggerOperation = Record<string, unknown>;
type SwaggerPaths = Record<string, Record<string, SwaggerOperation>>;

const OK_RESPONSE = { 200: { description: "OK" } };

function operation(summary: string, extra: SwaggerOperation = {}): SwaggerOperation {
  return { summary, responses: OK_RESPONSE, ...extra };
}

function swaggerDocument(paths: SwaggerPaths, version: string): string {
  return JSON.stringify({
    swagger: "2.0",
    info: { title: "SafeLine WAF Synthetic", version },
    basePath: "/api",
    paths,
  });
}

/** Operations only older SafeLine documents expose (issue #6). */
const LEGACY_PATHS: SwaggerPaths = {
  "/stat/basic/access": { get: operation("Legacy basic access statistics") },
  "/stat/basic/attack": { get: operation("Legacy basic attack statistics") },
  "/business/audit_log": { get: operation("Legacy audit log listing") },
  "/commercial/block_page": { get: operation("Legacy block page content") },
  "/open/dashboard/intercepts": { get: operation("Legacy dashboard intercepts") },
  "/alarm/test": { post: operation("Legacy alarm test probe") },
  "/commercial/skynet/rule": { put: operation("Legacy skynet rule update") },
  "/open/acl/relieve": { put: operation("Legacy rate-limit relieve") },
  "/alarm": { get: operation("Legacy alarm config"), put: operation("Legacy alarm update") },
  "/mcp": { get: operation("Legacy MCP config"), post: operation("Legacy MCP update") },
  "/api/commercial/dashboard/token": {
    post: operation("Legacy doubled-prefix dashboard token"),
  },
  "/open/system/network_proxy": { put: operation("Legacy network proxy update") },
};

/** Operations only the current SafeLine document exposes. */
const CURRENT_PATHS: SwaggerPaths = {
  "/open/events": { get: operation("List attack events") },
  "/stat/advance/access": { get: operation("Advanced access statistics") },
  "/open/audit_log": { get: operation("Audit log listing") },
  "/open/block_page": { get: operation("Block page content") },
  "/commercial/alarm": { get: operation("Alarm config"), put: operation("Alarm update") },
  "/commercial/alarm/test": { post: operation("Alarm test probe") },
  "/open/skynet/rule": { put: operation("Skynet rule update") },
  "/acl/relieve": { put: operation("Rate-limit relieve") },
  "/open/mcp": { get: operation("MCP config"), post: operation("MCP update") },
  "/commercial/dashboard/token": { post: operation("Dashboard token") },
  "/open/system/network_proxy": {
    get: operation("Network proxy read"),
    post: operation("Network proxy update"),
  },
  "/open/site": { post: operation("Create site") },
};

const LEGACY_ONLY_SWAGGER = swaggerDocument(LEGACY_PATHS, "9.1.0-lts");
const CURRENT_ONLY_SWAGGER = swaggerDocument(CURRENT_PATHS, "9.4.7");
const MIXED_SWAGGER = swaggerDocument({ ...CURRENT_PATHS, ...LEGACY_PATHS }, "9.3.4");

function makeConfig(overrides: Partial<InstanceConfig> = {}): InstanceConfig {
  return {
    name: "default",
    url: "https://waf.example.com:9443/",
    origin: "https://waf.example.com:9443",
    tokenEnv: "SAFELINE_TOKEN",
    token: "{{SECRET_legacy_token}}",
    permission: "readonly",
    insecure: false,
    ...overrides,
  };
}

function makeManager(
  documents: Readonly<Record<string, string>>,
  permission: PermissionLevel = "readonly",
  requestSpy?: SafeLineClient["request"],
): InstanceManager {
  const configs = Object.keys(documents).map((name) => makeConfig({ name, permission }));
  return new InstanceManager(configs, {
    clientFactory: (config) => ({
      async fetchText(path) {
        if (path === "/swagger/doc.json") {
          const text = documents[config.name];
          if (text === undefined) {
            return { status: 404, contentType: "text/plain", text: "" };
          }
          return { status: 200, contentType: "application/json", text };
        }
        return { status: 404, contentType: "text/plain", text: "" };
      },
      request:
        requestSpy ??
        (async () => {
          throw new Error("unexpected upstream request");
        }),
      async close() {},
    }),
  });
}

async function indexFor(document: string): Promise<Awaited<ReturnType<typeof buildOpenApiIndex>>> {
  return await buildOpenApiIndex(JSON.parse(document) as Record<string, unknown>, {
    resolveTier: resolveWhitelistTier,
  });
}

function operationKeys(
  operations: readonly { readonly method: string; readonly path: string }[],
): readonly string[] {
  return operations.map((entry) => `${entry.method} ${entry.path}`).sort();
}

describe("legacy SafeLine API compatibility", () => {
  it("exposes only audited legacy operations from a legacy-only document", async () => {
    const index = await indexFor(LEGACY_ONLY_SWAGGER);
    const visible = operationKeys(getVisibleOperations(index, "full"));

    expect(visible).toEqual([
      "GET /api/business/audit_log",
      "GET /api/commercial/block_page",
      "GET /api/open/dashboard/intercepts",
      "GET /api/stat/basic/access",
      "GET /api/stat/basic/attack",
      "POST /api/alarm/test",
      "PUT /api/commercial/skynet/rule",
      "PUT /api/open/acl/relieve",
    ]);
    expect(index.totalDiscovered).toBe(14);
    expect(index.skippedOperations).toBe(0);
  });

  it("never surfaces denied legacy operations from a legacy-only document", async () => {
    const index = await indexFor(LEGACY_ONLY_SWAGGER);
    const deniedLegacy: readonly string[] = [
      "GET /api/alarm",
      "PUT /api/alarm",
      "GET /api/mcp",
      "POST /api/mcp",
      "POST /api/api/commercial/dashboard/token",
      "PUT /api/open/system/network_proxy",
    ];

    for (const permission of ["readonly", "full"] as const) {
      const visible = operationKeys(getVisibleOperations(index, permission));
      for (const key of deniedLegacy) {
        expect(visible, `${key} must stay hidden (${permission})`).not.toContain(key);
      }
      expect(toApiCatalog("legacy", permission, index).operations).toHaveLength(
        permission === "full" ? 8 : 5,
      );
      for (const key of deniedLegacy) {
        const [method, path] = key.split(" ") as [HttpMethod, string];
        expect(getApiOperation(permission, index, method, path)).toBeNull();
      }
    }
  });

  it("exposes only current operations from a current-only document", async () => {
    const index = await indexFor(CURRENT_ONLY_SWAGGER);
    const visible = operationKeys(getVisibleOperations(index, "full"));

    expect(visible).toEqual([
      "GET /api/open/audit_log",
      "GET /api/open/block_page",
      "GET /api/open/events",
      "GET /api/stat/advance/access",
      "POST /api/commercial/alarm/test",
      "POST /api/open/site",
      "PUT /api/acl/relieve",
      "PUT /api/open/skynet/rule",
    ]);
    for (const key of visible) {
      expect(key).not.toContain("/api/stat/basic/");
      expect(key).not.toContain("/api/open/dashboard/");
      expect(key).not.toContain("/api/business/audit_log");
    }
  });

  it("keeps legacy and current operations side by side in a mixed document", async () => {
    const index = await indexFor(MIXED_SWAGGER);
    const visible = operationKeys(getVisibleOperations(index, "full"));

    expect(visible).toContain("GET /api/stat/basic/access");
    expect(visible).toContain("GET /api/stat/advance/access");
    expect(visible).toContain("GET /api/business/audit_log");
    expect(visible).toContain("GET /api/open/audit_log");
    expect(visible).toContain("PUT /api/open/acl/relieve");
    expect(visible).toContain("PUT /api/acl/relieve");
    expect(visible).toContain("POST /api/alarm/test");
    expect(visible).toContain("POST /api/commercial/alarm/test");
    expect(visible).toContain("PUT /api/commercial/skynet/rule");
    expect(visible).toContain("PUT /api/open/skynet/rule");
    expect(visible).not.toContain("POST /api/api/commercial/dashboard/token");
    expect(visible).not.toContain("GET /api/alarm");
    expect(visible).not.toContain("GET /api/mcp");
  });

  it("does not widen readonly instances when a mixed document is indexed", async () => {
    const index = await indexFor(MIXED_SWAGGER);
    const readonlyKeys = operationKeys(getVisibleOperations(index, "readonly"));
    const fullKeys = operationKeys(getVisibleOperations(index, "full"));

    expect(readonlyKeys).not.toContain("POST /api/alarm/test");
    expect(readonlyKeys).not.toContain("PUT /api/commercial/skynet/rule");
    expect(readonlyKeys).not.toContain("PUT /api/open/acl/relieve");
    expect(readonlyKeys).not.toContain("POST /api/open/site");
    expect(fullKeys).toContain("POST /api/alarm/test");
    expect(fullKeys).toContain("PUT /api/commercial/skynet/rule");
    expect(fullKeys).toContain("PUT /api/open/acl/relieve");
    expect(fullKeys).toContain("POST /api/open/site");

    for (const key of readonlyKeys) {
      const [method, path] = key.split(" ") as [HttpMethod, string];
      expect(resolveWhitelistTier(method, path)).toMatchObject({ allowed: true, tier: "readonly" });
      expect(getApiOperation("full", index, method, path)).not.toBeNull();
    }
  });

  it("drops unknown and denied operations from every derived surface", async () => {
    const paths: SwaggerPaths = {
      ...LEGACY_PATHS,
      "/open/unknown_endpoint": { get: operation("Unknown endpoint") },
      "/stat/basic/unknown": { get: operation("Unknown statistics") },
      "/alarm/test": { post: operation("Legacy alarm test probe"), get: operation("Unknown GET") },
    };
    const index = await indexFor(swaggerDocument(paths, "9.1.0-lts"));

    for (const permission of ["readonly", "full"] as const) {
      const keys = operationKeys(getVisibleOperations(index, permission));
      expect(keys).not.toContain("GET /api/open/unknown_endpoint");
      expect(keys).not.toContain("GET /api/stat/basic/unknown");
      expect(keys).not.toContain("GET /api/alarm/test");

      const catalog = toApiCatalog("legacy", permission, index);
      const schema = toSanitizedSchemaDocument("legacy", permission, index);
      expect(operationKeys(catalog.operations)).toEqual(keys);
      expect(operationKeys(schema.operations)).toEqual(keys);
      expect(catalog.totalOperations).toBe(keys.length);
      expect(schema.totalOperations).toBe(keys.length);
      expect(getApiOperation(permission, index, "GET", "/api/open/unknown_endpoint")).toBeNull();
      expect(getApiOperation(permission, index, "GET", "/api/stat/basic/unknown")).toBeNull();
      expect(getApiOperation(permission, index, "GET", "/api/alarm/test")).toBeNull();
    }
  });

  it("isolates per-instance indexes across mixed SafeLine versions", async () => {
    const manager = makeManager({
      legacy: LEGACY_ONLY_SWAGGER,
      current: CURRENT_ONLY_SWAGGER,
      mixed: MIXED_SWAGGER,
    });

    try {
      await manager.initializeAll();
      expect(manager.getStatuses().map((status) => status.availableOperations)).toEqual([5, 4, 9]);

      const legacy = await manager.getSearchContext("legacy");
      const current = await manager.getSearchContext("current");
      const mixed = await manager.getSearchContext("mixed");

      expect(
        legacy
          .catalog()
          .operations.map((entry) => entry.path)
          .sort(),
      ).toEqual([
        "/api/business/audit_log",
        "/api/commercial/block_page",
        "/api/open/dashboard/intercepts",
        "/api/stat/basic/access",
        "/api/stat/basic/attack",
      ]);
      expect(
        current
          .catalog()
          .operations.map((entry) => entry.path)
          .sort(),
      ).toEqual([
        "/api/open/audit_log",
        "/api/open/block_page",
        "/api/open/events",
        "/api/stat/advance/access",
      ]);
      expect(mixed.catalog().totalOperations).toBe(9);
      expect(mixed.catalog({ path: "/api/stat/basic/" }).matchedOperations).toBe(2);
      expect(mixed.catalog({ path: "/api/stat/advance/" }).matchedOperations).toBe(1);

      expect(legacy.operation("GET", "/api/stat/basic/access")?.tier).toBe("readonly");
      expect(current.operation("GET", "/api/stat/basic/access")).toBeNull();
      expect(current.operation("GET", "/api/stat/advance/access")?.tier).toBe("readonly");
      expect(legacy.operation("GET", "/api/stat/advance/access")).toBeNull();
      expect(legacy.operation("POST", "/api/alarm/test")).toBeNull();
      expect(legacy.operation("GET", "/api/alarm")).toBeNull();
    } finally {
      await manager.close();
    }
  });

  it("enforces the same authorization policy in catalog, schema, operation, and execute", async () => {
    const requestSpy = vi.fn<SafeLineClient["request"]>(async () => ({
      status: 200,
      headers: {},
      data: { data: { ok: true } },
      rawBytes: 16,
      contentType: "application/json",
    }));
    const readonlyManager = makeManager({ legacy: LEGACY_ONLY_SWAGGER }, "readonly", requestSpy);
    const fullManager = makeManager({ legacy: LEGACY_ONLY_SWAGGER }, "full", requestSpy);

    try {
      await readonlyManager.initializeAll();
      await fullManager.initializeAll();

      const readonlyContext = await readonlyManager.getSearchContext("legacy");
      const fullContext = await fullManager.getSearchContext("legacy");

      // Readonly: legacy read operations are visible and executable.
      expect(readonlyContext.catalog({ tier: "full" }).matchedOperations).toBe(0);
      expect(readonlyContext.operation("GET", "/api/stat/basic/access")).not.toBeNull();
      const readResult = await readonlyManager.executeRequest("legacy", {
        method: "GET",
        path: "/api/stat/basic/access",
      });
      expect(readResult.data).toEqual({ data: { ok: true } });

      // Readonly: legacy full mutations stay invisible and rejected.
      const legacyFull = [
        "POST /api/alarm/test",
        "PUT /api/commercial/skynet/rule",
        "PUT /api/open/acl/relieve",
      ] as const;
      for (const key of legacyFull) {
        const [method, path] = key.split(" ") as [HttpMethod, string];
        expect(readonlyContext.operation(method, path)).toBeNull();
        expect(
          readonlyContext
            .catalog()
            .operations.some((entry) => entry.method === method && entry.path === path),
        ).toBe(false);
        await expect(readonlyManager.executeRequest("legacy", { method, path })).rejects.toThrow(
          /requires full permission/,
        );
      }

      // Full: legacy mutations become visible and executable.
      expect(fullContext.catalog({ tier: "full" }).matchedOperations).toBe(3);
      for (const key of legacyFull) {
        const [method, path] = key.split(" ") as [HttpMethod, string];
        expect(fullContext.operation(method, path)?.tier).toBe("full");
        await expect(fullManager.executeRequest("legacy", { method, path })).resolves.toMatchObject(
          {
            data: { data: { ok: true } },
          },
        );
      }

      // Denied legacy endpoints and unknown paths are rejected in both modes.
      const rejected: readonly [HttpMethod, string][] = [
        ["GET", "/api/alarm"],
        ["PUT", "/api/alarm"],
        ["GET", "/api/mcp"],
        ["POST", "/api/mcp"],
        ["POST", "/api/api/commercial/dashboard/token"],
        ["PUT", "/api/open/system/network_proxy"],
        ["GET", "/api/stat/basic/unknown"],
      ];
      for (const manager of [readonlyManager, fullManager]) {
        const context = await manager.getSearchContext("legacy");
        for (const [method, path] of rejected) {
          expect(context.operation(method, path)).toBeNull();
          await expect(manager.executeRequest("legacy", { method, path })).rejects.toThrow(
            /No operation matches|is not allowed/,
          );
        }
      }

      // The doubled-prefix historical path is never rewritten into a callable one.
      await expect(
        fullManager.executeRequest("legacy", {
          method: "POST",
          path: "/api/commercial/dashboard/token",
        }),
      ).rejects.toThrow(/No operation matches/);
    } finally {
      await readonlyManager.close();
      await fullManager.close();
    }
  });
});
