import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_OUTPUT_MAX_CHARS,
  formatAndTruncateOutput,
  HARD_OUTPUT_MAX_BYTES,
  HARD_OUTPUT_MAX_CHARS,
} from "../src/codemode/output.js";
import type {
  ResourceCandidate,
  ResourceDetection,
  ResourceObserver,
  ResourceReference,
} from "../src/resources/contracts.js";
import * as detection from "../src/resources/detect.js";
import { type ResourceSession, ResourceStore } from "../src/resources/store.js";
import type { TruncationInfo } from "../src/types/contracts.js";

type DetectorFn = (text: string, chargeInflate: (bytes: number) => boolean) => ResourceDetection;

const detector = vi.hoisted(() => ({
  fn: ((_text: string) => ({ decision: "keep" })) as DetectorFn,
  calls: 0,
}));

vi.mock(import("../src/resources/detect.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  detectResourceString: (
    text: string,
    _secrets: unknown,
    chargeInflate = () => true,
  ): ResourceDetection => {
    detector.calls += 1;
    return detector.fn(text, chargeInflate);
  },
}));

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

interface FakeReserveCall {
  readonly instance: string;
  readonly candidates: readonly ResourceCandidate[];
}

class FakeTransaction {
  readonly references: readonly ResourceReference[];
  committed: readonly string[] | undefined;
  rolledBack = false;

  constructor(
    private readonly session: FakeSession,
    references: readonly ResourceReference[],
    private readonly commitError: unknown,
  ) {
    this.references = references;
  }

  commit(selectedUris: readonly string[], signal?: AbortSignal): void {
    if (signal?.aborted === true) throw abortError();
    if (this.commitError !== undefined) throw this.commitError;
    this.committed = [...selectedUris];
    this.session.committedUris.push(...selectedUris);
  }

  rollback(): void {
    this.rolledBack = true;
  }
}

class FakeSession {
  readonly calls: FakeReserveCall[] = [];
  readonly transactions: FakeTransaction[] = [];
  readonly bytesByUri = new Map<string, Uint8Array>();
  readonly refsByUri = new Map<string, ResourceReference>();
  readonly committedUris: string[] = [];
  accept = Number.POSITIVE_INFINITY;
  reserveError: unknown;
  commitError: unknown;
  onReserve: (() => void) | undefined;
  private counter = 0;

  reserve(
    instance: string,
    candidates: readonly ResourceCandidate[],
    _observe?: ResourceObserver,
  ): FakeTransaction {
    this.calls.push({ instance, candidates: [...candidates] });
    this.onReserve?.();
    if (this.reserveError !== undefined) throw this.reserveError;
    const accepted = candidates.slice(0, this.accept);
    const references = accepted.map((candidate) => {
      this.counter += 1;
      const uri = `safeline-resource://${this.counter.toString(16).padStart(48, "0")}`;
      const reference: ResourceReference = {
        path: candidate.path,
        uri,
        kind: candidate.kind,
        mimeType: candidate.mimeType,
        bytes: candidate.bytes.byteLength,
        expiresAt: 1_800_000_000_000,
      };
      this.bytesByUri.set(uri, Uint8Array.from(candidate.bytes));
      this.refsByUri.set(uri, reference);
      return reference;
    });
    const transaction = new FakeTransaction(this, references, this.commitError);
    this.transactions.push(transaction);
    return transaction;
  }
}

function textDataUrl(text: string): string {
  return `data:text/plain;base64,${Buffer.from(text, "utf8").toString("base64")}`;
}

function media(seed: string): string {
  return textDataUrl(`${seed}:${"x".repeat(1_600)}`);
}

function decodedTextFromDataUrl(text: string): string | undefined {
  const prefix = "data:text/plain;base64,";
  if (!text.startsWith(prefix)) return undefined;
  return Buffer.from(text.slice(prefix.length), "base64").toString("utf8");
}

function formatValue(
  value: unknown,
  options: Partial<Parameters<typeof formatAndTruncateOutput>[0]> = {},
) {
  return formatAndTruncateOutput({
    instance: "prod",
    mode: "execute",
    ok: true,
    value,
    logs: [],
    ...options,
  });
}

