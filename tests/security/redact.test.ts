import { describe, expect, it } from "vitest";
import {
  formatSafeError,
  redactObjectFields,
  redactSecrets,
  redactSecretsInValue,
} from "../../src/security/redact.js";

describe("redactSecrets", () => {
  it("masks explicitly supplied secrets", () => {
    const text = "connecting to slce.example.com with token sk-abc123 from 10.0.0.8";
    const result = redactSecrets(text, ["slce.example.com", "sk-abc123", "10.0.0.8"]);
    expect(result).not.toContain("slce.example.com");
    expect(result).not.toContain("sk-abc123");
    expect(result).not.toContain("10.0.0.8");
    expect(result).toContain("[REDACTED]");
  });

  it("ignores empty secret values and undefined secrets", () => {
    expect(redactSecrets("hello", [])).toBe("hello");
    expect(redactSecrets("hello", [""])).toBe("hello");
    expect(redactSecrets("hello")).toBe("hello");
  });

  it("redacts header-style secrets at any line position", () => {
    const text = [
      "request failed:",
      "X-SLCE-API-TOKEN: abc.def",
      "Authorization: Basic dXNlcjpwYXNz",
      "Cookie: session=xyz; other=1",
      "Set-Cookie: id=abc; Path=/",
    ].join("\n");
    const result = redactSecrets(text);
    expect(result).not.toContain("abc.def");
    expect(result).not.toContain("dXNlcjpwYXNz");
    expect(result).not.toContain("session=xyz");
    expect(result).not.toContain("id=abc");
    expect(result).toContain("X-SLCE-API-TOKEN: [REDACTED]");
    expect(result).toContain("Authorization: [REDACTED]");
    expect(result).toContain("Cookie: [REDACTED]");
    expect(result).toContain("Set-Cookie: [REDACTED]");
    expect(result).toContain("Path=/");
    expect(result).toContain("request failed:");
  });

  it("redacts header names case-insensitively", () => {
    const result = redactSecrets("authorization: Bearer x");
    expect(result).toBe("authorization: [REDACTED]");
  });

  it("redacts PEM private key blocks including inner lines", () => {
    const text = [
      "key:",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA",
      "abcdef0123456789",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    const result = redactSecrets(text);
    expect(result).toBe("key:\n[REDACTED]\nafter");
  });

  it("redacts PEM blocks without the word RSA", () => {
    const text = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";
    expect(redactSecrets(text)).toBe("[REDACTED]");
  });

  it("redacts bearer tokens", () => {
    expect(redactSecrets("Bearer eyJhbGciOiJIUzI1NiJ9")).toBe("Bearer [REDACTED]");
    expect(redactSecrets("Bearer  abc-123.x_y")).toBe("Bearer [REDACTED]");
  });

  it("redacts token= and secret= patterns", () => {
    expect(redactSecrets("token=abc123&next=page")).toBe("token=[REDACTED]&next=page");
    expect(redactSecrets("url?secret=hunter2;x")).toBe("url?secret=[REDACTED];x");
    expect(redactSecrets("password=s3cr3t api_key=key_999")).toBe(
      "password=[REDACTED] api_key=[REDACTED]",
    );
  });

  it("applies secret masking before pattern redaction", () => {
    const result = redactSecrets("Bearer super-secret", ["super-secret"]);
    expect(result).toBe("Bearer [REDACTED]");
  });
});

describe("redactObjectFields", () => {
  it("redacts matching keys case-insensitively at any depth", () => {
    const value = {
      token: "abc",
      nested: {
        TOKEN: "def",
        keep: "ok",
        deeper: [{ secret: "ghi", list: [1, 2] }],
      },
    };
    const result = redactObjectFields(value, ["token", "secret"]) as typeof value;
    expect(result.token).toBe("[REDACTED]");
    expect(result.nested.TOKEN).toBe("[REDACTED]");
    expect(result.nested.keep).toBe("ok");
    const inner = (result.nested.deeper as unknown[])[0] as Record<string, unknown>;
    expect(inner["secret"]).toBe("[REDACTED]");
    expect(result.nested.deeper).not.toBe(value.nested.deeper);
  });

  it("does not mutate the original object", () => {
    const value = { token: "abc" };
    const result = redactObjectFields(value, ["token"]) as typeof value;
    expect(value.token).toBe("abc");
    expect(result.token).toBe("[REDACTED]");
  });

  it("preserves primitives and replaces non-plain objects with the fixed marker", () => {
    expect(redactObjectFields("plain", ["x"])).toBe("plain");
    expect(redactObjectFields(42, ["x"])).toBe(42);
    expect(redactObjectFields(null, ["x"])).toBeNull();
    const date = new Date(0);
    expect(redactObjectFields(date, ["x"])).toBe("[REDACTED]");
    const map = new Map<string, string>([["a", "b"]]);
    expect(redactObjectFields(map, ["x"])).toBe("[REDACTED]");
  });

  it("handles arrays of mixed content", () => {
    const value = [{ password: "x" }, "y", 3, null];
    const result = redactObjectFields(value, ["password"]) as unknown[];
    expect((result[0] as Record<string, unknown>)["password"]).toBe("[REDACTED]");
    expect(result[1]).toBe("y");
    expect(result[2]).toBe(3);
    expect(result[3]).toBeNull();
  });

  it("terminates circular references with the depth limit", () => {
    const circular: Record<string, unknown> = { token: "abc" };
    circular["self"] = circular;
    const result = redactObjectFields(circular, ["token"]) as Record<string, unknown>;
    expect(result["token"]).toBe("[REDACTED]");
    // The circular clone is truncated after the depth limit.
    expect(result["self"]).not.toBe(circular);
  });

  it("terminates deeply nested structures without stack overflow", () => {
    let deep: Record<string, unknown> = { token: "deep" };
    for (let i = 0; i < 200; i += 1) {
      deep = { nested: deep };
    }
    const result = redactObjectFields(deep, ["token"]) as Record<string, unknown>;
    expect(JSON.stringify(result)).not.toContain("deep");
    expect(JSON.stringify(result)).toContain("[REDACTED]");
  });
});

describe("formatSafeError", () => {
  it("formats Error instances and redacts secrets", () => {
    const result = formatSafeError(new Error("fetch failed for slce.example.com"), [
      "slce.example.com",
    ]);
    expect(result).toBe("fetch failed for [REDACTED]");
  });

  it("formats string errors and object errors with messages", () => {
    expect(formatSafeError("plain string")).toBe("plain string");
    expect(formatSafeError({ message: "obj boom" })).toBe("obj boom");
  });

  it("collapses newlines, tabs, and carriage returns into spaces", () => {
    const result = formatSafeError("line1\nline2\r\n\tline3");
    expect(result).toBe("line1 line2 line3");
  });

  it("stringifies other values", () => {
    expect(formatSafeError(42)).toBe("42");
    expect(formatSafeError(null)).toBe("null");
    expect(formatSafeError(undefined)).toBe("undefined");
  });

  it("redacts patterns in error strings", () => {
    const result = formatSafeError("401 with Authorization: Bearer abc123");
    expect(result).not.toContain("abc123");
    expect(result).toContain("Authorization: Bearer [REDACTED]");
  });
});

describe("redactSecretsInValue", () => {
  it("preserves schema maps without turning annotation values into schema metadata", () => {
    const input = {
      $defs: { token: { type: "integer" } },
      definitions: { cookie: false },
      dependentRequired: { token: ["cookie"] },
      headers: { cookie: { schema: { type: "string" } } },
      properties: { token: { type: "integer" } },
      examples: [{ properties: { token: "annotation-canary" } }],
    };
    const result = redactSecretsInValue(input, [], undefined, { schemaMetadata: true });
    expect(result).toEqual({
      ...input,
      examples: [{ properties: { token: "[REDACTED]" } }],
    });
    expect(result).not.toBe(input);
    expect(input.examples[0]?.properties.token).toBe("annotation-canary");
  });

  it("returns original value when secrets list is empty or contains only empty strings", () => {
    const input = { token: "abc", list: ["def"] };
    expect(redactSecretsInValue(input, [])).toBe(input);
    expect(redactSecretsInValue(input, [""])).toBe(input);
  });

  it("recursively scrubs secrets from strings, keys, arrays, and nested plain objects", () => {
    const date = new Date("2026-01-01T00:00:00Z");
    const input = {
      msg: "leaked secret-long and secret",
      "secret-key-field": { nested: "secret" },
      items: ["secret-long", 123, null, { deep: "prefix secret suffix" }],
      createdAt: date,
    };
    const result = redactSecretsInValue(input, ["secret", "secret-long"]) as Record<
      string,
      unknown
    >;
    expect(result["msg"]).toBe("leaked [REDACTED] and [REDACTED]");
    expect(result["[REDACTED]-key-field"]).toEqual({ nested: "[REDACTED]" });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(result["items"]).toEqual([
      "[REDACTED]",
      123,
      null,
      { deep: "prefix [REDACTED] suffix" },
    ]);
    expect(result["createdAt"]).toBe("[REDACTED]");
  });

  it("handles circular arrays, circular objects, and redacts over-depth subtrees safely", () => {
    const circObj: Record<string, unknown> = { text: "tok123" };
    circObj["self"] = circObj;
    const redactedObj = redactSecretsInValue(circObj, ["tok123"]) as Record<string, unknown>;
    expect(redactedObj["text"]).toBe("[REDACTED]");
    expect(redactedObj["self"]).toBe("[REDACTED]");

    const circArr: unknown[] = ["tok123"];
    circArr.push(circArr);
    const redactedArr = redactSecretsInValue(circArr, ["tok123"]) as unknown[];
    expect(redactedArr[0]).toBe("[REDACTED]");
    expect(redactedArr[1]).toBe("[REDACTED]");

    let deep: Record<string, unknown> = { leaf: "tok123" };
    for (let i = 0; i < 70; i += 1) {
      deep = { child: deep };
    }
    const redactedDeep = redactSecretsInValue(deep, ["tok123"]);
    expect(JSON.stringify(redactedDeep)).not.toContain("tok123");
    expect(JSON.stringify(redactedDeep)).toContain("[REDACTED]");
  });
});
