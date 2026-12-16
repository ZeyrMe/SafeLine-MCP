import { describe, expect, it } from "vitest";
import {
  type BuildOpenApiIndexOptions,
  buildOpenApiIndex,
  getApiOperation,
  getVisibleOperations,
  normalizeApiPath,
  toApiCatalog,
  toSanitizedSchemaDocument,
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
        style: "simple",
        explode: false,
        schema: { type: "string" },
      },
      {
        name: "page",
        in: "query",
        required: false,
        style: "form",
        explode: false,
        allowReserved: false,
        schema: { type: "integer" },
      },
      {
        name: "X-Trace",
        in: "header",
        required: false,
        style: "simple",
        explode: false,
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
    const index = await buildOpenApiIndex(bombDoc, allowAll);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(index.skippedOperations).toBe(1);
    expect(index.operations).toHaveLength(0);
    expect(index.warnings?.some((warning) => /node limit/i.test(warning))).toBe(true);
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
    const index = await buildOpenApiIndex(enumBombDoc, allowAll);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(index.skippedOperations).toBe(1);
    expect(index.warnings?.some((warning) => /node limit/i.test(warning))).toBe(true);
  });
});

describe("OpenAPI compatibility features", () => {
  it("preserves boolean schemas (true/false) end to end", async () => {
    const document = {
      openapi: "3.1.0",
      info: { title: "Booleans", version: "1.0.0" },
      paths: {
        "/anything": {
          post: {
            operationId: "postAnything",
            requestBody: {
              required: true,
              content: { "application/json": { schema: true } },
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { blocked: false } },
                  },
                },
              },
              "201": {
                description: "created",
                content: {
                  "application/json": { schema: { $ref: "#/components/schemas/Always" } },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Always: true,
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const operation = requireOperation(index, "POST", "/anything");
    expect(operation.requestBodySchema).toBe(true);
    expect(operation.operationId).toBe("postAnything");

    const sanitized = toSanitizedSchemaDocument("inst", "full", index);
    const sanitizedOperation = sanitized.operations[0];
    expect(sanitizedOperation?.requestBodySchema).toBe(true);
    expect(sanitizedOperation?.responseSchema).toMatchObject({
      properties: { blocked: false },
    });

    const created = getApiOperation("full", index, "POST", "/anything");
    expect(created).not.toBeNull();
  });

  it("preserves operationId and boolean deprecated, and keeps unknown x-* data usable", async () => {
    const document = {
      openapi: "3.0.3",
      info: { title: "Ops", version: "1.0.0" },
      paths: {
        "/things": {
          get: {
            operationId: "listThings",
            deprecated: true,
            summary: "List things",
            tags: ["things"],
            "x-internal": { priority: 1 },
            responses: { "200": { description: "ok" } },
          },
          post: {
            operationId: "createThing",
            deprecated: false,
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const list = requireOperation(index, "GET", "/things");
    expect(list.operationId).toBe("listThings");
    expect(list.deprecated).toBe(true);

    const create = requireOperation(index, "POST", "/things");
    expect(create.operationId).toBe("createThing");
    expect(create.deprecated).toBe(false);

    const apiOperation = getApiOperation("full", index, "GET", "/things");
    expect(apiOperation).toMatchObject({ operationId: "listThings", deprecated: true });

    const catalog = toApiCatalog("inst", "full", index);
    expect(catalog.operations[0]).toMatchObject({
      method: "GET",
      path: "/things",
      deprecated: true,
    });
  });

  it("inspects 2xx statuses in priority order and handles 204 cleanly", async () => {
    const document = {
      openapi: "3.0.3",
      info: { title: "Responses", version: "1.0.0" },
      paths: {
        "/ordered": {
          get: {
            responses: {
              "201": {
                description: "created",
                content: { "application/json": { schema: { type: "object", x: "created" } } },
              },
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", x: "ok" } } },
              },
            },
          },
        },
        "/no-content": {
          delete: {
            responses: {
              "204": { description: "no content" },
              default: {
                description: "error",
                content: { "application/json": { schema: { type: "object", x: "err" } } },
              },
            },
          },
        },
        "/odd-status": {
          get: {
            responses: {
              "299": {
                description: "odd",
                content: { "application/json": { schema: { type: "object", x: "299" } } },
              },
              "250": {
                description: "other",
                content: { "application/json": { schema: { type: "object", x: "250" } } },
              },
            },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);

    expect(requireOperation(index, "GET", "/ordered").responseSchema).toMatchObject({
      x: "ok",
    });
    expect(requireOperation(index, "DELETE", "/no-content").responseSchema).toBeUndefined();
    expect(requireOperation(index, "GET", "/odd-status").responseSchema).toMatchObject({
      x: "250",
    });
  });

  it("isolates a broken operation while healthy operations remain usable", async () => {
    const document = {
      openapi: "3.0.3",
      info: { title: "Mixed", version: "1.0.0" },
      paths: {
        "/good": {
          get: { responses: { "200": { description: "ok" } } },
        },
        "/broken": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": { schema: { $ref: "#/components/schemas/Missing" } },
                },
              },
            },
          },
        },
      },
      components: { schemas: {} },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    expect(index.operations.map((operation) => operation.operationKey)).toEqual(["GET /good"]);
    expect(index.byKey.has("GET /broken")).toBe(false);
    expect(index.skippedOperations).toBe(1);
    expect(index.warnings?.[0]).toContain("Skipped operation GET /broken");
    expect(index.totalDiscovered).toBe(2);
  });

  it("captures x-s2o-warning strings from swagger2openapi conversion", async () => {
    const document = {
      swagger: "2.0",
      info: { title: "Warnings", version: "1.0.0" },
      paths: {
        "/weird": {
          get: {
            parameters: [
              { name: "tags", in: "header", type: "array", collectionFormat: "ssv" },
              {
                name: "separated",
                in: "query",
                type: "array",
                items: { type: "string" },
                collectionFormat: "tsv",
              },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const normalized = requireOperation(index, "GET", "/weird");
    expect(normalized.parameters.find((entry) => entry.name === "separated")).toMatchObject({
      style: "tabDelimited",
      explode: false,
    });
    expect(normalized.parameters.find((entry) => entry.name === "tags")).toMatchObject({
      style: "unsupported-collection-ssv",
    });
    expect(index.operations).toHaveLength(1);
    expect(index.warnings?.some((warning) => warning.includes("collectionFormat:ssv"))).toBe(true);
  });
});

describe("OpenAPI parameter and response fidelity", () => {
  it("maps Swagger 2 collectionFormat from the declaring path or operation only", async () => {
    const document = {
      swagger: "2.0",
      info: { title: "Swagger parameters", version: "1.0.0" },
      basePath: "/api",
      parameters: {
        PageCsv: {
          name: "page",
          in: "query",
          type: "array",
          items: { type: "string" },
          collectionFormat: "csv",
        },
        PagePipes: {
          name: "page",
          in: "query",
          type: "array",
          items: { type: "string" },
          collectionFormat: "pipes",
        },
      },
      paths: {
        "/items": {
          parameters: [
            {
              name: "shared",
              in: "query",
              type: "array",
              items: { type: "string" },
              collectionFormat: "ssv",
            },
          ],
          get: {
            parameters: [
              { $ref: "#/parameters/PageCsv" },
              {
                name: "tags",
                in: "query",
                type: "array",
                items: { type: "string" },
                collectionFormat: "multi",
                deprecated: true,
              },
              {
                name: "status",
                in: "query",
                type: "string",
                format: "uuid",
                default: "open",
                enum: ["open", "closed"],
                "x-example": "open",
              },
            ],
            responses: { "200": { description: "ok" } },
          },
          post: {
            parameters: [{ $ref: "#/parameters/PagePipes" }],
            responses: { "200": { description: "ok" } },
          },
        },
        "/override": {
          parameters: [
            {
              name: "page",
              in: "query",
              type: "array",
              items: { type: "string" },
              collectionFormat: "csv",
            },
          ],
          get: {
            parameters: [
              {
                name: "page",
                in: "query",
                type: "array",
                items: { type: "string" },
                collectionFormat: "multi",
              },
            ],
            responses: { "200": { description: "ok" } },
          },
          post: {
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const getOperation = requireOperation(index, "GET", "/api/items");
    const postOperation = requireOperation(index, "POST", "/api/items");
    const getParameters = new Map(getOperation.parameters.map((entry) => [entry.name, entry]));
    const postPage = postOperation.parameters.find((entry) => entry.name === "page");
    const overriddenGet = requireOperation(index, "GET", "/api/override");
    const inheritedPost = requireOperation(index, "POST", "/api/override");

    expect(getParameters.get("shared")).toMatchObject({
      style: "spaceDelimited",
      explode: false,
      allowReserved: false,
    });
    expect(getParameters.get("page")).toMatchObject({ style: "form", explode: false });
    expect(getParameters.get("tags")).toMatchObject({
      style: "form",
      explode: true,
      deprecated: true,
    });
    expect(getParameters.get("status")).toMatchObject({
      style: "form",
      explode: false,
      example: "open",
      schema: {
        type: "string",
        format: "uuid",
        default: "open",
        enum: ["open", "closed"],
      },
    });
    expect(postPage).toMatchObject({ style: "pipeDelimited", explode: false });
    expect(overriddenGet.parameters[0]).toMatchObject({ style: "form", explode: true });
    expect(inheritedPost.parameters[0]).toMatchObject({ style: "form", explode: false });
  });

  it("preserves OAS 3 parameter content, metadata, and location defaults", async () => {
    const document = {
      openapi: "3.0.3",
      info: { title: "OAS3 parameters", version: "1.0.0" },
      paths: {
        "/search/{id}": {
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: {
                type: "string",
                format: "uuid",
                default: "default-id",
                enum: ["default-id"],
              },
            },
          ],
          get: {
            parameters: [
              {
                name: "filter",
                in: "query",
                required: true,
                deprecated: true,
                style: "deepObject",
                explode: true,
                allowReserved: true,
                description: "Filter\u0000Name",
                example: { name: "demo" },
                examples: {
                  sample: {
                    value: { name: "demo" },
                    summary: "Demo\u0000filter",
                  },
                },
                schema: { type: "object", default: {} },
              },
              {
                name: "payload",
                in: "query",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["name"],
                      properties: { name: { type: "string" } },
                    },
                    example: { name: "content-demo" },
                  },
                },
              },
              {
                name: "X-Mode",
                in: "header",
                schema: { type: "string", enum: ["a", "b"] },
              },
              {
                name: "session",
                in: "cookie",
                schema: { type: "string" },
              },
              {
                name: "blocked",
                in: "query",
                schema: false,
              },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const operation = requireOperation(index, "GET", "/search/{id}");
    const parameters = new Map(operation.parameters.map((entry) => [entry.name, entry]));
    const payload = parameters.get("payload") as
      | ((typeof operation.parameters)[number] & {
          parameterMediaType?: string;
          contentType?: string;
        })
      | undefined;

    expect(parameters.get("id")).toMatchObject({
      required: true,
      style: "simple",
      explode: false,
      schema: {
        type: "string",
        format: "uuid",
        default: "default-id",
        enum: ["default-id"],
      },
    });
    expect(parameters.get("filter")).toMatchObject({
      required: true,
      deprecated: true,
      style: "deepObject",
      explode: true,
      allowReserved: true,
      example: { name: "demo" },
      examples: {
        sample: {
          value: { name: "demo" },
          summary: "Demo\u0000filter",
        },
      },
      schema: { type: "object", default: {} },
    });
    expect(payload).toMatchObject({
      parameterMediaType: "application/json",
      example: { name: "content-demo" },
      schema: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
    });
    expect(parameters.get("X-Mode")).toMatchObject({
      style: "simple",
      explode: false,
      schema: { type: "string", enum: ["a", "b"] },
    });
    expect(parameters.get("blocked")).toMatchObject({ schema: false });
    expect(parameters.has("session")).toBe(false);
    expect(
      index.warnings?.some(
        (warning) =>
          warning.includes('Unsupported parameter location "cookie"') &&
          warning.includes("session"),
      ),
    ).toBe(true);

    const sanitized = toSanitizedSchemaDocument("inst", "full", index);
    const sanitizedParameters = new Map(
      sanitized.operations[0]?.parameters.map((entry) => [entry.name, entry]),
    );
    expect(sanitizedParameters.get("filter")?.description).toBe("FilterName");
    expect(sanitizedParameters.get("filter")?.examples).toEqual({
      sample: {
        value: { name: "demo" },
        summary: "Demo\u0000filter",
      },
    });
  });

  it("resolves path item refs and lets operation parameters override path parameters", async () => {
    const document = {
      openapi: "3.1.0",
      info: { title: "Refs", version: "1.0.0" },
      components: {
        parameters: {
          IdString: {
            name: "id",
            in: "path",
            required: false,
            schema: { type: "string" },
          },
          IdInteger: {
            name: "id",
            in: "path",
            required: true,
            description: "Integer id",
            schema: { type: "integer" },
          },
        },
        headers: {
          RequestId: { schema: { type: "string", format: "uuid" } },
        },
      },
      paths: {
        "/template/{id}": {
          parameters: [{ $ref: "#/components/parameters/IdString" }],
          get: {
            responses: {
              "200": {
                description: "ok",
                headers: {
                  "X-Request-Id": { $ref: "#/components/headers/RequestId" },
                },
              },
            },
          },
        },
        "/copy/{id}": {
          $ref: "#/paths/~1template~1{id}",
          get: {
            summary: "Copied operation",
            responses: {
              "200": {
                description: "copied",
                headers: {
                  "X-Request-Id": { $ref: "#/components/headers/RequestId" },
                },
              },
            },
          },
        },
        "/override/{id}": {
          parameters: [{ $ref: "#/components/parameters/IdString" }],
          get: {
            parameters: [{ $ref: "#/components/parameters/IdInteger" }],
            responses: {
              "200": {
                description: "ok",
                headers: {
                  "X-Request-Id": { $ref: "#/components/headers/RequestId" },
                },
              },
            },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const copied = requireOperation(index, "GET", "/copy/{id}");
    const overridden = requireOperation(index, "GET", "/override/{id}");

    expect(copied.summary).toBe("Copied operation");
    expect(copied.parameters).toHaveLength(1);
    expect(copied.parameters[0]).toMatchObject({
      name: "id",
      in: "path",
      required: true,
      style: "simple",
      explode: false,
      schema: { type: "string" },
    });
    expect(overridden.parameters).toHaveLength(1);
    expect(overridden.parameters[0]).toMatchObject({
      name: "id",
      in: "path",
      required: true,
      description: "Integer id",
      schema: { type: "integer" },
    });
    expect(copied.responses?.[0]?.headers["X-Request-Id"]).toEqual({
      type: "string",
      format: "uuid",
    });
  });

  it("keeps multi-content bodies, response variants, headers, and examples", async () => {
    const document = {
      openapi: "3.1.0",
      info: { title: "Responses", version: "1.0.0" },
      components: {
        schemas: {
          Job: {
            type: "object",
            properties: { id: { type: "string" } },
          },
        },
        headers: {
          RequestId: { schema: { type: "string", format: "uuid" } },
        },
      },
      paths: {
        "/jobs": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { name: { type: "string" } },
                  },
                  example: { name: "demo" },
                },
                "text/plain": { schema: false },
              },
            },
            responses: {
              "200": {
                description: "ok\u0000",
                headers: {
                  "X-Rate": {
                    schema: { type: "integer", format: "int32", default: 1 },
                  },
                  "X-Blocked": { schema: false },
                  "X-Request-Id": { $ref: "#/components/headers/RequestId" },
                },
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: { id: { type: "string" } },
                    },
                    examples: {
                      sample: {
                        value: { id: "1" },
                        summary: "One job",
                      },
                    },
                  },
                },
              },
              "201": {
                description: "created",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Job" },
                  },
                },
              },
              "204": {
                description: "no content",
                headers: { "X-Empty": { schema: { type: "string" } } },
              },
              "206": {
                description: "partial",
                content: {
                  "application/json": {
                    schema: { type: "array", items: { type: "string" } },
                  },
                },
              },
              "2XX": {
                description: "range",
                content: {
                  "application/json": { schema: { type: "object" } },
                },
              },
              default: {
                description: "error",
                content: {
                  "application/problem+json": {
                    schema: {
                      type: "object",
                      properties: { message: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
        "/blocked": {
          post: {
            requestBody: {
              required: true,
              content: { "text/plain": { schema: false } },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    const index = await buildOpenApiIndex(document, allowAll);
    const operation = requireOperation(index, "POST", "/jobs");
    const blocked = requireOperation(index, "POST", "/blocked");
    const responses = new Map(operation.responses?.map((entry) => [entry.status, entry]));
    const okResponse = responses.get("200");
    const noContent = responses.get("204");
    const created = responses.get("201");

    expect(operation.responseSchema).toMatchObject({
      properties: { id: { type: "string" } },
    });
    expect(operation.contentType).toBe("application/json");
    expect(operation.requestBodySchema).toMatchObject({
      properties: { name: { type: "string" } },
    });
    expect(operation.requestContent).toEqual([
      {
        contentType: "application/json",
        schema: {
          type: "object",
          properties: { name: { type: "string" } },
        },
        example: { name: "demo" },
      },
      { contentType: "text/plain", schema: false },
    ]);
    expect(blocked.requestBodySchema).toBe(false);
    expect(blocked.requestContent).toEqual([{ contentType: "text/plain", schema: false }]);

    expect([...responses.keys()]).toEqual(["200", "201", "204", "206", "2XX", "default"]);
    expect(okResponse?.headers).toMatchObject({
      "X-Rate": { type: "integer", format: "int32", default: 1 },
      "X-Blocked": false,
      "X-Request-Id": { type: "string", format: "uuid" },
    });
    expect(okResponse?.content[0]).toMatchObject({
      contentType: "application/json",
      examples: {
        sample: { value: { id: "1" }, summary: "One job" },
      },
    });
    expect(created?.content[0]?.schema).toMatchObject({
      properties: { id: { type: "string" } },
    });
    expect(noContent?.content).toEqual([]);
    expect(noContent?.headers).toMatchObject({ "X-Empty": { type: "string" } });

    const sanitized = toSanitizedSchemaDocument("inst", "full", index);
    const sanitizedOperation = sanitized.operations.find((entry) => entry.path === "/jobs");
    expect(sanitizedOperation?.responses?.[0]?.description).toBe("ok");

    const catalog = toApiCatalog("inst", "full", index);
    const catalogEntry = catalog.operations.find((entry) => entry.path === "/jobs");
    expect(catalogEntry).not.toHaveProperty("responses");
    expect(catalogEntry).not.toHaveProperty("requestContent");
    expect(catalogEntry).not.toHaveProperty("requestBodySchema");
    expect(catalogEntry).not.toHaveProperty("responseSchema");
  });

  it("redacts exact and credential-shaped secrets from dynamic schema metadata", async () => {
    const exactSecret = "synthetic-schema-secret";
    const bearerSecret = "synthetic-bearer-secret";
    const index = await buildOpenApiIndex(
      {
        openapi: "3.1.0",
        info: { title: "Synthetic", version: "1" },
        paths: {
          "/metadata": {
            get: {
              summary: `Metadata ${exactSecret}`,
              description: `Read records with token=${exactSecret}`,
              parameters: [
                {
                  name: "filter",
                  in: "query",
                  description: `Use Bearer ${bearerSecret}`,
                  schema: { type: "string", default: exactSecret },
                  example: `Bearer ${bearerSecret}`,
                },
              ],
              responses: {
                "200": {
                  description: `OK ${exactSecret}`,
                  content: {
                    "application/json": {
                      schema: { type: "string" },
                      example: `Bearer ${bearerSecret}`,
                    },
                  },
                },
              },
            },
          },
        },
      },
      allowAll,
    );
    const document = toSanitizedSchemaDocument("synthetic", "full", index, [exactSecret]);
    const serialized = JSON.stringify(document);
    expect(serialized).not.toContain(exactSecret);
    expect(serialized).not.toContain(bearerSecret);
    expect(document.operations[0]?.parameters[0]).toMatchObject({
      example: "Bearer [REDACTED]",
      schema: { type: "string", default: "[REDACTED]" },
    });
    expect(
      toApiCatalog("synthetic", "full", index, { query: exactSecret, limit: 0 }, [exactSecret])
        .matchedOperations,
    ).toBe(0);
    expect(
      toApiCatalog("synthetic", "full", index, { query: "[REDACTED]", limit: 0 }, [exactSecret])
        .matchedOperations,
    ).toBe(1);
    expect(
      getApiOperation("full", index, "GET", "/metadata", [exactSecret])?.summary,
    ).not.toContain(exactSecret);
  });

  it("preserves sensitive property definitions while redacting schema annotations", async () => {
    const exactSecret = "schema-canary-credential";
    const schema = {
      type: "object",
      properties: {
        token: { type: "integer", description: `token=${exactSecret}` },
        cookie: false,
        nested: {
          type: "object",
          properties: { password: { type: "string", default: exactSecret } },
        },
      },
      required: ["token"],
      additionalProperties: false,
      example: { token: exactSecret, properties: { password: exactSecret } },
      default: { cookie: exactSecret },
    };
    const index = await buildOpenApiIndex(
      {
        openapi: "3.1.0",
        info: { title: "Synthetic", version: "1" },
        paths: {
          "/metadata": {
            post: {
              requestBody: { content: { "application/json": { schema } } },
              responses: {
                "200": { description: "OK", content: { "application/json": { schema } } },
              },
            },
          },
        },
      },
      allowAll,
    );
    const published = [
      getApiOperation("full", index, "POST", "/metadata", [exactSecret]),
      toSanitizedSchemaDocument("prod", "full", index, [exactSecret]).operations[0],
    ];
    for (const entry of published) {
      expect(entry?.requestBodySchema).toMatchObject({
        properties: {
          token: { type: "integer", description: "token=[REDACTED]" },
          cookie: false,
          nested: { properties: { password: { type: "string", default: "[REDACTED]" } } },
        },
        required: ["token"],
        additionalProperties: false,
        example: { token: "[REDACTED]", properties: { password: "[REDACTED]" } },
        default: { cookie: "[REDACTED]" },
      });
      expect(entry?.responseSchema).toEqual(entry?.requestBodySchema);
      expect(JSON.stringify(entry)).not.toContain(exactSecret);
    }
    expect(requireOperation(index, "POST", "/metadata").requestBodySchema).toEqual(schema);
  });

  it("reuses the normalized response schema within the per-operation expansion budget", async () => {
    const properties = Object.fromEntries(
      Array.from({ length: 1100 }, (_, index) => [`field${index}`, { type: "string" }]),
    );
    const index = await buildOpenApiIndex(
      {
        openapi: "3.0.3",
        info: { title: "Large response", version: "1" },
        paths: {
          "/large": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: { "application/json": { schema: { type: "object", properties } } },
                },
              },
            },
          },
        },
      },
      allowAll,
    );
    const operation = requireOperation(index, "GET", "/large");
    expect(operation.responseSchema).toEqual(operation.responses?.[0]?.content[0]?.schema);
    expect(operation.responseSchema).toMatchObject({ properties });
    expect(index.warnings).toEqual([]);
  });
});

describe("getVisibleOperations", () => {
  async function mixedIndex(): Promise<OpenApiIndex> {
    const document = {
      swagger: "2.0",
      info: { title: "Mixed", version: "1.0.0" },
      paths: {
        "/read": { get: { responses: { "200": { description: "ok" } } } },
        "/write": { post: { responses: { "200": { description: "ok" } } } },
      },
    };
    const tiers = new Map([
      ["GET /read", { tier: "readonly" as const, category: "inventory" }],
      ["POST /write", { tier: "full" as const, category: "mutation" }],
    ]);
    return buildOpenApiIndex(document, {
      resolveTier: (method, path) => {
        const entry = tiers.get(`${method} ${path}`);
        return entry === undefined ? { allowed: false } : { allowed: true, ...entry };
      },
    });
  }

  it("filters readonly operations under readonly permission", async () => {
    const index = await mixedIndex();
    expect(getVisibleOperations(index, "readonly").map((o) => o.operationKey)).toEqual([
      "GET /read",
    ]);
    expect(getVisibleOperations(index, "full").map((o) => o.operationKey)).toEqual([
      "GET /read",
      "POST /write",
    ]);
  });
});

describe("toApiCatalog", () => {
  async function catalogIndex(): Promise<OpenApiIndex> {
    const document = {
      openapi: "3.0.3",
      info: { title: "Catalog", version: "1.0.0" },
      paths: {
        "/sites": {
          get: {
            operationId: "listSites",
            summary: "List sites",
            tags: ["sites", "read"],
            responses: { "200": { description: "ok" } },
          },
          post: {
            operationId: "createSite",
            summary: "Create site",
            tags: ["sites"],
            responses: { "200": { description: "ok" } },
          },
        },
        "/alias": {
          get: {
            operationId: "aliasSite",
            deprecated: true,
            summary: "Alias site",
            tags: ["sites"],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const tiers = new Map([
      ["GET /sites", { tier: "readonly" as const, category: "inventory" }],
      ["POST /sites", { tier: "full" as const, category: "inventory" }],
      ["GET /alias", { tier: "readonly" as const, category: "aliases" }],
    ]);
    return buildOpenApiIndex(document, {
      resolveTier: (method, path) => {
        const entry = tiers.get(`${method} ${path}`);
        return entry === undefined ? { allowed: false } : { allowed: true, ...entry };
      },
    });
  }

  it("returns all matched operations when limit is omitted", async () => {
    const index = await catalogIndex();
    const catalog = toApiCatalog("inst", "readonly", index, { tag: "sites" });
    expect(catalog.matchedOperations).toBe(2);
    expect(catalog.operations.map((entry) => entry.path)).toEqual(["/sites", "/alias"]);
    expect(catalog.hasMore).toBe(false);
    expect(catalog.operations.map((entry) => entry.deprecated)).toEqual([undefined, true]);
  });

  it("paginates when limit/offset are provided and scopes by permission", async () => {
    const index = await catalogIndex();
    const catalog = toApiCatalog("inst", "full", index, { offset: 1, limit: 2 });
    expect(catalog.totalOperations).toBe(3);
    expect(catalog.matchedOperations).toBe(3);
    expect(catalog.offset).toBe(1);
    expect(catalog.limit).toBe(2);
    expect(catalog.hasMore).toBe(false);
    expect(catalog.operations).toHaveLength(2);

    const readonlyCatalog = toApiCatalog("inst", "readonly", index);
    expect(readonlyCatalog.totalOperations).toBe(2);
    expect(readonlyCatalog.operations.every((entry) => entry.tier === "readonly")).toBe(true);
  });

  it("filters case-insensitively on query, path, category, tag, method, and tier", async () => {
    const index = await catalogIndex();
    expect(
      toApiCatalog("inst", "full", index, { query: "LIST SITES" }).operations.map(
        (entry) => entry.path,
      ),
    ).toEqual(["/sites"]);
    expect(toApiCatalog("inst", "full", index, { path: "SITES" }).matchedOperations).toBe(2);
    expect(toApiCatalog("inst", "full", index, { category: "INVENTORY" }).matchedOperations).toBe(
      2,
    );
    expect(toApiCatalog("inst", "full", index, { tag: "READ" }).matchedOperations).toBe(1);
    expect(toApiCatalog("inst", "full", index, { method: "post" }).matchedOperations).toBe(1);
    expect(toApiCatalog("inst", "full", index, { tier: "readonly" }).matchedOperations).toBe(2);
  });

  it("throws on unknown filter keys and invalid offset/limit", async () => {
    const index = await catalogIndex();
    expect(() => toApiCatalog("inst", "full", index, { unknownKey: 1 } as never)).toThrow(
      /Unknown catalog filter key/,
    );
    expect(() => toApiCatalog("inst", "full", index, { offset: -1 })).toThrow(
      /Invalid catalog filter offset/,
    );
    expect(() => toApiCatalog("inst", "full", index, { limit: 1.5 })).toThrow(
      /Invalid catalog filter limit/,
    );
  });
});

describe("getApiOperation", () => {
  it("normalizes method case and path shapes, and scopes by permission", async () => {
    const index = await buildOpenApiIndex(
      {
        swagger: "2.0",
        info: { title: "Site", version: "1.0.0" },
        basePath: "/api",
        paths: {
          "/site/:id": {
            get: { operationId: "getSite", responses: { "200": { description: "ok" } } },
            delete: { operationId: "deleteSite", responses: { "200": { description: "ok" } } },
          },
        },
      },
      {
        resolveTier: (method) =>
          method === "GET"
            ? { allowed: true, tier: "readonly" as const, category: "inventory" }
            : { allowed: true, tier: "full" as const, category: "inventory" },
      },
    );

    expect(getApiOperation("full", index, "get", "/api/site/{id}")).toMatchObject({
      method: "GET",
      path: "/api/site/{id}",
      operationId: "getSite",
    });
    expect(getApiOperation("readonly", index, "DELETE", "/api/site/:id")).toBeNull();
    expect(getApiOperation("full", index, "delete", "/api/site/:id")).toMatchObject({
      method: "DELETE",
      operationId: "deleteSite",
    });
    expect(getApiOperation("full", index, "HEAD", "/api/site/7")).toBeNull();
  });

  it("preserves boolean $ref sibling constraints, deduplicates canonical collisions, and supports 2XX range", async () => {
    const index = await buildOpenApiIndex(
      {
        openapi: "3.1.0",
        info: { title: "Compat", version: "1.0.0" },
        components: {
          schemas: {
            AllowAny: true,
            DenyAll: false,
            BaseItem: { type: "object", properties: { id: { type: "integer" } } },
          },
        },
        paths: {
          "/api/site": {
            post: {
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/AllowAny", type: "integer" },
                  },
                },
              },
              responses: {
                "2XX": {
                  description: "Range success",
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/BaseItem", required: ["id"] },
                    },
                  },
                },
                default: {
                  description: "Fallback error",
                  content: { "application/json": { schema: { type: "string" } } },
                },
              },
            },
          },
          "/api/site/": {
            post: {
              requestBody: {
                required: true,
                content: {
                  "application/json": { schema: { type: "string" } },
                },
              },
              responses: { "200": { description: "dup" } },
            },
          },
          "/api/deny-sibling": {
            post: {
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/DenyAll", type: "string" },
                  },
                },
              },
              responses: { "200": { description: "ok" } },
            },
          },
        },
      },
      {
        resolveTier: () => ({ allowed: true, tier: "full", category: "test" }),
      },
    );

    expect(index.operations).toHaveLength(2);
    expect(index.skippedOperations).toBe(1);
    expect(
      index.warnings?.some((w) =>
        w.includes("Skipped duplicate canonical operation POST /api/site"),
      ),
    ).toBe(true);

    const siteOp = requireOperation(index, "POST", "/api/site");
    expect(siteOp.requestBodySchema).toEqual({ type: "integer" });
    expect(siteOp.responseSchema).toEqual({
      allOf: [{ type: "object", properties: { id: { type: "integer" } } }, { required: ["id"] }],
    });
    expect(requireOperation(index, "POST", "/api/deny-sibling").requestBodySchema).toBe(false);
  });
});