function parseContent(result: ReturnType<typeof formatValue>): Record<string, unknown> {
  expect(JSON.parse(result.text)).toEqual(result.structuredContent);
  return result.structuredContent;
}

function lossesOf(content: Record<string, unknown>): readonly string[] {
  return (content["normalizationLoss"] as readonly string[] | undefined) ?? [];
}

function infoOf(content: Record<string, unknown>): TruncationInfo {
  return content["truncationInfo"] as TruncationInfo;
}

function expectFinalSize(result: ReturnType<typeof formatValue>, hard = false): void {
  expect(result.text.length).toBeLessThanOrEqual(
    hard ? HARD_OUTPUT_MAX_CHARS : DEFAULT_OUTPUT_MAX_CHARS,
  );
  expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(
    hard ? HARD_OUTPUT_MAX_BYTES : DEFAULT_OUTPUT_MAX_BYTES,
  );
  const info = infoOf(result.structuredContent);
  if (info !== undefined) {
    expect(info.finalChars).toBe(result.text.length);
    expect(info.finalBytes).toBe(Buffer.byteLength(result.text, "utf8"));
  }
}

function resolvePointer(root: Record<string, unknown>, path: string): unknown {
  let current: unknown = root;
  for (const raw of path.slice(1).split("/")) {
    if (current === null || typeof current !== "object") return undefined;
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function expectReferencesResolve(content: Record<string, unknown>): void {
  const refs = (content["resources"] as ResourceReference[] | undefined) ?? [];
  for (const ref of refs) {
    expect(resolvePointer(content, ref.path)).toBe("[Resource]");
    expect(ref.uri).toMatch(/^safeline-resource:\/\/[0-9a-f]{48}$/u);
  }
}

function resourceSession(overrides: Partial<FakeSession> = {}): FakeSession & ResourceSession {
  const session = new FakeSession();
  Object.assign(session, overrides);
  return session as unknown as FakeSession & ResourceSession;
}

beforeEach(() => {
  detector.calls = 0;
  detector.fn = () => ({ decision: "keep" });
});

describe("normalization loss accounting", () => {
  it("marks truncated for circular, accessor, unsupported, and depth loss even when the envelope fits", () => {
    const cycle: Record<string, unknown> = { id: 1 };
    cycle["self"] = cycle;
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, "leak", {
      enumerable: true,
      get: () => "fixture-secret",
    });
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let index = 0; index < 150; index += 1) {
      const next: Record<string, unknown> = {};
      cursor["child"] = next;
      cursor = next;
    }
    const result = formatValue({
      cycle,
      accessor,
      fn: () => 1,
      bad: Number.NaN,
      deep,
    });
    const content = parseContent(result);
    expect(result.isError).toBe(false);
    expect(content["truncated"]).toBe(true);
    expect(lossesOf(content)).toEqual(
      expect.arrayContaining(["circular", "accessor", "unsupported", "max-depth"]),
    );
    expectFullSizedInfo(result);
    expect(result.text).not.toContain("fixture-secret");
  });

  it("bounds sparse arrays at the shared node budget", () => {
    const sparse = new Array(1_000_000_000);
    const result = formatValue(sparse);
    const content = parseContent(result);
    expect(content["truncated"]).toBe(true);
    expect(lossesOf(content)).toContain("node-budget");
    expectFinalSize(result);
  });

  it("marks malformed UTF-16 normalization as partial recovery", () => {
    const value = `${"A".repeat(30_000)}\ud800`;
    const result = formatValue(value, {
      resources: { session: resourceSession(), instance: "prod" },
    });
    expect(parseContent(result)["recovery"]).toBe("partial");
  });

  it("treats truncated cut diagnostics as value loss", () => {
    const key = "k".repeat(30_000);
    const result = formatValue(
      { [key]: "x".repeat(30_000), keep: "kept" },
      { resources: { session: resourceSession(), instance: "prod" } },
    );
    const content = parseContent(result);
    expect(content["recovery"]).toBe("complete");
    expect(content["resources"]).toHaveLength(1);
    expect((content["truncationInfo"] as Record<string, unknown>)["cutsTruncated"]).toBe(true);
    detector.fn = (text) =>
      text.startsWith("data:")
        ? {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from("safe".repeat(800)),
          }
        : { decision: "keep" };
    const mixed = formatValue(
      { [key]: "x".repeat(30_000), m: media("safe") },
      { resources: { session: resourceSession(), instance: "prod" } },
    );
    expect(parseContent(mixed)["recovery"]).toBe("partial");
  });

  it("flags a redaction text-budget failure instead of silently replacing the value", () => {
    const result = formatValue("a".repeat(4 * 1024 * 1024 + 1));
    const content = parseContent(result);
    expect(lossesOf(content)).toContain("redaction-budget");
    expect(content["truncated"]).toBe(true);
    expectFinalSize(result);
  });

  it("redacts sensitive field names in the final projected body", () => {
    const password = ["roitgtyfu", "plvytuuw", "sk7m0p"].join("-");
    const apiKey = ["zfppirspr", "qvx", "thy", "2g9r1l"].join("-");
    let getterCalls = 0;
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, "password", {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return password;
      },
    });
    const result = formatValue({
      password,
      "api-key": apiKey,
      safe: "kept",
      ip: "203.0.113.7",
      note: "ordinary-value",
      accessor,
    });
    const value = parseContent(result)["value"] as Record<string, unknown>;
    expect(value["password"]).toBe("[REDACTED]");
    expect(value["api-key"]).toBe("[REDACTED]");
    expect(value["safe"]).toBe("kept");
    expect(value["ip"]).toBe("203.0.113.7");
    expect(value["note"]).toBe("ordinary-value");
    expect((value["accessor"] as Record<string, unknown>)["password"]).toBe("[REDACTED]");
    expect(getterCalls).toBe(0);
    expect(result.text).not.toContain(password);
    expect(result.text).not.toContain(apiKey);
  });

  it("preserves colliding redacted keys with deterministic suffixes", () => {
    const first = "collision-key-one-9071";
    const second = "collision-key-two-3348";
    const result = formatValue(
      Object.fromEntries([
        [first, 1],
        [second, 2],
      ]),
      {
        secrets: [first, second],
      },
    );
    const value = parseContent(result)["value"] as Record<string, unknown>;
    expect(value["[REDACTED]"]).toBe(1);
    expect(value["[REDACTED]#2"]).toBe(2);
    expect(result.text).not.toContain(first);
    expect(result.text).not.toContain(second);
  });

  it("preserves explicit suffix keys while allocating collision suffixes", () => {
    const result = formatValue(
      Object.fromEntries([
        ["token=[REDACTED]#2", 1],
        ["token=first-value", 2],
        ["token=second-value", 3],
        ["token=third-value", 4],
      ]),
    );
    const values = Object.values(parseContent(result)["value"] as Record<string, unknown>);
    expect(values).toEqual([1, 2, 3, 4]);
  });
});

