import { describe, expect, it } from "vitest";
import {
  normalizeValueForValidation,
  ParameterSerializationError,
  prepareHeaderParameter,
  prepareQueryParameters,
  serializeConventionalPath,
} from "../../src/security/parameter-serialization.js";
import {
  RequestGuardError,
  type TierCheckResult,
  validateAndPrepareRequest,
} from "../../src/security/request-guard.js";
import type {
  HttpMethod,
  NormalizedOperation,
  NormalizedParameter,
  OpenApiIndex,
} from "../../src/types/contracts.js";

function makeOperation(
  method: HttpMethod,
  path: string,
  parameters: readonly NormalizedParameter[] = [],
): NormalizedOperation {
  return {
    method,
    path,
    operationKey: `${method} ${path}`,
    tags: [],
    parameters,
    requestBodyRequired: false,
    tier: "full",
    category: "test",
  };
}

function makeIndex(operations: readonly NormalizedOperation[]): OpenApiIndex {
  return {
    basePath: "/api",
    totalDiscovered: operations.length,
    operations,
    byKey: new Map(operations.map((operation) => [operation.operationKey, operation])),
  };
}

const allowFull = (): TierCheckResult => ({ allowed: true, tier: "full" });

function prepare(index: OpenApiIndex, request: unknown) {
  return validateAndPrepareRequest({
    request,
    permission: "full",
    index,
    allowedTierCheck: allowFull,
  });
}

function expectGuardCode(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(RequestGuardError);
    expect((error as RequestGuardError).code).toBe(code);
    return;
  }
  throw new Error(`Expected RequestGuardError with code ${code}`);
}

function queryOperation(
  parameters: readonly NormalizedParameter[],
  path: string = "/api/open/search",
): OpenApiIndex {
  return makeIndex([makeOperation("GET", path, parameters)]);
}

