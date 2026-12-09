import { describe, expect, it } from "vitest";
import { buildOpenApiIndex } from "../../src/openapi/converter.js";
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

interface OperationOverrides {
  readonly parameters?: readonly NormalizedParameter[];
  readonly requestBodySchema?: Record<string, unknown>;
  readonly requestBodyRequired?: boolean;
  readonly tier?: "readonly" | "full";
}

function makeOperation(
  method: HttpMethod,
  path: string,
  overrides: OperationOverrides = {},
): NormalizedOperation {
  const operation: NormalizedOperation = {
    method,
    path,
    operationKey: `${method} ${path}`,
    tags: [],
    parameters: overrides.parameters ?? [],
    requestBodyRequired: overrides.requestBodyRequired ?? false,
    tier: overrides.tier ?? "readonly",
    category: "test",
  };
  return overrides.requestBodySchema === undefined
    ? operation
    : { ...operation, requestBodySchema: overrides.requestBodySchema };
}

function makeIndex(operations: readonly NormalizedOperation[]): OpenApiIndex {
  const byKey = new Map<string, NormalizedOperation>(
    operations.map((operation) => [operation.operationKey, operation]),
  );
  return {
    basePath: "/api",
    totalDiscovered: operations.length,
    operations,
    byKey,
  };
}

function allowAllTier(
  tier: "readonly" | "full" = "full",
  redactResponseFields?: readonly string[],
) {
  return (_method: HttpMethod, _templatePath: string): TierCheckResult =>
    redactResponseFields === undefined
      ? { allowed: true, tier }
      : { allowed: true, tier, redactResponseFields };
}

const denyAllTier = () => ({ allowed: false as const, reason: "denied" });

describe("method validation", () => {
  const index = makeIndex([makeOperation("GET", "/api/open/events")]);

  it("rejects non-object requests and unsupported methods", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: "nope",
        permission: "full",
        index,
        allowedTierCheck: allowAllTier(),
      }),
    ).toThrow(RequestGuardError);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "OPTIONS", path: "/api/open/events" },
        permission: "full",
        index,
        allowedTierCheck: allowAllTier(),
      }),
    ).toThrow(RequestGuardError);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: 42, path: "/api/open/events" },
        permission: "full",
        index,
        allowedTierCheck: allowAllTier(),
      }),
    ).toThrow(RequestGuardError);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/events" },
        permission: "full",
        index,
        allowedTierCheck: allowAllTier(),
      }),
    ).not.toThrow();
  });
});

describe("path security", () => {
  const index = makeIndex([
    makeOperation("GET", "/api/open/site/{id}"),
    makeOperation("GET", "/api/open/events"),
  ]);
  const check = allowAllTier();

  const badPaths: readonly (readonly [string, string])[] = [
    ["not-slash-prefixed", "api/open/events"],
    ["empty", ""],
    ["full URL", "https://evil.com/api/open/events"],
    ["protocol-relative", "//evil.com/api"],
    ["query in path", "/api/open/events?foo=bar"],
    ["fragment in path", "/api/open/events#frag"],
    ["parent traversal", "/api/open/../auth/token"],
    ["parent traversal with dot segments", "/api/open/./events"],
    ["trailing dot segment", "/api/open/events/.."],
    ["trailing dot", "/api/open/events/."],
    ["raw percent dot-dot", "/api/open/%2e%2e/auth"],
    ["double percent dot-dot", "/api/open/%252e%252e/auth"],
    ["encoded slash", "/api/open/site%2f42"],
    ["encoded backslash", "/api/open/%5C42"],
    ["raw backslash", "/api/open\\events"],
    ["null byte", "/api/open/events\0"],
    ["CR", "/api/open/even\rts"],
    ["LF", "/api/open/even\nts"],
    ["DEL", "/api/open/events\x7f"],
    ["encoded null byte", "/api/open/site%0042"],
    ["percent-only", "/api/open/%25events"],
  ];

  it.each(badPaths)("rejects %s", (_label, path) => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(RequestGuardError);
  });

  it("rejects non-string paths", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: 7 },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(RequestGuardError);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/events" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).not.toThrow();
  });

  it("matches concrete paths against templates and extracts params", () => {
    const result = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/site/42" },
      permission: "full",
      index,
      allowedTierCheck: check,
    });
    expect(result.templatePath).toBe("/api/open/site/{id}");
    expect(result.resolvedPath).toBe("/api/open/site/42");
    expect(result.method).toBe("GET");
    expect(result.operation.operationKey).toBe("GET /api/open/site/{id}");
  });

  it("prefers exact static matches over parameterized ones", () => {
    const staticIndex = makeIndex([
      makeOperation("GET", "/api/open/site/latest"),
      makeOperation("GET", "/api/open/site/{id}"),
    ]);
    const result = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/site/latest" },
      permission: "full",
      index: staticIndex,
      allowedTierCheck: check,
    });
    expect(result.templatePath).toBe("/api/open/site/latest");
  });

  it("rejects empty parameter segments", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(RequestGuardError);
  });

  it("rejects invalid percent-encoded sequences", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/%zz" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/invalid percent-encoded sequence/);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/%E0%A4%A" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/invalid percent-encoded sequence/);
  });

  it("rejects control characters revealed by percent decoding", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site%2F%00x" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/Encoded traversal/);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/%09tab" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(RequestGuardError);
  });

  it("rejects requests that match no operation", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/unknown" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/No operation matches/);
  });

  it("preserves safe percent-encoded param values in resolvedPath", () => {
    const result = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/site/a%20b" },
      permission: "full",
      index,
      allowedTierCheck: check,
    });
    expect(result.resolvedPath).toBe("/api/open/site/a%20b");
  });
});

