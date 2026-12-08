import { describe, expect, it } from "vitest";
import {
  DEFAULT_OUTPUT_MAX_CHARS,
  HARD_OUTPUT_MAX_CHARS,
  formatAndTruncateOutput,
} from "../../src/codemode/output.js";

function parseJson(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function truncationInfoOf(content: Record<string, unknown>): {
  originalChars: number;
  finalChars: number;
  reason: string;
} {
  return content["truncationInfo"] as {
    originalChars: number;
    finalChars: number;
    reason: string;
  };
}

describe("formatAndTruncateOutput", () => {
  it("preserves the payload shape when the output fits", () => {
    const value = { total: 2, data: [{ id: 1 }, { id: 2 }] };
    const result = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: true,
      value,
      logs: ["hello"],
      requestCount: 2,
    });

    expect(result.isError).toBe(false);
    expect(parseJson(result.text)).toEqual(result.structuredContent);
    expect(result.structuredContent["value"]).toEqual(value);
    expect(result.structuredContent["requestCount"]).toBe(2);
    expect(result.structuredContent["truncated"]).toBeUndefined();
  });

  it("trims large arrays while preserving pagination metadata", () => {
    const items = Array.from({ length: 1_500 }, (_, index) => ({
      id: index,
      label: `item-${index}`,
      blob: "x".repeat(60),
    }));

    const result = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: true,
      value: {
        total: items.length,
        count: items.length,
        page: 2,
        page_size: 1_000,
        limit: 1_000,
        offset: 1_000,
        has_more: true,
        items,
      },
      logs: [],
    });

    expect(result.text.length).toBeLessThanOrEqual(DEFAULT_OUTPUT_MAX_CHARS);
    const content = parseJson(result.text);
    expect(content).toEqual(result.structuredContent);
    expect(content["truncated"]).toBe(true);

    const payload = content["value"] as Record<string, unknown>;
    expect(payload["total"]).toBe(1_500);
    expect(payload["count"]).toBe(1_500);
    expect(payload["page"]).toBe(2);
    expect(payload["page_size"]).toBe(1_000);
    expect(payload["limit"]).toBe(1_000);
    expect(payload["offset"]).toBe(1_000);
    expect(payload["has_more"]).toBe(true);

    const trimmedItems = payload["items"] as unknown[];
    expect(trimmedItems.length).toBeGreaterThan(0);
    expect(trimmedItems.length).toBeLessThan(items.length);

    const info = truncationInfoOf(content);
    expect(info.originalChars).toBeGreaterThan(DEFAULT_OUTPUT_MAX_CHARS);
    expect(info.finalChars).toBe(result.text.length);
    expect(info.finalChars).toBeLessThanOrEqual(DEFAULT_OUTPUT_MAX_CHARS);
    expect(info.reason).toContain(String(DEFAULT_OUTPUT_MAX_CHARS));
  });

  it("trims top-level arrays and long strings", () => {
    const rows = Array.from({ length: 1_000 }, (_, index) => ({
      id: index,
      value: "y".repeat(80),
    }));

    const result = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: true,
      value: rows,
      logs: [],
    });

    const content = parseJson(result.text);
    const trimmedRows = content["value"] as unknown[];
    expect(trimmedRows.length).toBeLessThan(rows.length);
    expect(content["truncated"]).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(DEFAULT_OUTPUT_MAX_CHARS);
  });

  it("allows larger output when truncate is false, but respects the hard cap", () => {
    const belowHardCap = formatAndTruncateOutput({
      instance: "prod",
      mode: "search",
      ok: true,
      value: "a".repeat(80_000),
      logs: [],
      truncate: false,
    });

    expect(belowHardCap.text.length).toBeGreaterThan(DEFAULT_OUTPUT_MAX_CHARS);
    expect(belowHardCap.text.length).toBeLessThanOrEqual(HARD_OUTPUT_MAX_CHARS);
    expect(belowHardCap.structuredContent["truncated"]).toBeUndefined();

    const aboveHardCap = formatAndTruncateOutput({
      instance: "prod",
      mode: "search",
      ok: true,
      value: "a".repeat(200_000),
      logs: [],
      truncate: false,
    });

    expect(aboveHardCap.text.length).toBeLessThanOrEqual(HARD_OUTPUT_MAX_CHARS);
    expect(aboveHardCap.structuredContent["truncated"]).toBe(true);
    const info = truncationInfoOf(parseJson(aboveHardCap.text));
    expect(info.originalChars).toBeGreaterThan(HARD_OUTPUT_MAX_CHARS);
    expect(info.finalChars).toBe(aboveHardCap.text.length);
  });

  it("caps log entry count and total log characters", () => {
    const logs = Array.from({ length: 120 }, (_, index) => `log ${index} ${"z".repeat(100)}`);
    const result = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: true,
      value: { ok: true },
      logs,
    });

    const content = parseJson(result.text);
    const cappedLogs = content["logs"] as string[];
    expect(cappedLogs.length).toBeLessThanOrEqual(50);
    const totalChars = cappedLogs.reduce((sum, entry) => sum + entry.length, 0);
    expect(totalChars).toBeLessThanOrEqual(4_000);
    expect(content["logsTruncated"]).toBe(true);
  });

  it("redacts explicit secrets and bearer/token patterns from errors and logs", () => {
    const secret = "sup3r-secret-value";
    const result = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: false,
      logs: [`token=${secret}`, "Authorization: Bearer abcdef1234567890", "api_key=plain-key-1234"],
      error: {
        kind: "script",
        message: `request failed with ${secret} and Bearer abcdef1234567890`,
      },
      secrets: [secret],
    });

    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(secret);
    expect(result.text).not.toContain("abcdef1234567890");
    expect(result.text).not.toContain("plain-key-1234");
    expect(result.text).toContain("[redacted]");

    const content = parseJson(result.text);
    const error = content["error"] as { kind: string; message: string };
    expect(error.kind).toBe("script");
    expect(error.message).not.toContain(secret);
    expect(error.message).toContain("[redacted]");
    expect(Object.hasOwn(error, "stack")).toBe(false);
  });

  it("truncates nested objects with long strings, drops unshrinkable values, and caps error length", () => {
    const nested = {
      meta: { total: 5 },
      blobs: Array.from({ length: 15 }, (_, i) => ({
        id: i,
        payload: "x".repeat(3_000),
      })),
    };
    const nestedResult = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: true,
      value: nested,
      logs: [],
    });
    expect(nestedResult.text.length).toBeLessThanOrEqual(DEFAULT_OUTPUT_MAX_CHARS);
    expect(nestedResult.structuredContent["truncated"]).toBe(true);

    // Massive object map without trimmable array keys triggers string trim + dropValue fallback
    const wideObject: Record<string, string> = {};
    for (let i = 0; i < 400; i += 1) {
      wideObject[`k_${i}`] = "v".repeat(120);
    }
    const wideResult = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: true,
      value: wideObject,
      logs: Array.from({ length: 60 }, (_, i) => `entry-${i}-${"m".repeat(100)}`),
    });
    expect(wideResult.text.length).toBeLessThanOrEqual(DEFAULT_OUTPUT_MAX_CHARS);
    expect(wideResult.structuredContent["truncated"]).toBe(true);

    const longErr = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: false,
      logs: [],
      error: { kind: "script", message: "e".repeat(8_000) },
    });
    const errObj = longErr.structuredContent["error"] as { message: string };
    expect(errObj.message.length).toBeLessThanOrEqual(4_000);
  });

  it("redacts configured secrets present inside returned value payloads", () => {
    const secret = "super-secret-api-token-xyz";
    const result = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: true,
      value: { note: `token was ${secret}`, items: [secret, "ok"] },
      logs: [],
      secrets: [secret],
    });
    expect(result.text).not.toContain(secret);
    expect(result.text).toContain("[REDACTED]");
  });
});
