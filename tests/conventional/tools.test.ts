import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import {
  buildConventionalTools,
  chooseShorterDescription,
  mergeJsonSchemas,
} from "../../src/conventional/tools.js";
import type {
  ApiOperation,
  InstanceOperationSnapshot,
  NormalizedParameter,
} from "../../src/types/contracts.js";

function operation(overrides: Partial<ApiOperation> = {}): ApiOperation {
  return {
    method: "GET",
    path: "/api/open/events",
    tags: [],
    category: "events",
    tier: "readonly",
    parameters: [],
    requestBodyRequired: false,
    ...overrides,
  };
}

function query(
  name: string,
  schema: NormalizedParameter["schema"],
  required = false,
): NormalizedParameter {
  return { name, in: "query", required, schema };
}

function snapshot(
  name: string,
  operations: readonly ApiOperation[] | undefined,
  overrides: Partial<InstanceOperationSnapshot> = {},
): InstanceOperationSnapshot {
  return {
    name,
    permission: "full",
    status: operations === undefined ? "error" : "ready",
    docsStatus: operations === undefined ? "error" : "loaded",
    operations,
    ...overrides,
  };
}

describe("conventional tool aggregation", () => {
  it("keeps required credential-named business fields satisfiable in published body schemas", () => {
    const tools = buildConventionalTools([
      snapshot("prod", [
        operation({
          method: "POST",
          requestBodyRequired: true,
          requestBodySchema: {
            type: "object",
            properties: { token: { type: "integer" }, cookie: { type: "boolean" } },
            required: ["token", "cookie"],
            additionalProperties: false,
            example: { token: "synthetic-canary", cookie: "secret-value" },
          },
        }),
      ]),
    ]);
    const tool = tools[0];
    expect(tool).toBeDefined();
    const validate = new Ajv2020({ strict: false }).compile(tool?.inputSchema ?? {});
    expect(validate({ body: { token: 42, cookie: true } })).toBe(true);
    expect(validate({ body: { token: "42", cookie: true } })).toBe(false);
    expect(JSON.stringify(tool)).not.toContain("secret-value");
  });

  it("registers the union of operations once and keeps names independent of instance order", () => {
    const x = operation({ method: "GET", path: "/api/open/events" });
    const y = operation({ method: "GET", path: "/api/open/site" });
    const z = operation({ method: "POST", path: "/api/open/site" });
    const a = snapshot("a", [x, y, z]);
    const b = snapshot("b", [x, y]);
    const c = snapshot("c", [x, z]);

    const forward = buildConventionalTools([a, b, c]);
    const reverse = buildConventionalTools([c, b, a]);

    expect(forward.map((tool) => tool.operationKey)).toEqual([
      "GET /api/open/events",
      "GET /api/open/site",
      "POST /api/open/site",
    ]);
    expect(forward).toHaveLength(3);
    expect(reverse.map((tool) => tool.name)).toEqual(forward.map((tool) => tool.name));
    expect(new Set(forward.map((tool) => tool.name)).size).toBe(3);
  });

  it("uses deterministic collision-safe names for paths that normalize to the same slug", () => {
    const tools = buildConventionalTools([
      snapshot("a", [operation({ path: "/api/open/a-b" }), operation({ path: "/api/open/a/b" })]),
    ]);

    expect(tools).toHaveLength(2);
    expect(tools[0]?.name).not.toBe(tools[1]?.name);
    expect(tools.map((tool) => tool.name)).toEqual([
      "safeline_get_api_open_a_b_5d469702643c",
      "safeline_get_api_open_a_b_c01df43e26f9",
    ]);
  });

  it("selects the shorter availability wording and ignores instances with unknown state", () => {
    const selected = operation();
    const positive = buildConventionalTools([
      snapshot("alpha", [selected]),
      snapshot("beta", [operation({ path: "/api/open/site" })]),
    ])[0];
    expect(positive?.description).toContain("Available on: alpha");

    const negative = buildConventionalTools([
      snapshot("alpha", [selected]),
      snapshot("beta", [selected]),
      snapshot("gamma", [selected]),
      snapshot("delta", [operation({ path: "/api/open/site" })]),
    ])[0];
    expect(negative?.description).toContain("Unavailable on: delta");

    const unknown = buildConventionalTools([
      snapshot("alpha", [selected]),
      snapshot("broken", undefined),
      snapshot("gamma", [operation({ path: "/api/open/site" })]),
    ])[0];
    expect(unknown?.description).toContain("Available on: alpha");
    expect(unknown?.description).not.toContain("Unavailable on: broken");

    expect(chooseShorterDescription("12345", "abcde")).toBe("12345");
  });

  it("merges parameter and body schemas permissively while preserving shared required fields", () => {
    const [tool] = buildConventionalTools([
      snapshot("old", [
        operation({
          parameters: [
            query("page", { type: "integer", minimum: 1 }, true),
            query("mode", { type: "string", enum: ["a"] }),
          ],
          requestBodySchema: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1 },
              enabled: { type: "boolean" },
            },
            required: ["name", "enabled"],
            additionalProperties: false,
          },
          requestBodyRequired: true,
        }),
      ]),
      snapshot("new", [
        operation({
          parameters: [
            query("page", { type: "integer", minimum: 5, maximum: 20 }),
            query("mode", { type: "string", enum: ["b"] }),
          ],
          requestBodySchema: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 3 },
              count: { type: "integer", maximum: 10 },
            },
            required: ["name"],
            additionalProperties: false,
          },
          requestBodyRequired: false,
        }),
      ]),
    ]);

    expect(tool).toBeDefined();
    const querySchema = tool?.inputSchema.properties["query"];
    expect(querySchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { type: "string", enum: ["a", "b"] },
        page: { type: "integer", minimum: 1 },
      },
    });
    expect(querySchema?.["required"]).toBeUndefined();
    expect(querySchema?.["properties"]).toMatchObject({
      page: { description: "Required on: old" },
    });

    const bodySchema = tool?.inputSchema.properties["body"];
    expect(bodySchema).toMatchObject({
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        enabled: { type: "boolean" },
        count: { type: "integer", maximum: 10 },
      },
      required: ["name"],
    });
    expect(tool?.inputSchema.required).not.toContain("body");
    expect(tool?.description).toContain("Schema details vary by instance");
  });

  it("deduplicates identical schemas and omits redundant availability text", () => {
    const schema = {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    } satisfies Record<string, unknown>;
    const [tool] = buildConventionalTools([
      snapshot("alpha", [operation({ requestBodySchema: schema, requestBodyRequired: true })]),
      snapshot("beta", [operation({ requestBodySchema: schema, requestBodyRequired: true })]),
    ]);

    expect(tool?.description).not.toContain("Available on");
    expect(tool?.description).not.toContain("Unavailable on");
    expect(tool?.description).not.toContain("Schema details vary");
    expect(tool?.inputSchema.required).toContain("body");
  });

  it.each(["oneOf", "anyOf", "allOf"])(
    "preserves nullable %s schemas for bodies and parameters across instances",
    (keyword) => {
      const composite = { [keyword]: [{ type: "string" }] };
      const nullable = { ...composite, nullable: true };
      const ajv = new Ajv2020({ strict: false });

      for (const schemas of [[nullable], [nullable, nullable], [nullable, composite]]) {
        const validate = ajv.compile(mergeJsonSchemas(schemas));
        expect(validate(null)).toBe(true);
        expect(validate("value")).toBe(true);
        expect(validate(42)).toBe(false);

        const [tool] = buildConventionalTools(
          schemas.map((schema, index) =>
            snapshot(String(index), [
              operation({
                parameters: [query("value", schema, true)],
                requestBodySchema: schema,
                requestBodyRequired: true,
              }),
            ]),
          ),
        );
        const validateTool = ajv.compile(tool?.inputSchema ?? {});
        expect(validateTool({ instance: "0", query: { value: null }, body: null })).toBe(true);
        expect(validateTool({ instance: "0", query: { value: "value" }, body: "value" })).toBe(
          true,
        );
        expect(validateTool({ instance: "0", query: { value: 42 }, body: null })).toBe(false);
        expect(validateTool({ instance: "0", query: { value: null }, body: 42 })).toBe(false);
      }
    },
  );

  it.each([false, true])(
    "generates missing path arguments from placeholders (partial declarations: %s)",
    (partialDeclarations) => {
      const [tool] = buildConventionalTools([
        snapshot("a", [
          operation({
            path: "/api/open/site/{id}/{file}",
            parameters: partialDeclarations
              ? [{ name: "id", in: "path", required: true, schema: { type: "integer" } }]
              : [],
          }),
        ]),
      ]);

      expect(tool?.inputSchema.required).toContain("path");
      expect(tool?.inputSchema.properties["path"]).toMatchObject({
        required: ["id", "file"],
        properties: {
          id: { type: partialDeclarations ? "integer" : "string" },
          file: { type: "string" },
        },
        additionalProperties: false,
      });
      const validate = new Ajv2020({ strict: false }).compile(tool?.inputSchema ?? {});
      const path = { id: partialDeclarations ? 7 : "7", file: "index.html" };
      expect(validate({ path })).toBe(true);
      expect(validate({})).toBe(false);
      expect(validate({ path: { id: path.id } })).toBe(false);
      expect(validate({ path: { ...path, unknown: "value" } })).toBe(false);
    },
  );

  it("merges booleans, type unions, and incompatible complex constraints conservatively", () => {
    expect(mergeJsonSchemas([true, { type: "string" }])).toEqual({});
    expect(mergeJsonSchemas([false, { type: "string" }])).toEqual({ type: "string" });
    expect(
      mergeJsonSchemas([
        { type: "string", pattern: "^a", minLength: 2 },
        { type: ["integer", "null"], pattern: "^b", minLength: 1 },
      ]),
    ).toEqual({ type: ["integer", "null", "string"], minLength: 1 });
    expect(
      mergeJsonSchemas([
        { oneOf: [{ type: "string" }, { type: "integer" }] },
        { oneOf: [{ type: "boolean" }] },
      ]),
    ).toEqual({});
    expect(
      mergeJsonSchemas([
        { type: "string", enum: ["a"], nullable: true },
        { type: "string", enum: ["b"] },
      ]),
    ).toEqual({ type: ["null", "string"], enum: ["a", "b", null] });
    expect(mergeJsonSchemas([{ type: "string", const: "a", nullable: true }])).toEqual({
      type: ["string", "null"],
      enum: ["a", null],
    });
  });

  it("does not require a parameter that is absent from a supported instance", () => {
    const [tool] = buildConventionalTools([
      snapshot("old", [operation({ parameters: [] })]),
      snapshot("new", [operation({ parameters: [query("page", { type: "integer" }, true)] })]),
    ]);

    const querySchema = tool?.inputSchema.properties["query"];
    expect(querySchema?.["required"]).toBeUndefined();
    expect(tool?.inputSchema.required ?? []).not.toContain("query");
    expect(querySchema?.["properties"]).toMatchObject({
      page: { type: "integer", description: "Available on: new" },
    });
  });

  it("keeps absent object properties permissive when another schema allows them", () => {
    const merged = mergeJsonSchemas([
      { type: "object", properties: { value: { type: "integer" } } },
      { type: "object" },
    ]);

    expect(merged).toMatchObject({ type: "object", properties: { value: {} } });
  });

  it("publishes bounded shared examples and defaults without changing validation", () => {
    const parameter = {
      ...query("page", { type: "integer", default: 1 }),
      example: 2,
    };
    const [tool] = buildConventionalTools([
      snapshot("a", [operation({ parameters: [parameter] })]),
    ]);
    const querySchema = tool?.inputSchema.properties["query"] as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(querySchema.properties["page"]).toMatchObject({ default: 1, example: 2 });
  });

  it("redacts credentials in shared examples, defaults, and nested schemas", () => {
    const secret = "synthetic-schema-secret-gwnq9x";
    const [tool] = buildConventionalTools(
      [
        snapshot("a", [
          operation({
            description: `Metadata ${secret}`,
            parameters: [
              {
                ...query("value", { type: "string", default: `prefix-${secret}` }),
                example: secret,
                description: `Use ${secret}`,
              },
            ],
            requestBodySchema: { type: "string", example: `nested-${secret}` },
          }),
        ]),
      ],
      [secret],
    );
    const serialized = JSON.stringify(tool);
    expect(serialized).not.toContain(secret);
    expect(tool?.inputSchema.properties["query"]?.["properties"]).toMatchObject({
      value: { default: "prefix-[REDACTED]", example: "[REDACTED]" },
    });
    expect(tool?.inputSchema.properties["body"]).toMatchObject({ example: "nested-[REDACTED]" });
    const nested = buildConventionalTools(
      [
        snapshot("a", [
          operation({
            parameters: [
              query("count", { type: "integer", minimum: 0 }),
              {
                ...query("settings", {
                  type: "object",
                  properties: { enabled: { type: "boolean" } },
                  example: { token: secret },
                }),
                description: `Use ${secret}`,
              },
            ],
          }),
        ]),
      ],
      [secret],
    );
    expect(nested[0]?.inputSchema.properties["query"]).toMatchObject({
      properties: {
        count: { type: "integer", minimum: 0 },
        settings: {
          type: "object",
          properties: { enabled: { type: "boolean" } },
          example: { token: "[REDACTED]" },
        },
      },
    });
    expect(JSON.stringify(nested)).not.toContain(secret);
    const bearer = "synthetic-upstream-secret";
    const [credentialTool] = buildConventionalTools([
      snapshot("a", [
        operation({
          parameters: [
            {
              ...query("credential", { type: "string", default: `Bearer ${bearer}` }),
              example: `Bearer ${bearer}`,
            },
          ],
        }),
      ]),
    ]);
    expect(JSON.stringify(credentialTool)).not.toContain(bearer);
    expect(credentialTool?.inputSchema.properties["query"]?.["properties"]).toMatchObject({
      credential: { default: "Bearer [REDACTED]", example: "Bearer [REDACTED]" },
    });
  });

  it("publishes only shared non-default serialization hints", () => {
    const [tool] = buildConventionalTools([
      snapshot("a", [
        operation({
          parameters: [
            {
              ...query("ids", {
                type: "array",
                items: { type: "string" },
              }),
              style: "form",
              explode: false,
              allowReserved: true,
            },
            { ...query("plain", { type: "string" }), style: "form", explode: true },
          ],
        }),
      ]),
    ]);
    const properties = tool?.inputSchema.properties["query"]?.["properties"] as
      | Record<string, Record<string, unknown>>
      | undefined;
    expect(properties?.["ids"]?.["description"]).toContain(
      'Serialization: {"allowReserved":true,"explode":false}.',
    );
    expect(properties?.["plain"]?.["description"]).toBeUndefined();
  });

  it("publishes recursive JSON Schema 2020-12 compatible definitions", () => {
    const [tool] = buildConventionalTools([
      snapshot("a", [
        operation({
          requestBodySchema: {
            type: "object",
            properties: {
              count: { type: "integer", minimum: 0, exclusiveMinimum: true },
              label: { type: "string", nullable: true },
              nested: {
                type: "object",
                properties: { flag: { type: "string", nullable: true } },
              },
              choice: { oneOf: [{ type: "string" }], nullable: true },
            },
          },
        }),
      ]),
    ]);

    const body = tool?.inputSchema.properties["body"];
    const properties = body?.["properties"];
    expect(properties).toMatchObject({
      count: { type: "integer", exclusiveMinimum: 0 },
      label: { type: ["string", "null"] },
      nested: { properties: { flag: { type: ["string", "null"] } } },
      choice: { anyOf: [{ oneOf: [{ type: "string" }] }, { type: "null" }] },
    });
    expect(properties).not.toHaveProperty("label.nullable");

    const ajv = new Ajv2020({ strict: false });
    expect(() => ajv.compile(tool?.inputSchema ?? {})).not.toThrow();
  });

  it("keeps required instance selection when multiple instances are configured", () => {
    const [single] = buildConventionalTools([snapshot("only", [operation()])]);
    expect(single?.inputSchema.required ?? []).not.toContain("instance");
    expect(single?.inputSchema.properties["instance"]).toMatchObject({ enum: ["only"] });

    const [multi] = buildConventionalTools([
      snapshot("a", [operation()]),
      snapshot("b", [operation()]),
    ]);
    expect(multi?.inputSchema.required).toContain("instance");
    expect(multi?.inputSchema.properties["instance"]).toMatchObject({ enum: ["a", "b"] });
  });
});