describe("header security", () => {
  const index = makeIndex([makeOperation("GET", "/api/open/events")]);
  const check = allowAllTier();

  it("rejects every forbidden header (case-insensitive)", () => {
    const forbidden = [
      "X-SLCE-API-TOKEN",
      "x-slce-api-token",
      "Authorization",
      "Cookie",
      "Host",
      "X-HTTP-Method-Override",
      "X-Method-Override",
      "X-HTTP-Method",
      "X-Original-Url",
      "X-Rewrite-Url",
      "Transfer-Encoding",
      "Content-Length",
      "Connection",
      "Upgrade",
      "Proxy-Authorization",
    ];
    for (const name of forbidden) {
      expect(() =>
        validateAndPrepareRequest({
          request: {
            method: "GET",
            path: "/api/open/events",
            headers: { [name]: "value" },
          },
          permission: "full",
          index,
          allowedTierCheck: check,
        }),
      ).toThrow(RequestGuardError);
    }
  });

  it("rejects CRLF, NUL, and unknown non-string header values", () => {
    const badValues = ["a\r\nb", "a\rb", "a\nb", "a\0b", 42];
    for (const value of badValues) {
      expect(() =>
        validateAndPrepareRequest({
          request: {
            method: "GET",
            path: "/api/open/events",
            headers: { "X-Test": value },
          },
          permission: "full",
          index,
          allowedTierCheck: check,
        }),
      ).toThrow(RequestGuardError);
    }
  });

  it("rejects invalid header names", () => {
    for (const name of ["X Test", "X_Test", "X.Test", "", "X Test:"]) {
      expect(() =>
        validateAndPrepareRequest({
          request: {
            method: "GET",
            path: "/api/open/events",
            headers: { [name]: "value" },
          },
          permission: "full",
          index,
          allowedTierCheck: check,
        }),
      ).toThrow(RequestGuardError);
    }
  });

  it("keeps allowed headers and tolerates missing headers", () => {
    const headerIndex = makeIndex([
      makeOperation("GET", "/api/open/events", {
        parameters: [
          { name: "Accept", in: "header", required: false, schema: { type: "string" } },
          { name: "X-Request-Id", in: "header", required: false, schema: { type: "string" } },
        ],
      }),
    ]);
    const withHeaders = validateAndPrepareRequest({
      request: {
        method: "GET",
        path: "/api/open/events",
        headers: { Accept: "application/json", "X-Request-Id": "abc-123" },
      },
      permission: "full",
      index: headerIndex,
      allowedTierCheck: check,
    });
    expect(withHeaders.headers).toEqual({
      Accept: "application/json",
      "X-Request-Id": "abc-123",
    });
    const withoutHeaders = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/events", headers: "ignored" },
      permission: "full",
      index: headerIndex,
      allowedTierCheck: check,
    });
    expect(withoutHeaders.headers).toEqual({});
  });
});

describe("permission and tier enforcement", () => {
  const readonlyOp = makeOperation("GET", "/api/open/events", {
    tier: "readonly",
  });
  const fullOp = makeOperation("POST", "/api/open/site", {
    tier: "full",
  });
  const index = makeIndex([readonlyOp, fullOp]);

  it("readonly allows readonly operations", () => {
    const result = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/events" },
      permission: "readonly",
      index,
      allowedTierCheck: allowAllTier("readonly"),
    });
    expect(result.method).toBe("GET");
  });

  it("readonly denies full operations", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/site" },
        permission: "readonly",
        index,
        allowedTierCheck: allowAllTier("full"),
      }),
    ).toThrow(/requires full permission/);
  });

  it("full allows readonly and full operations", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/events" },
        permission: "full",
        index,
        allowedTierCheck: allowAllTier("readonly"),
      }),
    ).not.toThrow();
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/site" },
        permission: "full",
        index,
        allowedTierCheck: allowAllTier("full"),
      }),
    ).not.toThrow();
  });

  it("propagates redactResponseFields from the tier check", () => {
    const result = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/events" },
      permission: "full",
      index,
      allowedTierCheck: allowAllTier("readonly", ["token", "id"]),
    });
    expect(result.redactResponseFields).toEqual(["token", "id"]);
  });

  it("omits redactResponseFields when the tier check has none", () => {
    const result = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/events" },
      permission: "full",
      index,
      allowedTierCheck: allowAllTier("readonly"),
    });
    expect("redactResponseFields" in result).toBe(false);
  });

  it("denies operations rejected by allowedTierCheck", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/events" },
        permission: "full",
        index,
        allowedTierCheck: denyAllTier,
      }),
    ).toThrow(/not allowed/);
  });
});

