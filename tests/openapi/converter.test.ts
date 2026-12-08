import { describe, expect, it } from "vitest";
import {
  buildOpenApiIndex,
  normalizeApiPath,
  toSanitizedSchemaDocument,
  type BuildOpenApiIndexOptions,
} from "../../src/openapi/converter.js";
import type { HttpMethod, NormalizedOperation, OpenApiIndex } from "../../src/types/contracts.js";

const allowAll: BuildOpenApiIndexOptions = {
  resolveTier: () => ({ allowed: true, tier: "readonly", category: "test" }),
};

function requireOperation(
  index: OpenApiIndex,
  method: HttpMethod,
  path: string,
): NormalizedOperation {
  const operation = index.byKey.get(`${method} ${path}`);
  if (operation === undefined) {
    throw new Error(`Missing operation ${method} ${path}`);
  }
  return operation;
}

function syntheticSwaggerDocument(): Record<string, unknown> {
  return {
    swagger: "2.0",
    info: { title: "Synthetic API", version: "1.0.0" },
    basePath: "/api",
    consumes: ["application/json"],
    produces: ["application/json"],
    paths: {
      "/open/site/:id": {
        parameters: [{ name: "id", in: "path", required: false, type: "string" }],
        get: {
          summary: "Get site\u0000",
          description: "First line\u001B\nSecond line",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              type: "string",
              description: "Site identifier",
            },
            { name: "page", in: "query", type: "integer" },
            { name: "X-Trace", in: "header", type: "string" },
          ],
          responses: {
            "200": {
              description: "ok",
              schema: { $ref: "#/definitions/Site" },
            },
            default: {
              description: "error",
              schema: { $ref: "#/definitions/ApiError" },
            },
          },
        },
      },
      "/open/site": {
        post: {
          parameters: [
            {
              name: "payload",
              in: "body",
              required: true,
              schema: { $ref: "#/definitions/Site" },
            },
          ],
          responses: {
            "200": {
              description: "ok",
              schema: { $ref: "#/definitions/Site" },
            },
          },
        },
      },
      "/upload": {
        post: {
          consumes: ["multipart/form-data"],
          parameters: [
            { name: "file", in: "formData", required: true, type: "file" },
            { name: "label", in: "formData", type: "string" },
          ],
          responses: {
            "200": { description: "ok" },
          },
        },
      },
      "/problems": {
        get: {
          responses: {
            default: {
              description: "error",
              schema: { $ref: "#/definitions/ApiError" },
            },
          },
        },
      },
    },
    definitions: {
      Site: {
        type: "object",
        properties: {
          id: { type: "string" },
          child: { $ref: "#/definitions/Site" },
          owner: { $ref: "#/definitions/Owner" },
        },
      },
      Owner: {
        type: "object",
        properties: {
          name: { type: "string" },
          site: { $ref: "#/definitions/Site" },
        },
      },
      ApiError: {
        type: "object",
        properties: {
          message: { type: "string" },
        },
      },
    },
  };
}

describe("normalizeApiPath", () => {
  it("joins the base path without duplicate slashes", () => {
    expect(normalizeApiPath("/api", "/open/site/:id")).toBe("/api/open/site/{id}");
    expect(normalizeApiPath("/api/", "open/site")).toBe("/api/open/site");
    expect(normalizeApiPath("", "ping")).toBe("/ping");
    expect(normalizeApiPath("/", "/ping")).toBe("/ping");
  });

  it("converts Express-style params while preserving case", () => {
    expect(normalizeApiPath("/api", "/open/site/:SiteID")).toBe("/api/open/site/{SiteID}");
    expect(normalizeApiPath("/api", "/users/:userId/posts/:post_id")).toBe(
      "/api/users/{userId}/posts/{post_id}",
    );
    expect(normalizeApiPath("/api", "/already/{id}")).toBe("/api/already/{id}");
  });
});

