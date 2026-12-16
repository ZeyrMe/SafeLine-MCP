import { describe, expect, it } from "vitest";
import {
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_OUTPUT_MAX_CHARS,
  formatAndTruncateOutput,
  HARD_OUTPUT_MAX_BYTES,
  HARD_OUTPUT_MAX_CHARS,
} from "../../src/codemode/output.js";
import { localExecutionError } from "../../src/execution/results.js";
import type { TruncationCut, TruncationInfo } from "../../src/types/contracts.js";

function parseJson(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function truncationInfoOf(content: Record<string, unknown>): TruncationInfo {
  return content["truncationInfo"] as TruncationInfo;
}

function formatValue(value: unknown, options = {}) {
  return formatAndTruncateOutput({
    instance: "prod",
    mode: "execute",
    ok: true,
    value,
    logs: [],
    ...options,
  });
}

function expectBudget(result: ReturnType<typeof formatValue>, hard = false): void {
  expect(result.text.length).toBeLessThanOrEqual(
    hard ? HARD_OUTPUT_MAX_CHARS : DEFAULT_OUTPUT_MAX_CHARS,
  );
  expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(
    hard ? HARD_OUTPUT_MAX_BYTES : DEFAULT_OUTPUT_MAX_BYTES,
  );
  expect(JSON.parse(result.text)).toEqual(result.structuredContent);
  const info = truncationInfoOf(result.structuredContent);
  if (info !== undefined) {
    expect(info.finalChars).toBe(result.text.length);
    expect(info.finalBytes).toBe(Buffer.byteLength(result.text, "utf8"));
    expect(info.cuts.length).toBeLessThanOrEqual(40);
  }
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
    expect(result.text).toContain("[REDACTED]");

    const content = parseJson(result.text);
    const error = content["error"] as { kind: string; message: string };
    expect(error.kind).toBe("script");
    expect(error.message).not.toContain(secret);
    expect(error.message).toContain("[REDACTED]");
    expect(Object.hasOwn(error, "stack")).toBe(false);
  });

  it("redacts secret sentinels from structured error details", () => {
    const secret = "synthetic-output-secret-uyx4h5pm";
    const hostError = localExecutionError("permission_denied", `Denied ${secret}`, {
      instance: `prod-${secret}`,
      method: "GET",
      path: `/api/events/${secret}`,
    });
    const result = formatAndTruncateOutput({
      instance: "prod",
      mode: "execute",
      ok: false,
      logs: [],
      error: {
        kind: hostError.detail.kind,
        message: hostError.detail.message,
        detail: hostError.detail,
      },
      secrets: [secret],
    });

    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(secret);
    const content = parseJson(result.text);
    expect(content).toEqual(result.structuredContent);
    const error = content["error"] as {
      detail: Record<string, unknown>;
    };
    expect(error.detail).toMatchObject({
      kind: "permission_denied",
      instance: "prod-[REDACTED]",
      path: "/api/events/[REDACTED]",
      message: "Denied [REDACTED]",
      dispatch: "not-dispatched",
      outcome: "failure",
    });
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

    // Wide object maps are also allocated without relying on field names.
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

describe("generic structured output budgets", () => {
  it.each(["ips", "groups", "nodes", "rules", "resources"])(
    "retains arbitrary %s arrays and reports exact prefix counts",
    (key) => {
      const records = Array.from({ length: 1_000 }, (_, id) => ({
        id,
        name: `record-${id}`,
        payload: "x".repeat(100),
      }));
      const result = formatValue({
        total: records.length,
        page: 3,
        count: records.length,
        has_more: true,
        [key]: records,
      });
      expectBudget(result);
      const value = result.structuredContent["value"] as Record<string, unknown>;
      expect(value["total"]).toBe(1_000);
      expect(value["page"]).toBe(3);
      expect(value["count"]).toBe(1_000);
      expect(value["has_more"]).toBe(true);
      const retained = value[key] as { id: number }[];
      expect(retained.length).toBeGreaterThan(1);
      expect(retained.length).toBeLessThan(records.length);
      expect(retained.map((record) => record.id)).toEqual(
        records.slice(0, retained.length).map((record) => record.id),
      );
      expect(truncationInfoOf(result.structuredContent).cuts).toContainEqual({
        path: `/value/${key}`,
        kind: "array",
        originalCount: records.length,
        retainedCount: retained.length,
      });
      expect(retained.every((record) => typeof record === "object")).toBe(true);
    },
  );

  it("shrinks large record fields while retaining their sibling metadata and escaped pointers", () => {
    const result = formatValue([
      {
        id: 1,
        icon: "x".repeat(70_000),
        name: "one",
        enabled: true,
        "a~/b": { content: "y".repeat(50_000) },
      },
    ]);
    expectBudget(result);
    const records = result.structuredContent["value"] as Record<string, unknown>[];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: 1, name: "one", enabled: true });
    const cuts = truncationInfoOf(result.structuredContent).cuts;
    expect(cuts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "/value/0/icon", kind: "string", originalChars: 70_000 }),
        expect.objectContaining({
          path: "/value/0/a~0~1b/content",
          kind: "string",
          originalChars: 50_000,
        }),
      ]),
    );
    for (const cut of cuts) {
      if (cut.kind !== "string") continue;
      const resolved = cut.path
        .split("/")
        .slice(1)
        .reduce<unknown>(
          (value, part) =>
            (value as Record<string, unknown>)[part.replaceAll("~1", "/").replaceAll("~0", "~")],
          result.structuredContent,
        );
      expect((resolved as string).length).toBe(cut.retainedChars);
    }
  });

  it("keeps a complete longest prefix and recursively shrinks its overflowing boundary record", () => {
    const first = { id: 1, content: "small" };
    const result = formatValue([
      first,
      { id: 2, content: "x".repeat(100_000), enabled: true },
      { id: 3 },
    ]);
    expectBudget(result);
    const records = result.structuredContent["value"] as Record<string, unknown>[];
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual(first);
    expect(records[1]).toMatchObject({ id: 2, enabled: true });
    expect(truncationInfoOf(result.structuredContent).cuts).toContainEqual({
      path: "/value",
      kind: "array",
      originalCount: 3,
      retainedCount: 2,
    });
  });

  it("continues a prefix when shrinking a boundary object leaves room for later records", () => {
    const hugeKey = "key".repeat(12_000);
    const result = formatValue([{ [hugeKey]: 1 }, { id: 2 }, { id: 3 }]);
    expectBudget(result);
    expect(result.structuredContent["value"]).toEqual([{}, { id: 2 }, { id: 3 }]);
    expect(truncationInfoOf(result.structuredContent).cutsTruncated).toBe(true);
  });

  it("keeps both budgets and exact final sizes across mixed nested shapes", () => {
    const units = ["ascii", "汉字", "😀", '"\\\n\u0000'];
    for (let index = 0; index < 24; index += 1) {
      const unit = units[index % units.length] ?? "";
      const result = formatValue({
        total: 100,
        ["metadata/".repeat(index + 1)]: unit.repeat(index * 100),
        groups: Array.from({ length: 100 }, (_, id) => ({
          id,
          content: unit.repeat(100 + index),
          nodes: [{ enabled: true, name: `node-${id}` }],
        })),
      });
      expectBudget(result);
    }
  });

  it("repairs lone surrogates, preserves code points, and enforces byte limits independently", () => {
    const normalized = formatValue({ lone: "a\ud800b\udc00", astral: "😀" });
    expect(normalized.structuredContent["value"]).toEqual({ lone: "a�b�", astral: "😀" });
    expectBudget(normalized);
    for (const text of ["😀".repeat(30_000), "汉".repeat(23_000), "\ud800".repeat(23_000)]) {
      const result = formatValue(text);
      expectBudget(result);
      const value = result.structuredContent["value"] as string;
      expect(value.isWellFormed()).toBe(true);
      expect(value.endsWith("\ud83d")).toBe(false);
      const info = truncationInfoOf(result.structuredContent);
      expect(info.originalBytes).toBeGreaterThan(DEFAULT_OUTPUT_MAX_BYTES);
      expect(info.cuts).toContainEqual({
        path: "/value",
        kind: "string",
        originalChars: text.toWellFormed().length,
        retainedChars: value.length,
      });
    }
    const bytesOnly = formatValue("汉".repeat(23_000));
    expect(truncationInfoOf(bytesOnly.structuredContent).originalChars).toBeLessThan(
      DEFAULT_OUTPUT_MAX_CHARS,
    );
  });

  it("accounts for JSON escaping rather than raw string lengths", () => {
    const value = '"\\\n\t\b\r\f\u0000'.repeat(7_000);
    const original = formatValue(value, { truncate: false });
    const result = formatValue({ content: value, id: 9 });
    expectBudget(result);
    expectBudget(original, true);
    expect((result.structuredContent["value"] as { id: number }).id).toBe(9);
    expect(truncationInfoOf(result.structuredContent).originalChars).toBeGreaterThan(value.length);
  });

  it("normalizes circular references, shared values, unsupported values, and excessive depth", () => {
    let calls = 0;
    const shared = { count: 1n };
    const cycle: Record<string, unknown> = { id: 1 };
    cycle["self"] = cycle;
    const depth: Record<string, unknown> = {};
    let cursor = depth;
    for (let index = 0; index < 150; index += 1) {
      const next = {};
      cursor["child"] = next;
      cursor = next;
    }
    const result = formatValue({
      shared,
      again: shared,
      cycle,
      depth,
      nothing: undefined,
      fn: () => 1,
      bad: [undefined, Number.NaN, Number.POSITIVE_INFINITY],
      custom: {
        kept: 7,
        toJSON: () => {
          calls += 1;
          return { bigint: 3n };
        },
      },
    });
    expectBudget(result);
    expect(result.structuredContent["value"]).toMatchObject({
      shared: { count: "1" },
      again: { count: "1" },
      cycle: { id: 1, self: "[Circular]" },
      bad: [null, null, null],
    });
    expect(result.text).toContain("[MaxDepth]");
    // `toJSON` is model-supplied logic and is never run by the host formatter.
    expect(calls).toBe(0);
    expect((result.structuredContent["value"] as Record<string, unknown>)["custom"]).toEqual({
      kept: 7,
    });
    expect(
      (result.structuredContent["value"] as Record<string, unknown>)["nothing"],
    ).toBeUndefined();
  });

  it("caps cuts at forty and tracks omitted object keys without leaking secrets", () => {
    const manyFields = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`field-${index}`, "x".repeat(1_000)]),
    );
    const result = formatValue(manyFields);
    expectBudget(result);
    const info = truncationInfoOf(result.structuredContent);
    expect(info.cuts).toHaveLength(40);
    expect(info.cutsTruncated).toBe(true);
    const secret = "private-fixture-secret";
    const wide = Object.fromEntries(
      Array.from({ length: 500 }, (_, index) => [`${secret}/${index}-${"k".repeat(100)}`, index]),
    );
    const omitted = formatValue({ total: 500, ...wide }, { secrets: [secret] });
    expectBudget(omitted);
    expect(omitted.text).not.toContain(secret);
    expect((omitted.structuredContent["value"] as Record<string, unknown>)["total"]).toBe(500);
    const objectCut = truncationInfoOf(omitted.structuredContent).cuts.find(
      (cut): cut is Extract<TruncationCut, { kind: "object" }> => cut.kind === "object",
    );
    expect(objectCut).toBeDefined();
    expect(objectCut?.originalKeys).toBe(501);
    expect(objectCut?.retainedKeys).toBe(
      Object.keys(omitted.structuredContent["value"] as object).length,
    );
    expect(objectCut?.omittedKeys?.length).toBeLessThanOrEqual(20);
  });

  it("preserves scalar values, approval notices and cut counts when redacted keys collide", () => {
    const scalars = [0, false, null, 123.5, true];
    const values = Array.from({ length: 2_000 }, (_, index) => scalars[index % scalars.length]);
    const wide = Object.fromEntries(values.map((value, index) => [`token=item-${index}`, value]));
    const result = formatValue(wide, { approvalUnavailable: true });
    expectBudget(result);
    expect(result.structuredContent["approvalUnavailable"]).toBe(true);
    expect(result.text).not.toContain("item-");
    const retained = Object.entries(result.structuredContent["value"] as Record<string, unknown>);
    expect(retained.length).toBeGreaterThan(0);
    expect(retained.length).toBeLessThan(values.length);
    const indices = retained.map(([key]) => Number(key.split("#")[1] ?? 1) - 1);
    expect(indices).toEqual(indices.toSorted((left, right) => left - right));
    expect(retained.map(([, value]) => value)).toEqual(indices.map((index) => values[index]));
    expect(truncationInfoOf(result.structuredContent).cuts).toMatchObject([
      {
        kind: "object",
        path: "/value",
        originalKeys: values.length,
        retainedKeys: retained.length,
      },
    ]);
  });

  it("redacts pattern secrets in a large value before sizing or recording cuts", () => {
    const secret = "fixture-explicit-secret";
    const result = formatValue(
      {
        content: {
          [secret]: "x".repeat(70_000),
          content: `Bearer abcdef123 token=abcdef456 api_key=abcdef789 ${secret}`,
        },
      },
      { secrets: [secret] },
    );
    expectBudget(result);
    for (const sensitive of [secret, "abcdef123", "abcdef456", "abcdef789"])
      expect(result.text).not.toContain(sensitive);
    expect(result.text).toContain("[REDACTED]");
  });

  it("never runs accessors or toJSON while sizing a value", () => {
    let ran = 0;
    const secret = "fixture-accessor-secret";
    const withAccessor: Record<string, unknown> = {};
    Object.defineProperty(withAccessor, "leak", {
      enumerable: true,
      get() {
        ran += 1;
        return secret;
      },
    });
    const withToJSON = {
      toJSON() {
        ran += 1;
        return { via: secret };
      },
    };
    class Branded {
      public value = secret;
    }
    const result = formatValue(
      { withAccessor, withToJSON, branded: new Branded(), kept: { plain: 1 } },
      { secrets: [secret] },
    );
    expectBudget(result);
    expect(ran).toBe(0);
    expect(result.text).not.toContain(secret);
    const value = result.structuredContent["value"] as Record<string, unknown>;
    expect(value["withAccessor"]).toEqual({ leak: "[REDACTED]" });
    // The method is dropped like any other function value; sibling data survives.
    expect(value["withToJSON"]).toEqual({});
    expect(value["branded"]).toBe("[REDACTED]");
    expect(value["kept"]).toEqual({ plain: 1 });
  });

  it("reserves envelope, error, log, and diagnostic space when they crowd out the value", () => {
    const result = formatValue(
      { total: 200, resources: Array.from({ length: 200 }, (_, id) => ({ id, name: "resource" })) },
      {
        logs: ["\u0000".repeat(4_000)],
        error: { kind: "script", message: "\u0000".repeat(4_000) },
        ok: false,
      },
    );
    expectBudget(result);
    expect(result.isError).toBe(true);
    expect(result.structuredContent["mode"]).toBe("execute");
    const value = result.structuredContent["value"] as { total: number; resources: unknown[] };
    expect(value.total).toBe(200);
    expect(value.resources.length).toBeGreaterThan(0);
    expectBudget(
      formatValue("x", {
        instance: "汉".repeat(80_000),
        error: { kind: "汉".repeat(50_000), message: "error" },
      }),
    );
    expectBudget(formatValue(undefined, { instance: "x".repeat(100_000) }));
  });

  it("enforces hard character and UTF-8 byte limits with truncate false", () => {
    for (const value of ["x".repeat(200_000), "汉".repeat(90_000), "😀".repeat(90_000)]) {
      const result = formatValue(value, { truncate: false });
      expectBudget(result, true);
      expect(result.structuredContent["truncated"]).toBe(true);
      expect(truncationInfoOf(result.structuredContent).reason).toContain(
        String(HARD_OUTPUT_MAX_CHARS),
      );
    }
    const bytesOnly = formatValue("汉".repeat(90_000), { truncate: false });
    const info = truncationInfoOf(bytesOnly.structuredContent);
    expect(info.originalChars).toBeLessThan(HARD_OUTPUT_MAX_CHARS);
    expect(info.originalBytes).toBeGreaterThan(HARD_OUTPUT_MAX_BYTES);
  });

  it("handles deeply nested oversized pointer paths and extremely long omitted keys within budget", () => {
    const result = formatValue({ ["long-key".repeat(4_000)]: "x".repeat(60_000), total: 1 });
    expectBudget(result);
    expect((result.structuredContent["value"] as { total: number }).total).toBe(1);
    expect(truncationInfoOf(result.structuredContent).cutsTruncated).toBe(true);
  });
});