describe("query parameter serialization", () => {
  it("normalizes nested values without coercing ambiguous or unsafe numeric strings", () => {
    const schema = {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "integer" } },
        count: { type: "number" },
        enabled: { type: "boolean" },
      },
    };
    expect(
      normalizeValueForValidation(schema, {
        ids: ["1", "001"],
        count: "1.5",
        enabled: "true",
        unknown: "2",
      }),
    ).toEqual({ ids: [1, "001"], count: 1.5, enabled: true, unknown: "2" });
    expect(normalizeValueForValidation({ type: "integer" }, "9007199254740992")).toBe(
      "9007199254740992",
    );
    expect(normalizeValueForValidation({ type: ["string", "integer"] }, "4")).toBe(4);
    expect(normalizeValueForValidation({ type: "number" }, "not-a-number")).toBe("not-a-number");
    expect(normalizeValueForValidation({ type: "string" }, false)).toBe(false);
    expect(normalizeValueForValidation({ type: "boolean" }, "false")).toBe(false);
    const recursive: Record<string, unknown> = { type: "object", properties: {} };
    (recursive["properties"] as Record<string, unknown>)["child"] = recursive;
    expect(normalizeValueForValidation(recursive, { child: { child: { value: 1 } } })).toEqual({
      child: { child: { value: 1 } },
    });
    const combined = { anyOf: [{ type: "array", items: { type: "integer" } }, true] };
    expect(normalizeValueForValidation(combined, ["2"])).toEqual([2]);
    expect(normalizeValueForValidation({ type: "string" }, undefined)).toBeUndefined();
    expect(normalizeValueForValidation({ type: "string" }, null)).toBeNull();
  });
  it("uses form/explode=true defaults and preserves 0, false, empty strings, and undefined omission", () => {
    const index = queryOperation([
      { name: "count", in: "query", required: false, schema: { type: "integer" } },
      { name: "flag", in: "query", required: false, schema: { type: "boolean" } },
      { name: "empty", in: "query", required: false, schema: { type: "string" } },
      { name: "missing", in: "query", required: false, schema: { type: "string" } },
      {
        name: "ids",
        in: "query",
        required: false,
        schema: { type: "array", items: { type: "integer" } },
      },
    ]);
    const result = prepare(index, {
      method: "GET",
      path: "/api/open/search",
      query: { count: 0, flag: false, empty: "", missing: undefined, ids: [3, 4] },
    });
    expect(result.query).toEqual({
      count: ["0"],
      flag: ["false"],
      empty: [""],
      ids: ["3", "4"],
    });
    expect("missing" in result.query).toBe(false);
  });

  it("omits empty arrays while still validating their items", () => {
    const index = queryOperation([
      {
        name: "ids",
        in: "query",
        required: false,
        schema: { type: "array", items: { type: "integer", minimum: 1 } },
      },
    ]);
    const empty = prepare(index, {
      method: "GET",
      path: "/api/open/search",
      query: { ids: [] },
    });
    expect(empty.query).toEqual({});
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        query: { ids: [0] },
      }),
    ).toThrow(/Query validation failed/);
  });

  it("serializes form arrays as CSV when explode=false, and space/pipe delimited arrays", () => {
    const index = queryOperation([
      {
        name: "csv",
        in: "query",
        required: false,
        style: "form",
        explode: false,
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "space",
        in: "query",
        required: false,
        style: "spaceDelimited",
        explode: false,
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "pipe",
        in: "query",
        required: false,
        style: "pipeDelimited",
        explode: false,
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "tab",
        in: "query",
        required: false,
        style: "tabDelimited",
        explode: false,
        schema: { type: "array", items: { type: "string" } },
      },
    ]);
    const result = prepare(index, {
      method: "GET",
      path: "/api/open/search",
      query: { csv: ["a", "b"], space: ["3", "4", "5"], pipe: ["x", "y"], tab: ["u", "v"] },
    });
    expect(result.query).toEqual({
      csv: ["a,b"],
      space: ["3%204%205"],
      pipe: ["x|y"],
      tab: ["u%09v"],
    });
  });

  it("serializes deepObject and form object parameters", () => {
    const index = queryOperation([
      {
        name: "filter",
        in: "query",
        required: false,
        style: "deepObject",
        explode: true,
        schema: { type: "object", properties: { role: { type: "string" } } },
      },
      {
        name: "profile",
        in: "query",
        required: false,
        style: "form",
        explode: true,
        schema: { type: "object" },
      },
      {
        name: "flat",
        in: "query",
        required: false,
        style: "form",
        explode: false,
        schema: { type: "object" },
      },
    ]);
    const result = prepare(index, {
      method: "GET",
      path: "/api/open/search",
      query: {
        filter: { role: "admin", name: "A B" },
        profile: { role: "admin" },
        flat: { role: "admin", name: "zeta" },
      },
    });
    expect(result.query).toEqual({
      "filter[role]": ["admin"],
      "filter[name]": ["A%20B"],
      role: ["admin"],
      flat: ["role,admin,name,zeta"],
    });
  });

  it("rejects unsupported style/explode combinations with UNSUPPORTED_SERIALIZATION", () => {
    const index = queryOperation([
      {
        name: "space",
        in: "query",
        required: false,
        style: "spaceDelimited",
        explode: true,
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "deep",
        in: "query",
        required: false,
        style: "deepObject",
        explode: false,
        schema: { type: "object" },
      },
      {
        name: "scalar",
        in: "query",
        required: false,
        style: "pipeDelimited",
        explode: false,
        schema: { type: "string" },
      },
    ]);
    expectGuardCode(
      () =>
        prepare(index, {
          method: "GET",
          path: "/api/open/search",
          query: { space: ["a"] },
        }),
      "UNSUPPORTED_SERIALIZATION",
    );
    expectGuardCode(
      () =>
        prepare(index, {
          method: "GET",
          path: "/api/open/search",
          query: { deep: { a: "b" } },
        }),
      "UNSUPPORTED_SERIALIZATION",
    );
    expectGuardCode(
      () =>
        prepare(index, {
          method: "GET",
          path: "/api/open/search",
          query: { scalar: "x" },
        }),
      "UNSUPPORTED_SERIALIZATION",
    );
  });

  it("encodes percent and Unicode values without allowing query or fragment injection", () => {
    const index = queryOperation([
      { name: "plain", in: "query", required: false, schema: { type: "string" } },
      {
        name: "reserved",
        in: "query",
        required: false,
        allowReserved: true,
        schema: { type: "string" },
      },
    ]);
    const result = prepare(index, {
      method: "GET",
      path: "/api/open/search",
      query: {
        plain: "a b/中%",
        reserved: "abc:/?#[]@!$&'()*+,;=%中",
      },
    });
    expect(result.query["plain"]).toEqual(["a%20b%2F%E4%B8%AD%25"]);
    expect(result.query["reserved"]).toEqual(["abc:/%3F%23[]@!$%26'()*+,;%3D%25%E4%B8%AD"]);
    expect(
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        query: { plain: "café\u{1f600}" },
      }).query["plain"],
    ).toEqual(["caf%C3%A9%F0%9F%98%80"]);
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        query: { plain: "\ud800" },
      }),
    ).toThrow(/unpaired surrogate/);
  });

  it("rejects unsupported values and every invalid array/object style combination", () => {
    const invalid: readonly [NormalizedParameter, unknown][] = [
      [{ name: "v", in: "query", required: false, style: "matrix", schema: true }, "x"],
      [
        {
          name: "v",
          in: "query",
          required: false,
          style: "pipeDelimited",
          explode: true,
          schema: { type: "array", items: { type: "string" } },
        },
        ["a"],
      ],
      [
        {
          name: "v",
          in: "query",
          required: false,
          style: "tabDelimited",
          explode: true,
          schema: { type: "array", items: { type: "string" } },
        },
        ["a"],
      ],
      [
        {
          name: "v",
          in: "query",
          required: false,
          style: "deepObject",
          schema: { type: "object" },
        },
        ["a"],
      ],
      [{ name: "v", in: "query", required: false, schema: { type: "array" } }, [{}]],
      [{ name: "v", in: "query", required: false, schema: true }, 1n],
      [{ name: "v", in: "query", required: false, schema: { type: "object" } }, { nested: {} }],
      [
        {
          name: "v",
          in: "query",
          required: false,
          style: "deepObject",
          schema: { type: "object" },
        },
        { nested: [] },
      ],
      [
        {
          name: "v",
          in: "query",
          required: false,
          style: "form",
          explode: false,
          schema: { type: "object" },
        },
        { nested: {} },
      ],
      [
        {
          name: "v",
          in: "query",
          required: false,
          style: "pipeDelimited",
          schema: { type: "object" },
        },
        { nested: false },
      ],
    ];
    for (const [index, [parameter, value]] of invalid.entries()) {
      const operation = makeOperation("GET", "/api/open/search", [parameter]);
      expect(
        () => prepareQueryParameters({ v: value }, operation),
        `invalid case ${index}`,
      ).toThrow();
    }
    const operation = makeOperation("GET", "/api/open/search", [
      { name: "v", in: "query", required: false, schema: { type: "object" } },
    ]);
    expect(prepareQueryParameters({ v: { a: null, b: "x,y" } }, operation).wire).toEqual({
      a: [""],
      b: ["x%2Cy"],
    });
  });

  it("does not treat ambiguous numeric strings as numbers", () => {
    const index = queryOperation([
      { name: "int", in: "query", required: false, schema: { type: "integer" } },
      { name: "num", in: "query", required: false, schema: { type: "number" } },
    ]);
    const accepted = prepare(index, {
      method: "GET",
      path: "/api/open/search",
      query: { int: "2", num: "3.5" },
    });
    expect(accepted.query).toEqual({ int: ["2"], num: ["3.5"] });

    for (const value of ["001", "1e3", "0x10"]) {
      expect(() =>
        prepare(index, {
          method: "GET",
          path: "/api/open/search",
          query: { int: value },
        }),
      ).toThrow(/Query validation failed/);
    }
  });

  it("accepts null only for nullable schemas and serializes it as an empty wire value", () => {
    const index = queryOperation([
      {
        name: "note",
        in: "query",
        required: false,
        schema: { type: "string", nullable: true },
      },
      { name: "plain", in: "query", required: false, schema: { type: "string" } },
    ]);
    const result = prepare(index, {
      method: "GET",
      path: "/api/open/search",
      query: { note: null },
    });
    expect(result.query).toEqual({ note: [""] });
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        query: { plain: null },
      }),
    ).toThrow(/Query validation failed/);
  });

  it("rejects unknown query keys even when the operation declares no query parameters", () => {
    const index = queryOperation([]);
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        query: { extra: "1" },
      }),
    ).toThrow(/Unknown query parameter/);
  });

  it("keeps correction hints bounded for long or unusual query declarations", () => {
    for (const names of [["line\nbreak"], Array.from({ length: 9 }, (_, i) => `field${i}`)]) {
      const operation = makeOperation(
        "GET",
        "/api/open/search",
        names.map((name) => ({
          name,
          in: "query",
          required: false,
          schema: { type: "string" },
        })),
      );
      expect(() => prepareQueryParameters({ unknown: 1 }, operation)).toThrow(
        /Check the query parameters declared by this instance\.$/,
      );
    }
  });

  it("rejects exploded-object wire collisions with declared scalar constraints", () => {
    const index = queryOperation([
      { name: "limit", in: "query", required: false, schema: { type: "integer", maximum: 10 } },
      {
        name: "filter",
        in: "query",
        required: false,
        style: "form",
        explode: true,
        schema: { type: "object", properties: { limit: { type: "string" } } },
      },
    ]);
    expectGuardCode(
      () =>
        prepare(index, {
          method: "GET",
          path: "/api/open/search",
          query: { filter: { limit: "999" } },
        }),
      "UNSUPPORTED_SERIALIZATION",
    );
    expectGuardCode(
      () =>
        prepare(index, {
          method: "GET",
          path: "/api/open/search",
          query: { limit: "10", filter: { limit: "1" } },
        }),
      "UNSUPPORTED_SERIALIZATION",
    );
  });

  it("rejects deepObject wire-key collisions in either declaration order", () => {
    const nested: NormalizedParameter = {
      name: "filter",
      in: "query",
      required: false,
      style: "deepObject",
      explode: true,
      schema: { type: "object", properties: { limit: { type: "string" } } },
    };
    const scalar: NormalizedParameter = {
      name: "filter[limit]",
      in: "query",
      required: false,
      schema: { type: "integer", maximum: 10 },
    };
    for (const parameters of [
      [nested, scalar],
      [scalar, nested],
    ] as const) {
      const index = queryOperation(parameters);
      expectGuardCode(
        () =>
          prepare(index, {
            method: "GET",
            path: "/api/open/search",
            query: { "filter[limit]": 1, filter: { limit: "999" } },
          }),
        "UNSUPPORTED_SERIALIZATION",
      );
    }
  });
});