describe("resource offload", () => {
  it("commits and reads through the real resource store", () => {
    detector.fn = () => ({
      decision: "offload",
      kind: "text",
      mimeType: "text/plain",
      bytes: Buffer.from("stored-through-real-store", "utf8"),
    });
    const store = new ResourceStore({ now: () => 1_000 });
    const session = store.createSession((instance) => instance === "prod");
    try {
      const result = formatValue(
        { data: media("real-store") },
        { resources: { session, instance: "prod" } },
      );
      const content = parseContent(result);
      const refs = content["resources"] as ResourceReference[];
      expect(refs).toHaveLength(1);
      expect(refs[0]?.expiresAt).toBeGreaterThan(1_000);
      const chunk = session.read("prod", refs[0]?.uri, 0, 1_024);
      expect(Buffer.from(chunk.data, "base64").toString("utf8")).toBe("stored-through-real-store");
      expect(chunk.eof).toBe(true);
    } finally {
      store.close();
    }
  });

  it("replaces accepted media with an atom and publishes authoritative references", () => {
    detector.fn = (text) => {
      const decoded = decodedTextFromDataUrl(text);
      return decoded === undefined
        ? { decision: "keep" }
        : {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from(decoded, "utf8"),
          };
    };
    const session = resourceSession();
    const result = formatValue(
      { data: media("alpha"), total: 1 },
      { resources: { session, instance: "prod" } },
    );
    const content = parseContent(result);
    const value = content["value"] as Record<string, unknown>;
    expect(value["data"]).toBe("[Resource]");
    expect(value["total"]).toBe(1);
    expect(content["truncated"]).toBeUndefined();
    expect(content["recovery"]).toBe("complete");
    const refs = content["resources"] as ResourceReference[];
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      path: "/value/data",
      kind: "text",
      mimeType: "text/plain",
    });
    expect(refs[0]?.bytes).toBeGreaterThan(1_600);
    expect(session.committedUris).toEqual([refs[0]?.uri]);
    expectReferencesResolve(content);
  });

  it("omits recognized unsafe media with a fixed marker and explicit unavailable recovery", () => {
    detector.fn = (text) =>
      text.startsWith("data:image/")
        ? { decision: "omit", reason: "unsupported_media" }
        : { decision: "keep" };
    const session = resourceSession();
    const result = formatValue(
      { image: `data:image/jpeg;base64,${"A".repeat(2_100)}` },
      { resources: { session, instance: "prod" } },
    );
    const content = parseContent(result);
    const value = content["value"] as Record<string, unknown>;
    expect(value["image"]).toBe("[Resource omitted]");
    expect(content["resources"]).toBeUndefined();
    expect(content["recovery"]).toBe("unavailable");
    expect(lossesOf(content)).toContain("media-omitted");
    expect(result.isError).toBe(false);
    expect(result.text).not.toContain("data:image");
  });

  it("encodes RFC 6901 paths including empty, slash, tilde, and __proto__ keys", () => {
    detector.fn = (text) => {
      const decoded = decodedTextFromDataUrl(text);
      return decoded === undefined
        ? { decision: "keep" }
        : {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from(decoded, "utf8"),
          };
    };
    const session = resourceSession();
    const value = Object.fromEntries([
      ["", media("empty")],
      ["a/b", media("slash")],
      ["m~n", media("tilde")],
      ["__proto__", media("proto")],
      ["artifacts", { keep: true }],
    ]);
    const result = formatValue(value, { resources: { session, instance: "prod" } });
    const content = parseContent(result);
    const refs = content["resources"] as ResourceReference[];
    expect(refs.map((ref) => ref.path).sort()).toEqual(
      ["/value/", "/value/__proto__", "/value/a~1b", "/value/m~0n"].sort(),
    );
    const payload = content["value"] as Record<string, unknown>;
    expect(payload["artifacts"]).toEqual({ keep: true });
    expect(Object.hasOwn(payload, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(payload, "__proto__")?.value).toBe("[Resource]");
    expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expectReferencesResolve(content);
  });

  it("never retains a reference whose sentinel path was cropped", () => {
    detector.fn = (text) => {
      const decoded = decodedTextFromDataUrl(text);
      return decoded === undefined
        ? { decision: "keep" }
        : {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from(decoded, "utf8"),
          };
    };
    const session = resourceSession();
    const result = formatValue(["z".repeat(30_000), media("late")], {
      resources: { session, instance: "prod" },
    });
    const content = parseContent(result);
    expect(content["truncated"]).toBe(true);
    const refs = (content["resources"] as ResourceReference[] | undefined) ?? [];
    expect(refs).toHaveLength(0);
    expect(session.committedUris).toEqual([]);
    expect(JSON.stringify(content)).not.toMatch(/\[Resource[^\]]*$/u);
  });

  it("bounds candidate detection and references without copying every payload", () => {
    detector.fn = (text) => {
      const decoded = decodedTextFromDataUrl(text);
      return decoded === undefined
        ? { decision: "keep" }
        : {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from(decoded, "utf8"),
          };
    };
    const session = resourceSession();
    const items = Array.from({ length: 2_000 }, (_, index) => media(String(index)));
    const result = formatValue(
      { items, total: items.length },
      {
        resources: { session, instance: "prod" },
      },
    );
    const content = parseContent(result);
    const refs = (content["resources"] as ResourceReference[] | undefined) ?? [];
    expect(refs.length).toBeLessThanOrEqual(32);
    expect(detector.calls).toBeLessThanOrEqual(256);
    expect(session.calls[0]?.candidates.length).toBeLessThanOrEqual(32);
    expect(result.text).not.toContain("data:text/plain;base64,");
    expectReferencesResolve(content);
    const metadata = JSON.stringify({
      resources: refs,
      recovery: content["recovery"],
    });
    expect(metadata.length).toBeLessThanOrEqual(6_000);
    expect(Buffer.byteLength(metadata, "utf8")).toBeLessThanOrEqual(12_000);
    expectFinalSize(result);
  });

  it("does not consume media inspections on ordinary long text", () => {
    detector.fn = (text) =>
      text.startsWith("data:")
        ? { decision: "offload", kind: "text", mimeType: "text/plain", bytes: Buffer.from("ok") }
        : { decision: "keep" };
    const session = resourceSession();
    const result = formatValue(
      { notes: Array(256).fill("plain text ".repeat(210)), attachment: media("last") },
      { resources: { session, instance: "prod" } },
    );
    const content = parseContent(result);
    expect(content["resources"]).toMatchObject([{ path: "/value/attachment" }]);
    expectReferencesResolve(content);
    expect(detector.calls).toBe(1);
    expectFinalSize(result);
  });

  it("charges inflation across all images even if every decoded image is rejected", () => {
    let inflations = 0;
    detector.fn = (_text, chargeInflate) => {
      if (!chargeInflate(1024 * 1024)) return { decision: "omit", reason: "media_budget" };
      inflations += 1;
      return { decision: "omit", reason: "unsafe_media" };
    };
    const session = resourceSession();
    const result = formatValue(Array(12).fill(media("compressed")), {
      resources: { session, instance: "prod" },
    });
    expect(inflations).toBe(7);
    expect(lossesOf(parseContent(result))).toContain("media-budget");
    expect(session.calls).toHaveLength(0);
  });

  it("omits raw recognized media after the quota without decoding the remainder", () => {
    detector.fn = () => ({
      decision: "offload",
      kind: "binary",
      mimeType: "image/png",
      bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
    });
    const session = resourceSession();
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(3_000),
    ]).toString("base64");
    const result = formatValue(
      { items: Array.from({ length: 500 }, () => png) },
      { resources: { session, instance: "prod" } },
    );
    const content = parseContent(result);
    const refs = (content["resources"] as ResourceReference[] | undefined) ?? [];
    expect(refs.length).toBeLessThanOrEqual(32);
    expect(detector.calls).toBeLessThanOrEqual(32);
    expect(result.text).not.toContain("iVBORw0KGgo");
    expectReferencesResolve(content);
  });

  it("keeps metadata under its own budget and omits excess references", () => {
    detector.fn = () => ({
      decision: "offload",
      kind: "text",
      mimeType: "text/plain",
      bytes: Buffer.from("stored", "utf8"),
    });
    const session = resourceSession();
    const entries = Array.from({ length: 80 }, (_, index) => [
      `${"k".repeat(80)}-${String(index)}`,
      media(String(index)),
    ]);
    const result = formatValue(Object.fromEntries(entries), {
      resources: { session, instance: "prod" },
    });
    const content = parseContent(result);
    const refs = (content["resources"] as ResourceReference[] | undefined) ?? [];
    expect(refs.length).toBeLessThanOrEqual(32);
    const metadata = JSON.stringify({
      resources: refs,
      recovery: content["recovery"],
    });
    expect(metadata.length).toBeLessThanOrEqual(6_000);
    expect(Buffer.byteLength(metadata, "utf8")).toBeLessThanOrEqual(12_000);
    expectReferencesResolve(content);
    expect(lossesOf(content)).toContain("media-omitted");
  });

  it("partial reservations omit the unaccepted media and report partial recovery", () => {
    detector.fn = (text) => {
      const decoded = decodedTextFromDataUrl(text);
      return decoded === undefined
        ? { decision: "keep" }
        : {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from(decoded, "utf8"),
          };
    };
    const session = resourceSession({ accept: 1 });
    const result = formatValue(
      { a: media("a"), b: media("b") },
      {
        resources: { session, instance: "prod" },
      },
    );
    const content = parseContent(result);
    const value = content["value"] as Record<string, unknown>;
    expect(value["a"]).toBe("[Resource]");
    expect(value["b"]).toBe("[Resource omitted]");
    expect((content["resources"] as ResourceReference[]).length).toBe(1);
    expect(content["recovery"]).toBe("partial");
    expect(lossesOf(content)).toContain("media-omitted");
    expect(session.committedUris).toHaveLength(1);
  });
});