describe("buildOpenApiIndex", () => {
  it("normalizes paths and merges path/operation parameters", async () => {
    const index = await buildOpenApiIndex(syntheticSwaggerDocument(), allowAll);
    const operation = requireOperation(index, "GET", "/api/open/site/{id}");

    expect(index.basePath).toBe("/api");
    expect(operation.parameters).toEqual([
      {
        name: "id",
        in: "path",
        required: true,
        description: "Site identifier",
        schema: { type: "string" },
      },
      {
        name: "page",
        in: "query",
        required: false,
        schema: { type: "integer" },
      },
      {
        name: "X-Trace",
        in: "header",
        required: false,
        schema: { type: "string" },
      },
    ]);
  });

  it("resolves local refs and breaks recursive cycles", async () => {
    const index = await buildOpenApiIndex(syntheticSwaggerDocument(), allowAll);
    const operation = requireOperation(index, "GET", "/api/open/site/{id}");

    expect(operation.responseSchema).toMatchObject({
      type: "object",
      properties: {
        id: { type: "string" },
        child: { type: "object", description: "[Circular ref: Site]" },
        owner: {
          type: "object",
          properties: {
            name: { type: "string" },
            site: { type: "object", description: "[Circular ref: Site]" },
          },
        },
      },
    });
  });

  it("caps recursive reference expansion depth", async () => {
    const definitions: Record<string, unknown> = {};
    for (let depth = 0; depth < 12; depth += 1) {
      definitions[`Layer${depth}`] = {
        type: "object",
        properties: {
          next: depth < 11 ? { $ref: `#/definitions/Layer${depth + 1}` } : { type: "string" },
        },
      };
    }

    const document = {
      swagger: "2.0",
      info: { title: "Deep refs", version: "1.0.0" },
      paths: {
        "/deep": {
          get: {
            responses: {
              "200": {
                description: "ok",
                schema: { $ref: "#/definitions/Layer0" },
              },
            },
          },
        },
      },
      definitions,
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const operation = requireOperation(index, "GET", "/deep");
    expect(JSON.stringify(operation.responseSchema)).toMatch(
      /\[Max ref depth exceeded: Layer\d+\]/,
    );
  });

  it("rejects external and non-local references before conversion", async () => {
    const unsafeRefs = [
      "http://evil.example.test/schema.json",
      "https://evil.example.test/schema.json",
      "file:///etc/passwd",
      "./other.json",
      "../other.json",
      "other.json",
    ];

    for (const unsafeRef of unsafeRefs) {
      const document = {
        swagger: "2.0",
        info: { title: "Unsafe refs", version: "1.0.0" },
        paths: {
          "/unsafe": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  schema: { $ref: unsafeRef },
                },
              },
            },
          },
        },
      };

      await expect(buildOpenApiIndex(document, allowAll)).rejects.toThrow(/non-local \$ref/);
    }
  });

  it("maps Swagger 2 body and formData parameters to request bodies", async () => {
    const index = await buildOpenApiIndex(syntheticSwaggerDocument(), allowAll);

    const bodyOperation = requireOperation(index, "POST", "/api/open/site");
    expect(bodyOperation.requestBodyRequired).toBe(true);
    expect(bodyOperation.contentType).toBe("application/json");
    expect(bodyOperation.requestBodySchema).toMatchObject({
      type: "object",
      properties: {
        id: { type: "string" },
        child: { description: "[Circular ref: Site]" },
      },
    });

    const formOperation = requireOperation(index, "POST", "/api/upload");
    expect(formOperation.requestBodyRequired).toBe(true);
    expect(formOperation.contentType).toBe("multipart/form-data");
    expect(formOperation.requestBodySchema).toMatchObject({
      type: "object",
      properties: {
        file: { type: "string", format: "binary" },
        label: { type: "string" },
      },
      required: ["file"],
    });
  });

  it("uses 200 and falls back to default response schemas", async () => {
    const index = await buildOpenApiIndex(syntheticSwaggerDocument(), allowAll);

    const successOperation = requireOperation(index, "POST", "/api/open/site");
    expect(successOperation.responseSchema).toMatchObject({
      properties: { id: { type: "string" } },
    });

    const defaultOperation = requireOperation(index, "GET", "/api/problems");
    expect(defaultOperation.responseSchema).toMatchObject({
      type: "object",
      properties: { message: { type: "string" } },
    });
  });

  it("resolves component refs in native OpenAPI 3 documents", async () => {
    const document = {
      openapi: "3.0.3",
      info: { title: "OAS3 API", version: "1.0.0" },
      servers: [{ url: "/v1" }],
      paths: {
        "/things/:thingId": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Thing" },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Thing: {
            type: "object",
            properties: {
              thingId: { type: "string" },
              parent: { $ref: "#/components/schemas/Thing" },
            },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const operation = requireOperation(index, "GET", "/v1/things/{thingId}");

    expect(index.basePath).toBe("/v1");
    expect(operation.responseSchema).toMatchObject({
      properties: {
        thingId: { type: "string" },
        parent: { type: "object", description: "[Circular ref: Thing]" },
      },
    });
  });

  it("only indexes operations explicitly allowed by resolveTier", async () => {
    const document = {
      swagger: "2.0",
      info: { title: "Tiers", version: "1.0.0" },
      basePath: "/api",
      paths: {
        "/read": {
          get: { responses: { "200": { description: "ok" } } },
          head: { responses: { "200": { description: "ok" } } },
        },
        "/write": {
          post: { responses: { "200": { description: "ok" } } },
        },
        "/denied": {
          delete: { responses: { "200": { description: "ok" } } },
        },
        "/extra": {
          get: { responses: { "200": { description: "ok" } } },
        },
      },
    };

    const tiers = new Map<
      string,
      { readonly tier: "readonly" | "full"; readonly category: string }
    >([
      ["GET /api/read", { tier: "readonly", category: "inventory" }],
      ["POST /api/write", { tier: "full", category: "mutation" }],
    ]);
    const options: BuildOpenApiIndexOptions = {
      resolveTier: (method, normalizedPath) => {
        const entry = tiers.get(`${method} ${normalizedPath}`);
        return entry === undefined
          ? { allowed: false }
          : { allowed: true, tier: entry.tier, category: entry.category };
      },
    };

    const index = await buildOpenApiIndex(document, options);
    expect(index.totalDiscovered).toBe(4);
    expect(index.operations.map((operation) => operation.operationKey)).toEqual([
      "GET /api/read",
      "POST /api/write",
    ]);
    expect(index.byKey.has("DELETE /api/denied")).toBe(false);
    expect(index.byKey.has("GET /api/extra")).toBe(false);

    const readonlyDocument = toSanitizedSchemaDocument("prod", "readonly", index);
    expect(readonlyDocument.totalOperations).toBe(1);
    expect(readonlyDocument.operations.map((operation) => operation.path)).toEqual(["/api/read"]);

    const fullDocument = toSanitizedSchemaDocument("prod", "full", index);
    expect(fullDocument.totalOperations).toBe(2);
    expect(fullDocument.operations.map((operation) => operation.tier)).toEqual([
      "readonly",
      "full",
    ]);
  });

  it("strips control characters from untrusted summaries and descriptions", async () => {
    const index = await buildOpenApiIndex(syntheticSwaggerDocument(), allowAll);
    const operation = requireOperation(index, "GET", "/api/open/site/{id}");

    expect(operation.summary).toBe("Get site\u0000");
    const sanitized = toSanitizedSchemaDocument("prod", "readonly", index);
    const sanitizedOperation = sanitized.operations.find(
      (entry) => entry.path === "/api/open/site/{id}",
    );

    expect(sanitizedOperation?.summary).toBe("Get site");
    expect(sanitizedOperation?.description).toBe("First line\nSecond line");
  });

  it("rejects exponential local $ref DAG expansion bombs within bounded memory", async () => {
    const schemas: Record<string, unknown> = {
      Leaf: { type: "string" },
    };
    let prev = "Leaf";
    for (let layer = 1; layer <= 8; layer += 1) {
      const name = `Node${layer}`;
      const properties: Record<string, unknown> = {};
      for (let branch = 0; branch < 8; branch += 1) {
        properties[`b${branch}`] = { $ref: `#/components/schemas/${prev}` };
      }
      schemas[name] = { type: "object", properties };
      prev = name;
    }

    const bombDoc = {
      openapi: "3.0.3",
      info: { title: "Bomb", version: "1.0.0" },
      paths: {
        "/bomb": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: `#/components/schemas/${prev}` },
                  },
                },
              },
            },
          },
        },
      },
      components: { schemas },
    };

    const started = Date.now();
    await expect(buildOpenApiIndex(bombDoc, allowAll)).rejects.toThrow(/node limit/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("caps deeply nested plain object schemas without blowing the stack", async () => {
    let nested: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 45; i += 1) {
      nested = { type: "object", properties: { child: nested } };
    }
    const deepDoc = {
      openapi: "3.0.3",
      info: { title: "DeepPlain", version: "1.0.0" },
      paths: {
        "/deep-plain": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": { schema: nested },
                },
              },
            },
          },
        },
      },
    };
    const index = await buildOpenApiIndex(deepDoc, allowAll);
    const op = requireOperation(index, "GET", "/deep-plain");
    expect(JSON.stringify(op.responseSchema)).toContain("[Max schema nesting depth exceeded]");
  });

  it("accounts for primitive array entries in the schema node budget", async () => {
    const bigEnum = Array.from({ length: 2_000 }, (_, i) => `v_${i}`);
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 10; i += 1) {
      properties[`f${i}`] = { $ref: "#/components/schemas/BigEnum" };
    }
    const enumBombDoc = {
      openapi: "3.0.3",
      info: { title: "EnumBomb", version: "1.0.0" },
      paths: {
        "/enum-bomb": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          BigEnum: { type: "string", enum: bigEnum },
        },
      },
    };

    const started = Date.now();
    await expect(buildOpenApiIndex(enumBombDoc, allowAll)).rejects.toThrow(/node limit/i);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