describe("parameter content and conventional paths", () => {
  it("serializes declared JSON content instead of treating an object as form data", () => {
    const index = queryOperation([
      {
        name: "filter",
        in: "query",
        required: false,
        parameterMediaType: "application/json",
        schema: { type: "object", properties: { name: { type: "string" } } },
      },
    ]);
    expect(
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        query: { filter: { name: "a b" } },
      }).query,
    ).toEqual({ filter: ["%7B%22name%22%3A%22a%20b%22%7D"] });
  });

  it("validates and transmits identical JSON value types", () => {
    const index = queryOperation([
      {
        name: "filter",
        in: "query",
        required: false,
        parameterMediaType: "application/json",
        schema: { type: "object", properties: { limit: { type: "integer" } } },
      },
      {
        name: "count",
        in: "query",
        required: false,
        parameterMediaType: "application/json",
        schema: { type: "integer" },
      },
    ]);
    for (const query of [{ filter: { limit: "2" } }, { count: "2" }]) {
      expect(() => prepare(index, { method: "GET", path: "/api/open/search", query })).toThrow(
        /Query validation failed/,
      );
    }
    expect(
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        query: { filter: { limit: 2 }, count: 3 },
      }).query,
    ).toEqual({ filter: ["%7B%22limit%22%3A2%7D"], count: ["3"] });
  });

  it("rejects unsupported content media types and Swagger collection styles", () => {
    for (const parameter of [
      {
        name: "filter",
        in: "query",
        required: false,
        parameterMediaType: "application/xml",
        schema: { type: "object" },
      },
      {
        name: "tags",
        in: "query",
        required: false,
        style: "unsupported-collection-multi",
        schema: { type: "array", items: { type: "string" } },
      },
    ] as const) {
      const index = queryOperation([parameter]);
      expectGuardCode(
        () =>
          prepare(index, {
            method: "GET",
            path: "/api/open/search",
            query: { [parameter.name]: parameter.name === "filter" ? { x: "y" } : ["a"] },
          }),
        "UNSUPPORTED_SERIALIZATION",
      );
    }
  });

  it("rejects unserializable JSON content and accepts JSON-compatible media types", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(() =>
      prepareQueryParameters(
        { v: circular },
        makeOperation("GET", "/api/open/search", [
          {
            name: "v",
            in: "query",
            required: false,
            parameterMediaType: "application/json",
            schema: true,
          },
        ]),
      ),
    ).toThrow(/JSON-serializable/);
    expect(
      prepareQueryParameters(
        { v: [1, false] },
        makeOperation("GET", "/api/open/search", [
          {
            name: "v",
            in: "query",
            required: false,
            parameterMediaType: "application/problem+json; charset=utf-8",
            schema: true,
          },
        ]),
      ).wire["v"],
    ).toEqual(["%5B1%2Cfalse%5D"]);
  });

  it("serializes raw conventional path values once for label and matrix styles", () => {
    for (const [style, expected] of [
      ["simple", "a%20b%2Fc"],
      ["label", ".a%20b%2Fc"],
      ["matrix", ";id=a%20b%2Fc"],
    ] as const) {
      const operation = makeOperation("GET", "/api/open/site/{id}", [
        { name: "id", in: "path", required: true, style, schema: { type: "string" } },
      ]);
      expect(serializeConventionalPath(operation, { id: "a b/c" })).toBe(
        `/api/open/site/${expected}`,
      );
    }

    const operation = makeOperation("GET", "/api/open/site/{id}", []);
    expect(serializeConventionalPath(operation, { id: "simple" })).toBe("/api/open/site/simple");
    for (const [style, explode, expected] of [
      ["label", true, ".a.b"],
      ["label", false, ".a,b"],
      ["matrix", true, ";id=a;id=b"],
      ["matrix", false, ";id=a,b"],
    ] as const) {
      expect(
        serializeConventionalPath(
          makeOperation("GET", "/{id}", [
            {
              name: "id",
              in: "path",
              required: true,
              style,
              explode,
              schema: { type: "array", items: { type: "string" } },
            },
          ]),
          { id: ["a", "b"] },
        ),
      ).toBe(`/${expected}`);
    }

    const labelOperation = makeOperation("GET", "/api/open/site/{id}", [
      {
        name: "id",
        in: "path",
        required: true,
        style: "label",
        explode: true,
        schema: { type: "array", maxItems: 2, items: { type: "string" } },
      },
    ]);
    const labelPath = serializeConventionalPath(labelOperation, { id: ["a.b", "c"] });
    expect(labelPath).toBe("/api/open/site/.a%2Eb.c");
    expect(prepare(makeIndex([labelOperation]), { method: "GET", path: labelPath })).toMatchObject({
      resolvedPath: labelPath,
    });
  });
});