describe("snapshots", () => {
  it("stores a long text root without replacing its preview", () => {
    const session = resourceSession();
    const full = `START:${"x".repeat(70_000)}:TAIL-UNIQUE`;
    const result = formatValue(full, { resources: { session, instance: "prod" } });
    const content = parseContent(result);
    const refs = content["resources"] as ResourceReference[];
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ path: "/value", kind: "text", mimeType: "text/plain" });
    const stored = session.bytesByUri.get(refs[0]?.uri ?? "");
    expect(stored === undefined ? "" : Buffer.from(stored).toString("utf8")).toBe(full);
    const preview = content["value"] as string;
    expect(preview.length).toBeGreaterThan(0);
    expect(preview.length).toBeLessThan(full.length);
    expect(content["recovery"]).toBe("complete");
    expectFinalSize(result);
  });

  it("stores normalized JSON with order and primitive types preserved", () => {
    const session = resourceSession();
    const value = {
      z: 1,
      alpha: "text",
      enabled: true,
      missing: null,
      nested: { count: 2, ratio: 1.5 },
      padding: "p".repeat(30_000),
    };
    const result = formatValue(value, { resources: { session, instance: "prod" } });
    const content = parseContent(result);
    const refs = content["resources"] as ResourceReference[];
    expect(refs[0]).toMatchObject({ path: "/value", kind: "json", mimeType: "application/json" });
    const stored = session.bytesByUri.get(refs[0]?.uri ?? "");
    const parsed = JSON.parse(stored === undefined ? "null" : Buffer.from(stored).toString("utf8"));
    expect(Object.keys(parsed as Record<string, unknown>)).toEqual([
      "z",
      "alpha",
      "enabled",
      "missing",
      "nested",
      "padding",
    ]);
    expect(parsed).toEqual(value);
    expect(content["value"]).toBeDefined();
    expect(content["recovery"]).toBe("complete");
  });

  it("sanitizes sensitive keys in snapshot bytes with the shared #9 field policy", () => {
    const session = resourceSession();
    const passwordSecret = "hunter2-snapshot-secret";
    const tokenSecret = "tok-snapshot-secret-vyz";
    const value = {
      password: passwordSecret,
      nested: { token: tokenSecret, safe: "kept" },
      padding: "q".repeat(30_000),
    };
    const result = formatValue(value, { resources: { session, instance: "prod" } });
    const content = parseContent(result);
    const refs = content["resources"] as ResourceReference[];
    const stored = session.bytesByUri.get(refs[0]?.uri ?? "");
    const storedText = stored === undefined ? "" : Buffer.from(stored).toString("utf8");
    expect(storedText).not.toContain(passwordSecret);
    expect(storedText).not.toContain(tokenSecret);
    expect(result.text).not.toContain(passwordSecret);
    expect(result.text).not.toContain(tokenSecret);
    const parsed = JSON.parse(storedText) as Record<string, unknown>;
    expect(parsed["password"]).toBe("[REDACTED]");
    expect(parsed["nested"]).toEqual({ token: "[REDACTED]", safe: "kept" });
  });

  it("preserves inert special JSON keys in the exact normalized snapshot", () => {
    const session = resourceSession();
    const value: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"n":1},"constructor":"kept","prototype":false}',
    );
    Object.defineProperty(value, "padding", { value: "z".repeat(30_000), enumerable: true });
    const result = formatValue(value, { resources: { session, instance: "prod" } });
    const refs = parseContent(result)["resources"] as ResourceReference[];
    const stored = session.bytesByUri.get(refs[0]?.uri ?? "");
    const parsed: unknown = JSON.parse(Buffer.from(stored ?? []).toString("utf8"));
    expect(parsed).toEqual(value);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  });

  it("preserves unicode and JSON escaping exactly in text snapshots", () => {
    const session = resourceSession();
    const full = `汉😀"\\\n\t${"y".repeat(70_000)}`;
    const result = formatValue(full, { resources: { session, instance: "prod" } });
    const content = parseContent(result);
    const refs = content["resources"] as ResourceReference[];
    const stored = session.bytesByUri.get(refs[0]?.uri ?? "");
    expect(stored === undefined ? "" : Buffer.from(stored).toString("utf8")).toBe(full);
    expect(content["value"]).toBeTypeOf("string");
  });

  it("does not snapshot when the value itself fits even if the envelope is cut", () => {
    const session = resourceSession();
    const result = formatValue(
      { keep: true },
      {
        instance: "i".repeat(50_000),
        resources: { session, instance: "prod" },
      },
    );
    const content = parseContent(result);
    expect(content["value"]).toEqual({ keep: true });
    expect(content["resources"]).toBeUndefined();
    expect(session.calls).toHaveLength(1);
    expect(session.transactions[0]?.rolledBack).toBe(true);
    expect(session.committedUris).toEqual([]);
    expectFinalSize(result);
  });

  it("does not mix snapshots with media decisions", () => {
    detector.fn = (text) => {
      const decoded = decodedTextFromDataUrl(text);
      return decoded === undefined
        ? { decision: "keep" }
        : {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from(decoded, "utf8"),
          };
    };
    const session = resourceSession();
    const result = formatValue(
      { data: media("media"), padding: "p".repeat(30_000) },
      { resources: { session, instance: "prod" } },
    );
    const content = parseContent(result);
    const refs = (content["resources"] as ResourceReference[] | undefined) ?? [];
    expect(refs.some((ref) => ref.path === "/value")).toBe(false);
    expect(content["recovery"]).toBe("partial");
  });

  it("snapshots normalized loss only as partial recovery", () => {
    const session = resourceSession();
    const cycle: Record<string, unknown> = { large: "x".repeat(30_000) };
    cycle["self"] = cycle;
    const result = formatValue(cycle, { resources: { session, instance: "prod" } });
    const content = parseContent(result);
    const refs = content["resources"] as ResourceReference[];
    expect(refs[0]).toMatchObject({ path: "/value", kind: "json" });
    expect(content["recovery"]).toBe("partial");
    expect(lossesOf(content)).toContain("circular");
    const stored = session.bytesByUri.get(refs[0]?.uri ?? "");
    const parsed = JSON.parse(stored === undefined ? "null" : Buffer.from(stored).toString("utf8"));
    expect(parsed["self"]).toBe("[Circular]");
  });

  it("marks an unavailable snapshot once the sanitized root exceeds 4 MiB", () => {
    const session = resourceSession();
    const value = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`part${String(index)}`, "s".repeat(1_000_000)]),
    );
    const result = formatValue(value, { resources: { session, instance: "prod" } });
    const content = parseContent(result);
    expect(content["resources"]).toBeUndefined();
    expect(content["recovery"]).toBe("unavailable");
    expect(lossesOf(content)).toContain("snapshot-unavailable");
    expectFinalSize(result);
  });
});