describe("AJV validation", () => {
  const siteParam: NormalizedParameter = {
    name: "id",
    in: "path",
    required: true,
    schema: { type: "string", minLength: 1 },
  };
  const index = makeIndex([
    makeOperation("GET", "/api/open/site/{id}", {
      parameters: [
        siteParam,
        {
          name: "page",
          in: "query",
          required: false,
          schema: { type: "number", minimum: 1 },
        },
        {
          name: "verbose",
          in: "query",
          required: false,
          schema: { type: "boolean" },
        },
        {
          name: "required-q",
          in: "query",
          required: true,
          schema: { type: "string" },
        },
      ],
    }),
    makeOperation("POST", "/api/open/site", {
      parameters: [{ name: "X-Trace", in: "header", required: false, schema: { type: "string" } }],
      requestBodyRequired: true,
      requestBodySchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          port: { type: "integer", minimum: 1 },
        },
        required: ["name"],
        additionalProperties: false,
      },
    }),
  ]);

  it("reports canonical request context without accepting malformed methods", () => {
    try {
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/example", query: { page: "001" } },
        permission: "full",
        index,
        allowedTierCheck: check,
      });
      throw new Error("expected query rejection");
    } catch (error) {
      expect(error).toMatchObject({
        code: "SCHEMA_VALIDATION_FAILED",
        method: "GET",
        path: "/api/open/site/{id}",
      });
    }
    try {
      validateAndPrepareRequest({
        request: { method: true, path: "/api/open/site/example" },
        permission: "full",
        index,
        allowedTierCheck: check,
      });
      throw new Error("expected method rejection");
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_METHOD" });
      expect((error as RequestGuardError).method).toBeUndefined();
      expect((error as RequestGuardError).path).toBeUndefined();
    }

    try {
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/site" },
        permission: "full",
        index,
        allowedTierCheck: check,
      });
      throw new Error("expected body rejection");
    } catch (error) {
      expect(error).toMatchObject({
        code: "SCHEMA_VALIDATION_FAILED",
        method: "POST",
        path: "/api/open/site",
      });
    }

    try {
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/example?query=1" },
        permission: "full",
        index,
        allowedTierCheck: check,
      });
      throw new Error("expected path rejection");
    } catch (error) {
      expect(error).toMatchObject({
        code: "INVALID_PATH",
        method: "GET",
        path: "/api/open/site/{id}",
      });
    }

    try {
      validateAndPrepareRequest({
        request: { method: "POST" },
        permission: "full",
        index,
        allowedTierCheck: check,
      });
      throw new Error("expected path rejection");
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_PATH", method: "POST", path: "/" });
    }
  });

  it("validates required declared headers and caches the compiled validator", () => {
    const headerIndex = makeIndex([
      makeOperation("GET", "/api/open/protected", {
        parameters: [
          {
            name: "X-Token",
            in: "header",
            required: true,
            schema: { type: "integer", minimum: 1 },
          },
          { name: "X-Count", in: "header", required: false, schema: { type: "integer" } },
        ],
      }),
    ]);
    const request = (headers: Record<string, unknown>) =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/protected", headers },
        permission: "full",
        index: headerIndex,
        allowedTierCheck: allowAllTier(),
      });

    expect(() => request({})).toThrow(/Header validation failed.*X-Token/);
    expect(() => request({ "X-Token": "1", "X-Count": "not-a-number" })).toThrow(
      /Header validation failed.*X-Count/,
    );
    expect(request({ "x-token": "2" }).headers).toEqual({ "x-token": "2" });
  });

  it("rejects a declared header when serialized validation reveals control characters", () => {
    const headerIndex = makeIndex([
      makeOperation("GET", "/api/open/events", {
        parameters: [
          {
            name: "X-Count",
            in: "header",
            required: false,
            explode: true,
            schema: {
              type: "object",
              properties: { bad: { type: "integer" } },
              additionalProperties: false,
            },
          },
        ],
      }),
    ]);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/events", headers: { "X-Count": { bad: "x" } } },
        permission: "full",
        index: headerIndex,
        allowedTierCheck: allowAllTier(),
      }),
    ).toThrow(/Header validation failed.*X-Count/);
  });

  it("accepts a missing optional request body after compiling its validator", () => {
    const optionalBodyIndex = makeIndex([
      makeOperation("POST", "/api/open/task", {
        requestBodySchema: { type: "object" },
        requestBodyRequired: false,
      }),
    ]);
    const result = validateAndPrepareRequest({
      request: { method: "POST", path: "/api/open/task" },
      permission: "full",
      index: optionalBodyIndex,
      allowedTierCheck: allowAllTier(),
    });
    expect(result.body).toBeUndefined();
  });

  it("normalizes Draft-07 dependencies with schemas and non-string array entries", () => {
    const index = makeIndex([
      makeOperation("POST", "/api/open/dependencies", {
        requestBodySchema: {
          type: "object",
          properties: {
            kind: { type: "string" },
            value: { type: "integer" },
            schemaDependency: { type: "boolean" },
            filteredDependency: { type: "boolean" },
          },
          dependencies: {
            kind: {
              type: "object",
              properties: { schemaDependency: { type: "boolean" } },
              required: ["schemaDependency"],
            },
            value: [42, false, "required"],
            unused: [],
            both: [42, false, false],
          },
        },
        requestBodyRequired: true,
      }),
    ]);
    const body = {
      kind: "site",
      value: 1,
      required: "ok",
      schemaDependency: true,
      filteredDependency: true,
      both: "present",
      unused: "ok",
    };
    expect(
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/dependencies", body },
        permission: "full",
        index,
        allowedTierCheck: allowAllTier(),
      }).body,
    ).toEqual(body);
  });
  const check = allowAllTier();

  it("rejects a missing required body", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/site" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/body is required/);
  });

  it("rejects an invalid body type and unknown body props", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/site",
          body: { name: 42 },
        },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/body validation failed/);
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/site",
          body: { name: "x", extra: true },
        },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/body validation failed/);
  });

  it("rejects invalid path param types", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/" },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(RequestGuardError);
  });

  it("rejects invalid query param types, missing required, and unknown keys", () => {
    const base = { method: "GET", path: "/api/open/site/42" };
    expect(() =>
      validateAndPrepareRequest({
        request: {
          ...base,
          query: { "required-q": "yes", page: "not-a-number" },
        },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/Query validation failed/);
    expect(() =>
      validateAndPrepareRequest({
        request: { ...base, query: { page: 2 } },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/required-q/);
    expect(() =>
      validateAndPrepareRequest({
        request: {
          ...base,
          query: { "required-q": "yes", mystery: "1" },
        },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/Unknown query parameter/);
  });

  it("coerces string query values to numbers and booleans", () => {
    const result = validateAndPrepareRequest({
      request: {
        method: "GET",
        path: "/api/open/site/42",
        query: { "required-q": "yes", page: "2", verbose: "true" },
      },
      permission: "full",
      index,
      allowedTierCheck: check,
    });
    expect(result.query["page"]).toEqual(["2"]);
    expect(result.query["verbose"]).toEqual(["true"]);
  });

  it("rejects array query values for scalar declarations", () => {
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/site/42",
          query: { "required-q": ["a", "b"], page: [1, 2] },
        },
        permission: "full",
        index,
        allowedTierCheck: check,
      }),
    ).toThrow(/Query validation failed/);
  });

  it("accepts a valid complex body and path param extraction", () => {
    const body = { name: "demo", port: 8443 };
    const result = validateAndPrepareRequest({
      request: {
        method: "POST",
        path: "/api/open/site",
        body,
        headers: { "X-Trace": "t1" },
      },
      permission: "full",
      index,
      allowedTierCheck: check,
    });
    expect(result.body).toBe(body);
    expect(result.headers).toEqual({ "X-Trace": "t1" });
  });

  it("allows a body when none is required and no schema exists", () => {
    const index2 = makeIndex([makeOperation("DELETE", "/api/open/site/{id}")]);
    const result = validateAndPrepareRequest({
      request: { method: "DELETE", path: "/api/open/site/9" },
      permission: "full",
      index: index2,
      allowedTierCheck: check,
    });
    expect(result.body).toBeUndefined();
  });

  it("passes bodies through when the operation has no body schema", () => {
    const index3 = makeIndex([makeOperation("PUT", "/api/open/site/{id}")]);
    const body = { anything: [1, 2, 3] };
    const result = validateAndPrepareRequest({
      request: {
        method: "PUT",
        path: "/api/open/site/7",
        body,
      },
      permission: "full",
      index: index3,
      allowedTierCheck: check,
    });
    expect(result.body).toBe(body);
  });

  it("coerces and stringifies unmatched or non-scalar query values", () => {
    const stringParam: NormalizedParameter = {
      name: "q",
      in: "query",
      required: true,
      schema: { type: "string" },
    };
    const integerParam: NormalizedParameter = {
      name: "count",
      in: "query",
      required: false,
      schema: { type: "integer" },
    };
    const boolParam: NormalizedParameter = {
      name: "flag",
      in: "query",
      required: false,
      schema: { type: "boolean" },
    };
    const coerceIndex = makeIndex([
      makeOperation("GET", "/api/open/search", {
        parameters: [stringParam, integerParam, boolParam],
      }),
    ]);
    const coerceCheck = allowAllTier();

    // Known schema but uncoercible string falls back to the raw scalar, then
    // AJV rejects it against the declared type.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: "abc" },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Integer given as non-integer number fails the integer schema.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: 1.5 },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Booleans given as real booleans coerce through.
    const boolResult = validateAndPrepareRequest({
      request: {
        method: "GET",
        path: "/api/open/search",
        query: { q: "yes", flag: false },
      },
      permission: "full",
      index: coerceIndex,
      allowedTierCheck: coerceCheck,
    });
    expect(boolResult.query["flag"]).toEqual(["false"]);

    // "false" string coerces to boolean false.
    const falseString = validateAndPrepareRequest({
      request: {
        method: "GET",
        path: "/api/open/search",
        query: { q: "yes", flag: "false" },
      },
      permission: "full",
      index: coerceIndex,
      allowedTierCheck: coerceCheck,
    });
    expect(falseString.query["flag"]).toEqual(["false"]);

    // Empty string fails numeric coercion (trimmed length guard).
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: "" },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Non-finite numeric string fails finite check.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: "Infinity" },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Non-integer numeric value against an integer schema fails.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: 2.5 },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Infinity numeric value fails the finite check.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: Number.POSITIVE_INFINITY },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Boolean passed to an integer schema stays boolean (no numeric coercion)
    // and is rejected by AJV against the integer type.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: true },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Boolean schema rejects non-boolean, non-"true"/"false" strings.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", flag: "yes" },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);

    // Integer type with a non-integer numeric string fails.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/search",
          query: { q: "yes", count: "3.5" },
        },
        permission: "full",
        index: coerceIndex,
        allowedTierCheck: coerceCheck,
      }),
    ).toThrow(/Query validation failed/);
  });

  it("validates declared path parameter schemas", () => {
    const minLengthIndex = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", minLength: 3 },
          },
        ],
      }),
    ]);
    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/ab" },
        permission: "full",
        index: minLengthIndex,
        allowedTierCheck: allowAllTier(),
      }),
    ).toThrow(/Path parameter validation failed/);

    const patternIndex = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", pattern: "^[0-9]+$" },
          },
        ],
      }),
    ]);
    const accepted = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/site/42" },
      permission: "full",
      index: patternIndex,
      allowedTierCheck: allowAllTier(),
    });
    expect(accepted.resolvedPath).toBe("/api/open/site/42");

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site/abc" },
        permission: "full",
        index: patternIndex,
        allowedTierCheck: allowAllTier(),
      }),
    ).toThrow(/Path parameter validation failed/);
  });

  it("rejects object query values that do not match their declared schema and unknown keys", () => {
    const looseIndex = makeIndex([
      makeOperation("GET", "/api/open/loose", {
        parameters: [
          {
            name: "declared",
            in: "query",
            required: false,
            schema: { type: "string" },
          },
        ],
      }),
      makeOperation("GET", "/api/open/anything"),
    ]);
    const check = allowAllTier();

    // Object value against a declared scalar schema is rejected by Ajv.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/loose",
          query: { declared: { deep: true } },
        },
        permission: "full",
        index: looseIndex,
        allowedTierCheck: check,
      }),
    ).toThrow(/Query validation failed/);

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/loose",
          query: { declared: ["a", "b"] },
        },
        permission: "full",
        index: looseIndex,
        allowedTierCheck: check,
      }),
    ).toThrow(/Query validation failed/);

    // Operations without any query declaration still reject unknown keys.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/anything",
          query: { extra: { deep: true } },
        },
        permission: "full",
        index: looseIndex,
        allowedTierCheck: check,
      }),
    ).toThrow(/Unknown query parameter/);
  });
});