describe("path parameter serialization", () => {
  it("keeps simple path values verbatim in resolvedPath", () => {
    const index = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", [
        { name: "id", in: "path", required: true, schema: { type: "integer", minimum: 1 } },
      ]),
    ]);
    const result = prepare(index, { method: "GET", path: "/api/open/site/42" });
    expect(result.resolvedPath).toBe("/api/open/site/42");
  });

  it("supports label and matrix scalars without decoding the concrete path", () => {
    const labelIndex = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", [
        {
          name: "id",
          in: "path",
          required: true,
          style: "label",
          explode: false,
          schema: { type: "string", pattern: "^[a-z]+$" },
        },
      ]),
    ]);
    const label = prepare(labelIndex, { method: "GET", path: "/api/open/site/.safe" });
    expect(label.resolvedPath).toBe("/api/open/site/.safe");

    const matrixIndex = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", [
        {
          name: "id",
          in: "path",
          required: true,
          style: "matrix",
          explode: false,
          schema: { type: "integer" },
        },
      ]),
    ]);
    const matrix = prepare(matrixIndex, { method: "GET", path: "/api/open/site/;id=42" });
    expect(matrix.resolvedPath).toBe("/api/open/site/;id=42");
    expectGuardCode(
      () => prepare(matrixIndex, { method: "GET", path: "/api/open/site/42" }),
      "UNSUPPORTED_SERIALIZATION",
    );
  });

  it("supports simple, label, and matrix arrays using their separators", () => {
    const simpleIndex = makeIndex([
      makeOperation("GET", "/api/open/list/{ids}", [
        {
          name: "ids",
          in: "path",
          required: true,
          style: "simple",
          schema: { type: "array", items: { type: "integer" } },
        },
      ]),
    ]);
    expect(prepare(simpleIndex, { method: "GET", path: "/api/open/list/1,2" }).resolvedPath).toBe(
      "/api/open/list/1,2",
    );

    const labelIndex = makeIndex([
      makeOperation("GET", "/api/open/list/{ids}", [
        {
          name: "ids",
          in: "path",
          required: true,
          style: "label",
          explode: true,
          schema: { type: "array", items: { type: "integer" } },
        },
      ]),
    ]);
    expect(prepare(labelIndex, { method: "GET", path: "/api/open/list/.1.2" }).resolvedPath).toBe(
      "/api/open/list/.1.2",
    );

    const matrixIndex = makeIndex([
      makeOperation("GET", "/api/open/list/{ids}", [
        {
          name: "ids",
          in: "path",
          required: true,
          style: "matrix",
          explode: true,
          schema: { type: "array", items: { type: "integer" } },
        },
      ]),
    ]);
    expect(
      prepare(matrixIndex, { method: "GET", path: "/api/open/list/;ids=1;ids=2" }).resolvedPath,
    ).toBe("/api/open/list/;ids=1;ids=2");
  });

  it("rejects object path parameters and allowReserved outside query", () => {
    const objectIndex = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", [
        { name: "id", in: "path", required: true, schema: { type: "object" } },
      ]),
    ]);
    expectGuardCode(
      () => prepare(objectIndex, { method: "GET", path: "/api/open/site/42" }),
      "UNSUPPORTED_SERIALIZATION",
    );

    const reservedIndex = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", [
        {
          name: "id",
          in: "path",
          required: true,
          allowReserved: true,
          schema: { type: "string" },
        },
      ]),
    ]);
    expectGuardCode(
      () => prepare(reservedIndex, { method: "GET", path: "/api/open/site/a" }),
      "UNSUPPORTED_SERIALIZATION",
    );
  });

  it("rejects unsupported path forms and object array items before dispatch", () => {
    const unsupported = makeOperation("GET", "/api/open/site/{id}", [
      { name: "id", in: "path", required: true, style: "form", schema: { type: "string" } },
    ]);
    expect(() => serializeConventionalPath(unsupported, { id: "x" })).toThrow(/unsupported style/);
    for (const [style, value] of [
      ["simple", "x"],
      ["label", "x"],
      ["matrix", "x"],
      ["matrix", ";other=1"],
      ["matrix", ";id=1;id=2"],
    ] as const) {
      const operation = makeOperation("GET", "/api/open/site/{id}", [
        { name: "id", in: "path", required: true, style, schema: { type: "integer" } },
      ]);
      if (style === "simple" && value === "x") {
        expect(() =>
          prepare(makeIndex([operation]), { method: "GET", path: "/api/open/site/x" }),
        ).toThrow();
      } else {
        expect(() =>
          prepare(makeIndex([operation]), { method: "GET", path: `/api/open/site/${value}` }),
        ).toThrow();
      }
    }
    expectGuardCode(
      () =>
        prepare(
          makeIndex([
            makeOperation("GET", "/api/open/list/{ids}", [
              {
                name: "ids",
                in: "path",
                required: true,
                schema: { type: "array", items: { type: "object" } },
              },
            ]),
          ]),
          { method: "GET", path: "/api/open/list/1,2" },
        ),
      "UNSUPPORTED_SERIALIZATION",
    );
    for (const value of [undefined, null, "", [], [null], [{}]] as const) {
      expect(() =>
        serializeConventionalPath(makeOperation("GET", "/{id}", []), { id: value }),
      ).toThrow();
    }
  });

  it("validates scalar path escapes and matrix form edge cases", () => {
    const escaped = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", [
        {
          name: "id",
          in: "path",
          required: true,
          schema: { type: "integer", minimum: 1 },
        },
      ]),
    ]);
    expect(prepare(escaped, { method: "GET", path: "/api/open/site/%34%32" }).resolvedPath).toBe(
      "/api/open/site/%34%32",
    );
    for (const [explode, path, expectedCode] of [
      [false, ";ids", "SCHEMA_VALIDATION_FAILED"],
      [false, ";ids=1;ids=2", "UNSUPPORTED_SERIALIZATION"],
      [true, "plain", "UNSUPPORTED_SERIALIZATION"],
      [true, ";other=1", "UNSUPPORTED_SERIALIZATION"],
    ] as const) {
      expectGuardCode(
        () =>
          prepare(
            makeIndex([
              makeOperation("GET", "/api/open/list/{ids}", [
                {
                  name: "ids",
                  in: "path",
                  required: true,
                  style: "matrix",
                  explode,
                  schema: { type: "array", items: { type: "integer" } },
                },
              ]),
            ]),
            { method: "GET", path: `/api/open/list/${path}` },
          ),
        expectedCode,
      );
    }
    expect(
      prepare(
        makeIndex([
          makeOperation("GET", "/api/open/list/{ids}", [
            {
              name: "ids",
              in: "path",
              required: true,
              style: "matrix",
              explode: false,
              schema: { type: "array", items: { type: "string" } },
            },
          ]),
        ]),
        { method: "GET", path: "/api/open/list/;ids=a,b" },
      ).resolvedPath,
    ).toBe("/api/open/list/;ids=a,b");
  });

  it("splits wire path delimiters before percent-decoding item data", () => {
    const index = makeIndex([
      makeOperation("GET", "/api/open/list/{ids}", [
        {
          name: "ids",
          in: "path",
          required: true,
          schema: {
            type: "array",
            maxItems: 2,
            items: { type: "string", minLength: 3 },
          },
        },
      ]),
    ]);
    expect(
      prepare(index, { method: "GET", path: "/api/open/list/aaa%2Cbbb,ccc" }).resolvedPath,
    ).toBe("/api/open/list/aaa%2Cbbb,ccc");
    const multiple = makeIndex([
      makeOperation("GET", "/api/open/list/{ids}", [
        {
          name: "ids",
          in: "path",
          required: true,
          schema: { type: "array", maxItems: 2, items: { type: "string" } },
        },
      ]),
    ]);
    expect(() => prepare(multiple, { method: "GET", path: "/api/open/list/aaa,bbb,ccc" })).toThrow(
      /Path parameter validation failed.*\/ids/,
    );
    expectGuardCode(
      () => prepare(index, { method: "GET", path: "/api/open/list/%E0%A4%A,x" }),
      "INVALID_PATH",
    );
  });

  it("normalizes boolean and array schemas through malformed combinator branches", () => {
    expect(normalizeValueForValidation({ type: "boolean", enum: ["true"] }, "maybe")).toBe("maybe");
    expect(normalizeValueForValidation({ type: "boolean", enum: ["true"] }, "true")).toBe(true);
    expect(normalizeValueForValidation({ allOf: [{ type: "boolean" }] }, "true")).toBe(true);
    expect(normalizeValueForValidation({ anyOf: [7, { type: "boolean" }] }, "true")).toBe(true);
    expect(normalizeValueForValidation({ allOf: [{ type: "boolean" }, 7] }, "true")).toBe(true);
    expect(normalizeValueForValidation({ type: "array", items: false }, ["1", "2"])).toEqual([
      "1",
      "2",
    ]);
    expect(
      normalizeValueForValidation({ type: "array", items: { type: "integer" } }, ["2", "x"]),
    ).toEqual([2, "x"]);
    expect(
      normalizeValueForValidation({ allOf: [{ type: "array", items: { type: "integer" } }, 7] }, [
        "3",
      ]),
    ).toEqual([3]);
    expect(
      normalizeValueForValidation(
        { type: "object", properties: { flag: { type: "boolean" }, count: { type: "integer" } } },
        { flag: "true", count: "3", extra: "4" },
      ),
    ).toEqual({ flag: true, count: 3, extra: "4" });
    const circular: Record<string, unknown> = { type: "object", properties: {} };
    const circularProperties = circular["properties"];
    if (typeof circularProperties !== "object" || circularProperties === null) {
      throw new Error("Expected a properties object");
    }
    (circularProperties as Record<string, unknown>)["child"] = circular;
    expect(normalizeValueForValidation(circular, { child: { child: { flag: "true" } } })).toEqual({
      child: { child: { flag: "true" } },
    });
    expect(normalizeValueForValidation(true, ["1"])).toEqual(["1"]);
    expect(normalizeValueForValidation({ type: ["array", 7], items: 7 }, ["2"])).toEqual(["2"]);
  });

  it("rejects unsupported and malformed path parameter descriptors", () => {
    const makePathIndex = (parameter: NormalizedParameter) =>
      makeIndex([makeOperation("GET", "/api/open/list/{ids}", [parameter])]);
    expectGuardCode(
      () =>
        prepare(
          makePathIndex({
            name: "ids",
            in: "path",
            required: true,
            style: "pipeDelimited",
            schema: { type: "string" },
          }),
          { method: "GET", path: "/api/open/list/a" },
        ),
      "UNSUPPORTED_SERIALIZATION",
    );
    expectGuardCode(
      () =>
        prepare(
          makePathIndex({
            name: "ids",
            in: "path",
            required: true,
            style: "label",
            schema: { type: "array", items: { type: "string" } },
          }),
          { method: "GET", path: "/api/open/list/a,b" },
        ),
      "UNSUPPORTED_SERIALIZATION",
    );
    expect(
      prepare(
        makePathIndex({
          name: "ids",
          in: "path",
          required: true,
          style: "matrix",
          schema: { type: "array", maxItems: 2, items: { type: "string" } },
        }),
        { method: "GET", path: "/api/open/list/;ids" },
      ).resolvedPath,
    ).toBe("/api/open/list/;ids");
  });

  it("serializes null array and flat object values through their documented branches", () => {
    const operation = makeOperation("GET", "/api/open/search", [
      { name: "ids", in: "query", required: false, schema: { type: "array" } },
      { name: "flat", in: "query", required: false, schema: { type: "object" } },
    ]);
    expect(prepareQueryParameters({ ids: [null] }, operation).wire).toEqual({ ids: [""] });
    expect(prepareQueryParameters({ flat: { value: null } }, operation).wire).toEqual({
      value: [""],
    });
  });

  it("serializes conventional raw path forms and matrix array separators", () => {
    for (const value of [undefined, null, "", { id: 1 }]) {
      expect(() =>
        serializeConventionalPath(makeOperation("GET", "/api/open/site/{id}", []), { id: value }),
      ).toThrow(/must be a scalar or an array of scalars/);
    }
    expect(serializeConventionalPath(makeOperation("GET", "/api/open/site/{id}"), { id: 7 })).toBe(
      "/api/open/site/7",
    );
    for (const [style, explode, expected] of [
      ["label", true, ".a.b"],
      ["label", false, ".a,b"],
      ["matrix", true, ";id=a;id=b"],
      ["matrix", false, ";id=a,b"],
    ] as const) {
      const operation = makeOperation("GET", "/api/open/site/{id}", [
        { name: "id", in: "path", required: true, style, explode, schema: { type: "string" } },
      ]);
      expect(serializeConventionalPath(operation, { id: ["a", "b"] })).toBe(
        `/api/open/site/${expected}`,
      );
    }
    const unsupported = makeOperation("GET", "/api/open/site/{id}", [
      { name: "id", in: "path", required: true, style: "form", schema: { type: "string" } },
    ]);
    expect(() => serializeConventionalPath(unsupported, { id: "a" })).toThrowError(
      ParameterSerializationError,
    );
    expect(() => serializeConventionalPath(unsupported, { id: "a" })).toThrow(
      /UNSUPPORTED_SERIALIZATION|unsupported style/,
    );
    expect(() => serializeConventionalPath(unsupported, { id: "a" })).toThrow(
      /Path parameter "id" uses unsupported style "form"/,
    );
  });
});