describe("atomicity and cancellation", () => {
  it("does not expose unchecked media or a raw instance name if planning fails", () => {
    const session = resourceSession();
    const estimate = vi
      .spyOn(detection, "estimateResourceDecodeBytes")
      .mockImplementationOnce(() => {
        throw new Error("unexpected planner failure");
      });
    try {
      const result = formatValue(media("private"), {
        secrets: ["private-instance"],
        instance: "private-instance",
        resources: { session, instance: "private-instance" },
      });
      expect(result.text).not.toContain("private-instance");
      expect(result.text).not.toContain("data:text/plain");
      expect(parseContent(result)).toMatchObject({
        value: "[Resource omitted]",
        truncated: true,
        recovery: "unavailable",
      });
      expect(session.calls).toHaveLength(0);
      expectFinalSize(result);
    } finally {
      estimate.mockRestore();
    }
  });

  it("respects hard caps with resource metadata included", () => {
    detector.fn = () => ({
      decision: "offload",
      kind: "text",
      mimeType: "text/plain",
      bytes: Buffer.from("stored", "utf8"),
    });
    const session = resourceSession();
    const result = formatValue(
      { items: Array.from({ length: 500 }, (_, index) => media(String(index))) },
      { truncate: false, resources: { session, instance: "prod" } },
    );
    expectFinalSize(result, true);
    expect(parseContent(result)["truncated"]).toBe(true);
  });

  it("does not throw an upstream failure when commit fails, and falls back to omissions", () => {
    detector.fn = (text) => {
      const decoded = decodedTextFromDataUrl(text);
      return decoded === undefined
        ? { decision: "keep" }
        : {
            decision: "offload",
            kind: "text",
            mimeType: "text/plain",
            bytes: Buffer.from(decoded, "utf8"),
          };
    };
    const session = resourceSession({ commitError: new Error("store closed") });
    const result = formatValue(
      { data: media("commit") },
      {
        resources: { session, instance: "prod" },
      },
    );
    const content = parseContent(result);
    expect(result.isError).toBe(false);
    expect((content["value"] as Record<string, unknown>)["data"]).toBe("[Resource omitted]");
    expect(content["resources"]).toBeUndefined();
    expect(content["recovery"]).toBe("unavailable");
    expect(lossesOf(content)).toContain("media-omitted");
    expect(session.transactions[0]?.rolledBack).toBe(true);
    expect(session.committedUris).toEqual([]);
  });

  it("reports a refused JSON snapshot rather than a media loss on commit failure", () => {
    const session = resourceSession({ commitError: new Error("store closed") });
    const result = formatValue(
      { notes: "ordinary text ".repeat(3_000) },
      { resources: { session, instance: "prod" } },
    );
    const content = parseContent(result);
    expect(content["resources"]).toBeUndefined();
    expect(content["recovery"]).toBe("unavailable");
    expect(lossesOf(content)).toEqual(["snapshot-unavailable"]);
    expect(session.transactions[0]?.rolledBack).toBe(true);
    expectFinalSize(result);
  });

  it("rejects an already-aborted signal before reserving", async () => {
    detector.fn = () => ({
      decision: "offload",
      kind: "text",
      mimeType: "text/plain",
      bytes: Buffer.from("stored", "utf8"),
    });
    const controller = new AbortController();
    controller.abort();
    const session = resourceSession();
    expect(() =>
      formatValue(
        { data: media("abort") },
        {
          resources: { session, instance: "prod", signal: controller.signal },
        },
      ),
    ).toThrow(expect.objectContaining({ name: "AbortError" }));
    expect(session.calls).toHaveLength(0);
  });

  it("rolls back a reservation when cancellation arrives after reserve", () => {
    detector.fn = () => ({
      decision: "offload",
      kind: "text",
      mimeType: "text/plain",
      bytes: Buffer.from("stored", "utf8"),
    });
    const controller = new AbortController();
    const session = resourceSession();
    session.onReserve = () => controller.abort();
    expect(() =>
      formatValue(
        { data: media("abort-after") },
        {
          resources: { session, instance: "prod", signal: controller.signal },
        },
      ),
    ).toThrow(expect.objectContaining({ name: "AbortError" }));
    expect(session.transactions[0]?.rolledBack).toBe(true);
    expect(session.committedUris).toEqual([]);
  });

  it("ignores resources for search results and failed executions", () => {
    detector.fn = () => ({
      decision: "offload",
      kind: "text",
      mimeType: "text/plain",
      bytes: Buffer.from("stored", "utf8"),
    });
    const session = resourceSession();
    const search = formatValue(
      { data: media("search") },
      {
        mode: "search",
        resources: { session, instance: "prod" },
      },
    );
    expect(parseContent(search)["resources"]).toBeUndefined();
    expect((parseContent(search)["value"] as Record<string, unknown>)["data"]).toContain(
      "data:text/plain",
    );
    const failed = formatValue(
      { data: media("failed") },
      {
        ok: false,
        resources: { session, instance: "prod" },
      },
    );
    expect(failed.isError).toBe(true);
    expect(session.calls).toHaveLength(0);
    expect(detector.calls).toBe(0);
  });
});

function expectFullSizedInfo(result: ReturnType<typeof formatValue>): void {
  const info = infoOf(result.structuredContent);
  expect(info.finalChars).toBe(result.text.length);
  expect(info.finalBytes).toBe(Buffer.byteLength(result.text, "utf8"));
  expect(info.reason).toContain("normalization lost");
}