describe("deterministic seeded fuzz", () => {
  const index = makeIndex([
    makeOperation("GET", "/api/open/site/{id}"),
    makeOperation("POST", "/api/open/site"),
  ]);
  const check = allowAllTier();
  const segments = [
    "api",
    "open",
    "site",
    "..",
    ".",
    "%2e",
    "%2E",
    "%2e%2e",
    "%252e",
    "%2f",
    "%2F",
    "%5c",
    "%5C",
    "%00",
    "\\",
    "/",
    "",
    "42",
    "evil.com",
    "x\ny",
    "x\ry",
    "x\0y",
    "%25",
    "%zz",
  ];
  const headerValues = [
    "ok",
    "ok\r\nInjected: evil",
    "line\nbreak",
    "trailing\r",
    "null\0byte",
    "tab\tvalue",
    "",
  ];
  const headerNames = [
    "X-Trace",
    "X-Trace-Id",
    "X Trace",
    "X_Trace",
    "Host",
    "host",
    "Authorization",
    "X-SLCE-API-TOKEN",
    "",
  ];

  function makeLcg(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
  }

  function randomSegment(rng: () => number): string {
    return segments[Math.floor(rng() * segments.length)] ?? "";
  }

  function randomPath(rng: () => number): string {
    const depth = 1 + Math.floor(rng() * 4);
    const parts: string[] = ["/"];
    for (let i = 0; i < depth; i += 1) {
      parts.push(randomSegment(rng));
    }
    return parts.join("");
  }

  it("rejects 100% of fuzzed hostile paths", () => {
    const rng = makeLcg(0xc0ffee);
    let rejections = 0;
    let successes = 0;
    const trials = 400;
    const successesExpected: string[] = [];
    for (let i = 0; i < trials; i += 1) {
      const path = randomPath(rng);
      let threw = false;
      try {
        validateAndPrepareRequest({
          request: { method: "GET", path },
          permission: "full",
          index,
          allowedTierCheck: check,
        });
        successes += 1;
        successesExpected.push(path);
      } catch (error) {
        threw = true;
        expect(error).toBeInstanceOf(RequestGuardError);
      }
      // Only two concrete paths can succeed; assert everything else threw.
      if (path !== "/api/open/site/42" && path !== "/api/open/site") {
        expect(threw).toBe(true);
      }
      if (threw) {
        rejections += 1;
      }
    }
    for (const path of successesExpected) {
      expect(path === "/api/open/site/42" || path === "/api/open/site").toBe(true);
    }
    expect(rejections).toBe(trials - successes);
  });

  it("rejects 100% of fuzzed header payloads", () => {
    const rng = makeLcg(42);
    let rejections = 0;
    const trials = 200;
    for (let i = 0; i < trials; i += 1) {
      const name = headerNames[Math.floor(rng() * headerNames.length)] ?? "";
      const value = headerValues[Math.floor(rng() * headerValues.length)] ?? "";
      let threw = false;
      try {
        validateAndPrepareRequest({
          request: {
            method: "GET",
            path: "/api/open/site/42",
            headers: { [name]: value },
          },
          permission: "full",
          index,
          allowedTierCheck: check,
        });
      } catch (error) {
        threw = true;
        expect(error).toBeInstanceOf(RequestGuardError);
      }
      const safeName = HEADER_NAME_SAFE.test(name);
      const safeValue = VALUE_SAFE.test(value);
      const forbidden = FORBIDDEN.has(name.toLowerCase());
      if (!(safeName && safeValue && !forbidden)) {
        expect(threw).toBe(true);
      }
      if (threw) {
        rejections += 1;
      }
    }
    expect(rejections).toBeGreaterThan(0);
  });
});