describe("header parameter serialization", () => {
  it("honors JSON header content and rejects unsupported content or invalid values", () => {
    const parameter: NormalizedParameter = {
      name: "X-Options",
      in: "header",
      required: true,
      parameterMediaType: "application/problem+json; charset=utf-8",
      schema: {
        type: "object",
        required: ["enabled"],
        properties: { enabled: { type: "boolean" } },
      },
    };
    const index = makeIndex([makeOperation("GET", "/api/open/search", [parameter])]);
    expect(
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        headers: { "X-Options": { enabled: true } },
      }).headers,
    ).toEqual({ "X-Options": '{"enabled":true}' });
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        headers: { "X-Options": { enabled: "yes" } },
      }),
    ).toThrow(/Header validation failed/);
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        headers: { "X-Options": '{"enabled":true}' },
      }),
    ).toThrow(/Header validation failed/);
    try {
      prepareHeaderParameter({ ...parameter, parameterMediaType: "application/xml" }, {});
      throw new Error("Expected unsupported header content to be rejected");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ParameterSerializationError);
      expect((error as ParameterSerializationError).kind).toBe("UNSUPPORTED_SERIALIZATION");
    }
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(() => prepareHeaderParameter(parameter, circular)).toThrow(/JSON-serializable/);
    expect(() => prepareHeaderParameter(parameter, { value: "\n" })).not.toThrow(
      /contains CR, LF, or NUL/,
    );
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/search",
        headers: { "X-Options": { enabled: true }, "X-Unknown": "value" },
      }),
    ).toThrow(/not declared/);
  });

  it("shares scalar, array, and object header serialization across modes", () => {
    for (const [schema, value, expected] of [
      [{ type: "integer" }, 42, "42"],
      [{ type: "boolean" }, "true", "true"],
      [{ type: "array", items: { type: "integer" } }, ["1", 2], "1,2"],
      [{ type: "array", items: { type: "integer" } }, "1,2", "1,2"],
      [{ type: "object" }, { role: "admin", active: false }, "role,admin,active,false"],
      [{ type: "object" }, { role: "admin", active: false }, "role=admin,active=false"],
    ] as const) {
      expect(
        prepareHeaderParameter(
          {
            name: "X-Test",
            in: "header",
            required: false,
            schema,
            explode: expected.includes("="),
          },
          value,
        ).value,
      ).toBe(expected);
    }
    for (const value of [null, [null], [{}], { nested: null }]) {
      expect(() =>
        prepareHeaderParameter(
          { name: "X-Test", in: "header", required: false, schema: true },
          value,
        ),
      ).toThrow();
    }
    expect(() =>
      prepareHeaderParameter(
        {
          name: "X-Test",
          in: "header",
          required: false,
          allowReserved: true,
          schema: true,
        },
        "x",
      ),
    ).toThrow(/allowReserved/);
  });
  it("keeps declared scalar headers as strings and rejects ambiguous numeric strings", () => {
    const index = makeIndex([
      makeOperation("GET", "/api/open/events", [
        {
          name: "X-Count",
          in: "header",
          required: false,
          style: "simple",
          schema: { type: "integer" },
        },
      ]),
    ]);
    const result = prepare(index, {
      method: "GET",
      path: "/api/open/events",
      headers: { "X-Count": "2" },
    });
    expect(result.headers).toEqual({ "X-Count": "2" });
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/events",
        headers: { "X-Count": "002" },
      }),
    ).toThrow(/Header validation failed/);
  });

  it("rejects unknown headers and unsupported header styles", () => {
    const index = makeIndex([makeOperation("GET", "/api/open/events")]);
    expect(() =>
      prepare(index, {
        method: "GET",
        path: "/api/open/events",
        headers: { "X-Trace": "1" },
      }),
    ).toThrow(/not declared/);

    const styledIndex = makeIndex([
      makeOperation("GET", "/api/open/events", [
        {
          name: "X-Trace",
          in: "header",
          required: false,
          style: "form",
          schema: { type: "string" },
        },
      ]),
    ]);
    expectGuardCode(
      () =>
        prepare(styledIndex, {
          method: "GET",
          path: "/api/open/events",
          headers: { "X-Trace": "1" },
        }),
      "UNSUPPORTED_SERIALIZATION",
    );
  });
});