describe("validateAndPrepareRequest - method disambiguation and path param types", () => {
  it.each([
    {
      type: "integer",
      sibling: { minimum: 1 },
      valid: "42",
      invalid: ["0", "1.5", "abc", "99999999999999999999"],
    },
    { type: "number", sibling: { minimum: 1 }, valid: "1.5", invalid: ["0", "Infinity"] },
    { type: "boolean", sibling: { enum: [true] }, valid: "true", invalid: ["false", "maybe"] },
    { type: "boolean", sibling: { enum: [false] }, valid: "false", invalid: ["true"] },
    { type: "string", sibling: { pattern: "^[a-z]+$" }, valid: "label", invalid: ["42"] },
  ])(
    "validates $type path references with validation siblings",
    async ({ type, sibling, valid, invalid }) => {
      const index = await buildOpenApiIndex(
        {
          openapi: "3.1.0",
          info: { title: "Path coercion regression", version: "1" },
          components: {
            schemas: {
              Base: { type },
              Parameter: { $ref: "#/components/schemas/Base", ...sibling },
            },
          },
          paths: {
            "/api/open/site/{id}": {
              get: {
                parameters: [
                  {
                    name: "id",
                    in: "path",
                    required: true,
                    schema: { $ref: "#/components/schemas/Parameter", ...sibling },
                  },
                ],
                responses: { "200": { description: "ok" } },
              },
            },
          },
        },
        { resolveTier: () => ({ allowed: true, tier: "readonly", category: "test" }) },
      );
      expect(index.operations).toHaveLength(1);
      expect(index.operations[0]?.parameters[0]?.schema).toHaveProperty("allOf");
      const prepare = (id: string) =>
        validateAndPrepareRequest({
          request: { method: "GET", path: `/api/open/site/${id}` },
          permission: "readonly",
          index,
          allowedTierCheck: allowAllTier("readonly"),
        });
      expect(prepare(valid).resolvedPath).toBe(`/api/open/site/${valid}`);
      for (const id of invalid)
        expect(() => prepare(id)).toThrow(/Path parameter validation failed/);
    },
  );

  it("finds path types through annotation and boolean allOf branches without weakening validation", () => {
    for (const schema of [
      { allOf: [true, { description: "untyped" }, { type: "integer", minimum: 1 }] },
      { allOf: [{ type: "integer" }, false] },
      { type: "string", allOf: [{ type: "integer" }] },
    ]) {
      const index = makeIndex([
        makeOperation("GET", "/api/open/site/{id}", {
          parameters: [{ name: "id", in: "path", required: true, schema }],
        }),
      ]);
      const prepare = () =>
        validateAndPrepareRequest({
          request: { method: "GET", path: "/api/open/site/42" },
          permission: "readonly",
          index,
          allowedTierCheck: allowAllTier("readonly"),
        });
      if (schema.allOf.some((branch) => branch === true))
        expect(prepare().resolvedPath).toBe("/api/open/site/42");
      else expect(prepare).toThrow(/Path parameter validation failed/);
    }
  });

  it("matches the operation for the exact HTTP method when GET and POST share a path", () => {
    const sharedPathIndex = makeIndex([
      makeOperation("GET", "/api/open/site"),
      makeOperation("POST", "/api/open/site", {
        tier: "full",
        requestBodyRequired: true,
        requestBodySchema: {
          type: "object",
          properties: { domain: { type: "string" } },
          required: ["domain"],
          additionalProperties: false,
        },
      }),
    ]);

    const tierCheck = (method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH") =>
      method === "GET"
        ? ({ allowed: true, tier: "readonly" } as const)
        : ({ allowed: true, tier: "full" } as const);

    const getRes = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/site" },
      permission: "readonly",
      index: sharedPathIndex,
      allowedTierCheck: tierCheck,
    });
    expect(getRes.operation.method).toBe("GET");

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/site", body: { unexpected: true } },
        permission: "readonly",
        index: sharedPathIndex,
        allowedTierCheck: tierCheck,
      }),
    ).toThrow(/must not include a body/);

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/site" },
        permission: "full",
        index: sharedPathIndex,
        allowedTierCheck: tierCheck,
      }),
    ).toThrow(/body is required/);

    const postRes = validateAndPrepareRequest({
      request: { method: "POST", path: "/api/open/site", body: { domain: "example.com" } },
      permission: "full",
      index: sharedPathIndex,
      allowedTierCheck: tierCheck,
    });
    expect(postRes.operation.method).toBe("POST");
    expect(postRes.body).toEqual({ domain: "example.com" });
  });

  it("coerces and validates integer, number, and boolean path parameters and preserves safe percent-encoding", () => {
    const typedIndex = makeIndex([
      makeOperation("GET", "/api/open/site/{id}", {
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "integer", minimum: 1 } },
        ],
      }),
      makeOperation("GET", "/api/open/metric/{score}/{flag}/{label}", {
        parameters: [
          { name: "score", in: "path", required: true, schema: { type: "number" } },
          { name: "flag", in: "path", required: true, schema: { type: "boolean" } },
          { name: "label", in: "path", required: true, schema: { type: "string" } },
        ],
      }),
    ]);
    const check = () => ({ allowed: true, tier: "readonly" }) as const;

    const okInt = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/site/42" },
      permission: "readonly",
      index: typedIndex,
      allowedTierCheck: check,
    });
    expect(okInt.resolvedPath).toBe("/api/open/site/42");

    for (const badPath of [
      "/api/open/site/0",
      "/api/open/site/abc",
      "/api/open/site/99999999999999999999",
    ]) {
      expect(() =>
        validateAndPrepareRequest({
          request: { method: "GET", path: badPath },
          permission: "readonly",
          index: typedIndex,
          allowedTierCheck: check,
        }),
      ).toThrow(/Path parameter validation failed/);
    }

    const okComposite = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/metric/3.5/true/hello%20world" },
      permission: "readonly",
      index: typedIndex,
      allowedTierCheck: check,
    });
    expect(okComposite.resolvedPath).toBe("/api/open/metric/3.5/true/hello%20world");

    const okFalse = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/metric/1/false/ok" },
      permission: "readonly",
      index: typedIndex,
      allowedTierCheck: check,
    });
    expect(okFalse.resolvedPath).toBe("/api/open/metric/1/false/ok");

    for (const badComposite of [
      "/api/open/metric/Infinity/true/ok",
      "/api/open/metric/1/maybe/ok",
    ]) {
      expect(() =>
        validateAndPrepareRequest({
          request: { method: "GET", path: badComposite },
          permission: "readonly",
          index: typedIndex,
          allowedTierCheck: check,
        }),
      ).toThrow(/Path parameter validation failed/);
    }
  });

  it("rejects raw dot segments without percent-encoding even when matching parameterized templates", () => {
    const aclOp: NormalizedOperation = {
      method: "PUT",
      path: "/api/open/site/{id}/acl/{rule_id}",
      operationKey: "PUT /api/open/site/{id}/acl/{rule_id}",
      tags: ["web_services"],
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "rule_id", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBodyRequired: false,
      tier: "full",
      category: "web_services",
    };
    const aclIndex: OpenApiIndex = {
      basePath: "/api",
      totalDiscovered: 1,
      operations: [aclOp],
      byKey: new Map([[aclOp.operationKey, aclOp]]),
    };
    const allowFull = () => ({ allowed: true, tier: "full" }) as const;

    for (const rawDotPath of [
      "/api/open/site/../acl/..",
      "/api/open/site/./acl/1",
      "/api/open/site/1/acl/..",
    ]) {
      expect(() =>
        validateAndPrepareRequest({
          request: { method: "PUT", path: rawDotPath },
          permission: "full",
          index: aclIndex,
          allowedTierCheck: allowFull,
        }),
      ).toThrowError(RequestGuardError);
      try {
        validateAndPrepareRequest({
          request: { method: "PUT", path: rawDotPath },
          permission: "full",
          index: aclIndex,
          allowedTierCheck: allowFull,
        });
      } catch (error) {
        expect((error as RequestGuardError).code).toBe("PATH_TRAVERSAL");
      }
    }
  });

  it("compiles and validates OpenAPI formats, nullable fields, vendor extensions, and duplicate enums", () => {
    const oasOp: NormalizedOperation = {
      method: "POST",
      path: "/api/open/policy/{id}",
      operationKey: "POST /api/open/policy/{id}",
      tags: ["policy"],
      parameters: [
        {
          name: "id",
          in: "path",
          required: true,
          schema: { type: "integer", format: "int64", example: 42 },
        },
        {
          name: "since",
          in: "query",
          required: false,
          schema: { type: "string", format: "date-time", nullable: true, "x-custom": true },
        },
      ],
      requestBodySchema: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "integer",
            enum: [0, 1, 1, 2],
            "x-enum-varnames": ["ALLOW", "DENY", "DENY_DUP", "CHALLENGE"],
            "x-enum-comments": { "0": "allow" },
          },
          note: {
            type: "string",
            nullable: true,
            example: "optional note",
            deprecated: false,
          },
        },
      },
      requestBodyRequired: true,
      tier: "full",
      category: "policy",
    };
    const oasIndex: OpenApiIndex = {
      basePath: "/api",
      totalDiscovered: 1,
      operations: [oasOp],
      byKey: new Map([[oasOp.operationKey, oasOp]]),
    };
    const allowFull = () => ({ allowed: true, tier: "full" }) as const;

    const prepared = validateAndPrepareRequest({
      request: {
        method: "POST",
        path: "/api/open/policy/123",
        query: { since: "2026-12-08T00:00:00Z" },
        body: { action: 1, note: null },
      },
      permission: "full",
      index: oasIndex,
      allowedTierCheck: allowFull,
    });
    expect(prepared.resolvedPath).toBe("/api/open/policy/123");
    expect(prepared.body).toEqual({ action: 1, note: null });

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/policy/123",
          body: { action: 99 },
        },
        permission: "full",
        index: oasIndex,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);

    // Exercise remaining OpenAPI format validators, combinators, items, additionalProperties,
    // nullable array/untyped schemas, and object enum deduplication.
    const cyclicSub: Record<string, unknown> = { type: "object", properties: {} };
    (cyclicSub["properties"] as Record<string, unknown>)["loop"] = cyclicSub;

    const richOp: NormalizedOperation = {
      method: "POST",
      path: "/api/open/rich",
      operationKey: "POST /api/open/rich",
      tags: ["policy"],
      parameters: [],
      requestBodySchema: {
        type: "object",
        properties: {
          i32: { type: "integer", format: "int32" },
          flt: { type: "number", format: "float" },
          dbl: { type: "number", format: "double" },
          tags: { type: "array", items: { type: "string" } },
          tuple: { type: "array", items: [{ type: "string" }, { type: "integer" }] },
          meta: { type: "object", additionalProperties: { type: "string" } },
          combo: {
            allOf: [{ type: "object" }],
            anyOf: [{ type: "object" }],
            oneOf: [{ type: "object" }],
          },
          excluded: { not: { type: "boolean" } },
          unionNull: { type: ["string", "number"], nullable: true },
          untypedNull: { nullable: true, description: "any or null" },
          enumObj: {
            enum: [{ a: 1, b: 2 }, { b: 2, a: 1 }, { a: 1 }, { b: 2 }],
            nullable: true,
          },
          blocked: false as unknown as Record<string, unknown>,
          cyclic: cyclicSub,
          notObject: null as unknown as Record<string, unknown>,
        },
      },
      requestBodyRequired: true,
      tier: "full",
      category: "policy",
    };
    const richIndex: OpenApiIndex = {
      basePath: "/api",
      totalDiscovered: 1,
      operations: [richOp],
      byKey: new Map([[richOp.operationKey, richOp]]),
    };

    const richPrepared = validateAndPrepareRequest({
      request: {
        method: "POST",
        path: "/api/open/rich",
        body: {
          i32: 42,
          flt: 1.5,
          dbl: 2.25,
          tags: ["a", "b"],
          tuple: ["x", 1],
          meta: { env: "prod" },
          combo: {},
          excluded: "ok",
          unionNull: null,
          untypedNull: null,
          enumObj: { a: 1 },
        },
      },
      permission: "full",
      index: richIndex,
      allowedTierCheck: allowFull,
    });
    expect(richPrepared.resolvedPath).toBe("/api/open/rich");

    // False boolean schema on a property must continue rejecting values.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/rich",
          body: { blocked: 123 },
        },
        permission: "full",
        index: richIndex,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);
  });
});

describe("OpenAPI schema mutation compatibility", () => {
  const allowFull = () => ({ allowed: true, tier: "full" }) as const;

  it("normalizes Draft-04 boolean exclusive bounds for query and path params", () => {
    const index = makeIndex([
      makeOperation("GET", "/api/open/range/{floor}", {
        parameters: [
          {
            name: "floor",
            in: "path",
            required: true,
            schema: { type: "integer", minimum: 1, exclusiveMinimum: true },
          },
          {
            name: "ceiling",
            in: "query",
            required: false,
            schema: { type: "integer", maximum: 10, exclusiveMaximum: true },
          },
          {
            name: "soft",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 5, exclusiveMinimum: false },
          },
        ],
      }),
    ]);

    const ok = validateAndPrepareRequest({
      request: { method: "GET", path: "/api/open/range/2", query: { ceiling: 9, soft: 5 } },
      permission: "full",
      index,
      allowedTierCheck: allowFull,
    });
    expect(ok.query["ceiling"]).toEqual(["9"]);

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/range/2", query: { soft: 4 } },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Query validation failed/);

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "GET", path: "/api/open/range/2", query: { ceiling: 10 } },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Query validation failed/);
  });

  it("validates OAS 3.1 prefixItems tuples with boolean additionalItems", () => {
    const index = makeIndex([
      makeOperation("POST", "/api/open/tuple", {
        requestBodySchema: {
          type: "object",
          properties: {
            pair: {
              type: "array",
              prefixItems: [{ type: "string" }, { type: "integer" }],
              items: false,
            },
            open: {
              type: "array",
              prefixItems: [{ type: "string" }],
              items: true,
            },
          },
        },
        requestBodyRequired: true,
      }),
    ]);

    const ok = validateAndPrepareRequest({
      request: {
        method: "POST",
        path: "/api/open/tuple",
        body: { pair: ["a", 1], open: ["x", "y", 3] },
      },
      permission: "full",
      index,
      allowedTierCheck: allowFull,
    });
    expect(ok.body).toEqual({ pair: ["a", 1], open: ["x", "y", 3] });

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/tuple",
          body: { pair: ["a", 1, 2], open: ["x"] },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/tuple",
          body: { pair: ["a", "b"], open: ["x"] },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);
  });

  it("recursively normalizes $defs, definitions, patternProperties, if/then/else, contains, and nullable", () => {
    const index = makeIndex([
      makeOperation("POST", "/api/open/nested", {
        requestBodySchema: {
          type: "object",
          $defs: {
            Bounded: {
              type: "integer",
              minimum: 2,
              exclusiveMinimum: true,
              "x-doc": "bounded",
            },
          },
          properties: {
            bounded: { $ref: "#/$defs/Bounded" },
          },
          definitions: {
            Nullable: { type: "string", nullable: true },
          },
          patternProperties: {
            "^count": { type: "integer", minimum: 0, exclusiveMinimum: false },
          },
          propertyNames: { type: "string", maxLength: 20 },
          contains: { type: "integer", minimum: 1 },
          if: { type: "object" },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema keyword, not a promise.
          then: { type: "object" },
          else: { type: "object" },
          dependentSchemas: {
            extra: { type: "boolean" },
          },
          nestedNullable: {
            type: "object",
            properties: {
              inner: { type: "string", nullable: true },
            },
          },
        },
        requestBodyRequired: true,
      }),
    ]);

    const ok = validateAndPrepareRequest({
      request: {
        method: "POST",
        path: "/api/open/nested",
        body: {
          bounded: 3,
          count1: 5,
          containsCheck: 2,
          nestedNullable: { inner: null },
        },
      },
      permission: "full",
      index,
      allowedTierCheck: allowFull,
    });
    expect(ok.body).toMatchObject({ bounded: 3 });

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/nested",
          body: { bounded: 2 },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);
  });

  it("handles union type arrays in query and path coercion", () => {
    const index = makeIndex([
      makeOperation("GET", "/api/open/union/{maybeId}", {
        parameters: [
          {
            name: "maybeId",
            in: "path",
            required: true,
            schema: { type: ["integer", "null"] },
          },
          {
            name: "mode",
            in: "query",
            required: false,
            schema: { type: ["integer", "string"] },
          },
          {
            name: "strict",
            in: "query",
            required: false,
            schema: { type: ["number", "null"] },
          },
        ],
      }),
    ]);

    const ok = validateAndPrepareRequest({
      request: {
        method: "GET",
        path: "/api/open/union/42",
        query: { mode: "7", strict: 1.5 },
      },
      permission: "full",
      index,
      allowedTierCheck: allowFull,
    });
    expect(ok.query["mode"]).toEqual(["7"]);
    expect(ok.query["strict"]).toEqual(["1.5"]);

    // Booleans must not pass for numeric union types.
    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "GET",
          path: "/api/open/union/42",
          query: { strict: true },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Query validation failed/);

    const stringMode = validateAndPrepareRequest({
      request: {
        method: "GET",
        path: "/api/open/union/42",
        query: { mode: "auto" },
      },
      permission: "full",
      index,
      allowedTierCheck: allowFull,
    });
    expect(stringMode.query["mode"]).toEqual(["auto"]);
  });

  it("supports const and OAS 3.1 type unions including null", () => {
    const index = makeIndex([
      makeOperation("POST", "/api/open/const", {
        requestBodySchema: {
          type: "object",
          properties: {
            kind: { const: "site" },
            optional: { type: ["string", "null"] },
          },
          required: ["kind"],
        },
        requestBodyRequired: true,
      }),
    ]);

    const ok = validateAndPrepareRequest({
      request: {
        method: "POST",
        path: "/api/open/const",
        body: { kind: "site", optional: null },
      },
      permission: "full",
      index,
      allowedTierCheck: allowFull,
    });
    expect(ok.body).toEqual({ kind: "site", optional: null });

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/const",
          body: { kind: "other" },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);
  });

  it("enforces OAS 3.1 dependentSchemas, dependentRequired, unevaluatedProperties, and Draft-07 tuple/dependencies", () => {
    const index = makeIndex([
      makeOperation("POST", "/api/open/oas31", {
        requestBodySchema: {
          type: "object",
          properties: {
            a: { type: "integer" },
            b: { type: "string" },
            tag: { type: "string" },
            extra: { type: "string" },
          },
          dependentSchemas: {
            a: { required: ["b"] },
          },
          dependentRequired: {
            tag: ["extra"],
          },
          unevaluatedProperties: false,
        },
        requestBodyRequired: true,
      }),
      makeOperation("POST", "/api/open/draft07", {
        requestBodySchema: {
          type: "object",
          properties: {
            tuple: {
              type: "array",
              items: [{ type: "string" }, { type: "integer" }],
              additionalItems: false,
            },
            k: { type: "string" },
            dep: { type: "number" },
          },
          dependencies: {
            k: ["dep"],
          },
        },
        requestBodyRequired: true,
      }),
    ]);

    // OAS 3.1 dependentSchemas + dependentRequired + unevaluatedProperties positive & negative
    expect(
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/oas31",
          body: { a: 1, b: "ok", tag: "t", extra: "v" },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }).body,
    ).toEqual({ a: 1, b: "ok", tag: "t", extra: "v" });

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/oas31", body: { a: 1 } },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/oas31", body: { tag: "t" } },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);

    expect(() =>
      validateAndPrepareRequest({
        request: { method: "POST", path: "/api/open/oas31", body: { a: 1, b: "ok", rogue: true } },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);

    // Draft-07 tuple items + dependencies positive & negative
    expect(
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/draft07",
          body: { tuple: ["x", 2], k: "y", dep: 3 },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }).body,
    ).toEqual({ tuple: ["x", 2], k: "y", dep: 3 });

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/draft07",
          body: { tuple: ["x", 2, "extra"] },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);

    expect(() =>
      validateAndPrepareRequest({
        request: {
          method: "POST",
          path: "/api/open/draft07",
          body: { k: "y" },
        },
        permission: "full",
        index,
        allowedTierCheck: allowFull,
      }),
    ).toThrow(/Request body validation failed/);
  });
});

const HEADER_NAME_SAFE = /^[a-zA-Z0-9-]+$/;
const VALUE_SAFE = /^[^\r\n\0]*$/;
const FORBIDDEN = new Set([
  "x-slce-api-token",
  "authorization",
  "cookie",
  "host",
  "x-http-method-override",
  "x-method-override",
  "x-http-method",
  "x-original-url",
  "x-rewrite-url",
  "transfer-encoding",
  "content-length",
  "connection",
  "upgrade",
  "proxy-authorization",
]);
