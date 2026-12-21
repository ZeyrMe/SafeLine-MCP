import { describe, expect, it } from "vitest";
import {
  DIAGNOSTIC_POLICY_VERSION,
  EVENT_NAMES,
  EVENT_SCHEMA_VERSION,
  type EventName,
  parseRuntimeEvent,
  validateRuntimeEvent,
} from "../../src/observability/events.js";

const BASE = {
  schemaVersion: EVENT_SCHEMA_VERSION,
  policyVersion: DIAGNOSTIC_POLICY_VERSION,
  eventId: "proc01:7",
  processId: "proc01",
  seq: 7,
  timestamp: "2026-12-11T08:00:00.000Z",
  monotonicUs: 1234,
  level: "info",
} as const;

const PAYLOADS: Readonly<Record<EventName, Readonly<Record<string, unknown>>>> = {
  "process.start": {
    appVersion: "1.1.1",
    nodeMajor: 24,
    platform: "darwin",
    arch: "arm64",
    toolMode: "codemode",
    instanceCount: 2,
    sdkVersion: "2.5.0",
  },
  "process.end": { reason: "eof", sinkState: "memory" },
  "session.negotiated": { protocolRevision: "2026-06-18", toolMode: "conventional" },
  "discovery.start": { instanceId: "inst01" },
  "discovery.end": {
    instanceId: "inst01",
    outcome: "success",
    operationCount: 12,
    durationUs: 42.5,
    warningCount: 0,
  },
  "call.start": { tool: "execute" },
  "call.end": {
    tool: "safeline_get_flow_statistics_0123456789abcdef",
    outcome: "failure",
    isError: true,
    durationUs: 99,
    termination: { kind: "timeout", source: "sandbox", stage: "request" },
  },
  "operation.delivery": { operationId: "op01", delivery: "response_discarded" },
  "operation.start": { operationId: "op01", method: "GET", operationKeyHash: "a1b2c3" },
  "approval.start": {
    operationId: "op01",
    approvalId: "approval01",
    policy: "required",
    capability: "form",
  },
  "approval.end": {
    operationId: "op01",
    approvalId: "approval01",
    decision: "accepted",
    consumed: true,
    durationUs: 12,
  },
  "operation.end": {
    operationId: "op01",
    method: "POST",
    dispatch: "dispatched",
    outcome: "unknown",
    status: 502,
    errorKind: "upstream_error",
    httpAttempts: 2,
    responseBytes: 512,
    durationUs: 1000,
    termination: { kind: "aborted", source: "cancellation", stage: "request" },
  },
  "http.attempt.start": { operationId: "op01", attemptNo: 1 },
  "http.attempt.end": {
    operationId: "op01",
    attemptNo: 2,
    dispatch: "unknown",
    responseBytes: 0,
    wireBytes: 128,
    durationUs: 7,
    errorKind: "socket_error",
  },
  "output.end": { truncated: true, dropped: false, outputBytes: 900, outputChars: 880 },
  "resource.activity": { action: "read", outcome: "success", bytes: 1024, count: 1, kind: "json" },
  "host.diagnostic": { diagnostic: "sdk.warning", level: "warn" },
  "sink.gap": { gap: "queue", dropped: 3 },
};

function full(name: EventName, overrides: Readonly<Record<string, unknown>> = {}): unknown {
  const payload = PAYLOADS[name];
  const event: Record<string, unknown> = { ...BASE, eventName: name, ...payload, ...overrides };
  if (name !== "host.diagnostic") event["level"] = overrides["level"] ?? "info";
  return event;
}

describe("validateRuntimeEvent", () => {
  it.each(EVENT_NAMES)("accepts a minimal valid %s event", (name) => {
    const validated = validateRuntimeEvent(full(name));
    expect(validated).not.toBeNull();
    expect(validated?.eventName).toBe(name);
    expect(parseRuntimeEvent(JSON.stringify(full(name)))).toEqual(validated);
    expect(parseRuntimeEvent(JSON.stringify(full(name, { extra: true })))).toBeNull();
  });

  it("accepts an event with every optional envelope field", () => {
    const event = {
      ...(full("call.start") as Record<string, unknown>),
      parentId: "proc01:6",
      sessionId: "session01",
      callId: "call01",
      instanceId: "inst01",
    };
    expect(validateRuntimeEvent(event)).not.toBeNull();
  });

  it("returns a fresh object instead of retaining the input reference", () => {
    const input = full("call.end") as Record<string, unknown>;
    const validated = validateRuntimeEvent(input);
    expect(validated).not.toBeNull();
    expect(validated).not.toBe(input);
    expect(validated?.eventName).toBe("call.end");
    if (validated?.eventName === "call.end") {
      expect(validated.termination).not.toBe(input["termination"]);
    }
  });

  it("rejects unknown kinds", () => {
    expect(validateRuntimeEvent({ ...BASE, eventName: "call.stop" })).toBeNull();
    expect(validateRuntimeEvent({ ...BASE })).toBeNull();
    expect(validateRuntimeEvent(null)).toBeNull();
    expect(validateRuntimeEvent("call.start")).toBeNull();
    expect(validateRuntimeEvent([])).toBeNull();
  });

  it("rejects extra keys at the envelope and at the payload", () => {
    expect(validateRuntimeEvent({ ...(full("call.start") as object), extra: 1 })).toBeNull();
    expect(validateRuntimeEvent(full("call.start", { data: {} }))).toBeNull();
    expect(validateRuntimeEvent(full("output.end", { meta: "x" }))).toBeNull();
    expect(
      validateRuntimeEvent(full("sink.gap", { payload: { gap: "queue", dropped: 1 } })),
    ).toBeNull();
  });

  it("keeps resource facts closed and excludes content and capability identifiers", () => {
    for (const key of ["uri", "resourceId", "path", "data", "payload", "hash", "reason"]) {
      expect(validateRuntimeEvent(full("resource.activity", { [key]: "untrusted" }))).toBeNull();
    }
    for (const invalid of [
      { action: "fetch" },
      { outcome: "replayed" },
      { kind: "image" },
      { bytes: -1 },
      { count: Number.NaN },
      { bytes: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(validateRuntimeEvent(full("resource.activity", invalid))).toBeNull();
    }
    expect(validateRuntimeEvent(full("call.start", { tool: "artifacts_read" }))).not.toBeNull();
    expect(validateRuntimeEvent(full("call.start", { tool: "resources_read" }))).not.toBeNull();
  });

  it("validates process.end shutdown facts", () => {
    const validated = validateRuntimeEvent(full("process.end", { exitCode: 0 }));
    expect(validated).toMatchObject({
      eventName: "process.end",
      reason: "eof",
      exitCode: 0,
      sinkState: "memory",
    });
    for (const reason of ["eof", "signal", "close", "error", "complete"] as const) {
      expect(validateRuntimeEvent(full("process.end", { reason }))).not.toBeNull();
    }
    expect(validateRuntimeEvent(full("process.end", { exitCode: -255 }))).not.toBeNull();
    expect(validateRuntimeEvent(full("process.end", { exitCode: 255 }))).not.toBeNull();
    for (const sinkState of ["off", "memory", "file", "degraded"] as const) {
      expect(validateRuntimeEvent(full("process.end", { sinkState }))).not.toBeNull();
    }
  });

  it("rejects malformed process.end shutdown facts", () => {
    const cases: readonly unknown[] = [
      full("process.end", { reason: "timeout" }),
      full("process.end", { reason: "" }),
      full("process.end", { reason: 1 }),
      full("process.end", { exitCode: -256 }),
      full("process.end", { exitCode: 256 }),
      full("process.end", { exitCode: 1.5 }),
      full("process.end", { exitCode: Number.NaN }),
      full("process.end", { exitCode: "1" }),
      full("process.end", { sinkState: "unknown" }),
      full("process.end", { sinkState: "" }),
      full("process.end", { sinkState: 1 }),
      full("process.end", { sinkState: null }),
      full("process.end", { note: "extra" }),
    ];
    for (const event of cases) expect(validateRuntimeEvent(event)).toBeNull();

    for (const field of ["reason", "sinkState"] as const) {
      const missing = { ...(full("process.end") as Record<string, unknown>) };
      delete missing[field];
      expect(validateRuntimeEvent(missing)).toBeNull();
    }
  });

  it("rejects symbol keys", () => {
    const event = full("call.start") as Record<string | symbol, unknown>;
    event[Symbol("sneaky")] = true;
    expect(validateRuntimeEvent(event)).toBeNull();
  });

  it("rejects own __proto__ keys without polluting prototypes", () => {
    const event = JSON.parse(
      '{"schemaVersion":1,"policyVersion":1,"eventId":"proc01:7","processId":"proc01","seq":7,"timestamp":"2026-12-11T08:00:00.000Z","monotonicUs":1,"level":"info","eventName":"call.start","tool":"execute","__proto__":{"polluted":true}}',
    );
    expect(validateRuntimeEvent(event)).toBeNull();
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("rejects envelope violations", () => {
    const cases: readonly unknown[] = [
      { ...BASE, schemaVersion: 2, eventName: "process.end" },
      { ...BASE, policyVersion: 0, eventName: "process.end" },
      { ...BASE, eventId: "other:7", eventName: "process.end" },
      { ...BASE, eventId: "proc01:8", eventName: "process.end" },
      { ...BASE, eventId: "proc01", eventName: "process.end" },
      { ...BASE, processId: "", eventName: "process.end" },
      { ...BASE, processId: "a b", eventName: "process.end" },
      { ...BASE, seq: -1, eventName: "process.end" },
      { ...BASE, seq: 1.5, eventName: "process.end" },
      { ...BASE, seq: Number.NaN, eventName: "process.end" },
      { ...BASE, seq: Number.POSITIVE_INFINITY, eventName: "process.end" },
      { ...BASE, monotonicUs: -1, eventName: "process.end" },
      { ...BASE, monotonicUs: Number.NaN, eventName: "process.end" },
      { ...BASE, timestamp: "2026-12-11T08:00:00Z", eventName: "process.end" },
      { ...BASE, timestamp: "2026-02-31T08:00:00.000Z", eventName: "process.end" },
      { ...BASE, level: "debug", eventName: "process.end" },
      { ...BASE, level: 1, eventName: "process.end" },
    ];
    for (const event of cases) expect(validateRuntimeEvent(event)).toBeNull();
  });

  it("forces core lifecycle facts to level info", () => {
    expect(validateRuntimeEvent(full("call.start", { level: "warn" }))).toBeNull();
    expect(validateRuntimeEvent(full("sink.gap", { level: "error" }))).toBeNull();
    expect(validateRuntimeEvent(full("host.diagnostic", { level: "error" }))).not.toBeNull();
  });

  it("rejects wrong payload types, malformed strings, and out-of-range numbers", () => {
    const cases: readonly unknown[] = [
      full("call.start", { tool: "" }),
      full("call.start", { tool: "delete_everything" }),
      full("call.start", { tool: "safeline_get_x_short" }),
      full("call.start", { tool: "x".repeat(5_000) }),
      full("call.start", { tool: 42 }),
      full("call.end", { isError: "true" }),
      full("call.end", { outcome: "maybe" }),
      full("call.end", { durationUs: -5 }),
      full("call.end", { durationUs: Number.POSITIVE_INFINITY }),
      full("session.negotiated", { protocolRevision: "2026-6-1" }),
      full("session.negotiated", { toolMode: "http" }),
      full("process.start", { nodeMajor: -1 }),
      full("process.start", { instanceCount: 1.5 }),
      full("process.start", { platform: "dar" + "win\u0000" }),
      full("discovery.end", { outcome: "partial" }),
      full("discovery.end", { operationCount: -1 }),
      full("operation.end", { method: "HEAD" }),
      full("operation.end", { dispatch: "sent" }),
      full("operation.end", { status: 42 }),
      full("operation.end", { status: 600 }),
      full("operation.end", { errorKind: "Bad Error!" }),
      full("operation.end", { httpAttempts: -1 }),
      full("operation.end", { responseBytes: 1.2 }),
      full("operation.start", { operationKeyHash: "no spaces!" }),
      full("http.attempt.start", { attemptNo: 0 }),
      full("http.attempt.end", { attemptNo: 2.5 }),
      full("http.attempt.end", { wireBytes: -3 }),
      full("output.end", { truncated: 1 }),
      full("output.end", { outputBytes: -1 }),
      full("host.diagnostic", { diagnostic: "sdk.debug" }),
      full("sink.gap", { gap: "disk" }),
      full("sink.gap", { dropped: -1 }),
    ];
    for (const event of cases) expect(validateRuntimeEvent(event)).toBeNull();
  });

  it("rejects malformed or expanded termination objects", () => {
    expect(
      validateRuntimeEvent(
        full("call.end", {
          termination: { kind: "Timeout!", source: "sandbox", stage: "request" },
        }),
      ),
    ).toBeNull();
    expect(
      validateRuntimeEvent(
        full("call.end", { termination: { kind: "timeout", source: "nope", stage: "request" } }),
      ),
    ).toBeNull();
    expect(
      validateRuntimeEvent(
        full("call.end", {
          termination: { kind: "timeout", source: "sandbox", stage: "request", message: "raw" },
        }),
      ),
    ).toBeNull();
    expect(
      validateRuntimeEvent(
        full("operation.end", {
          termination: { kind: "timeout", source: "sandbox", stage: "request", nested: {} },
        }),
      ),
    ).toBeNull();
  });

  it("rejects over-long identifiers", () => {
    expect(
      validateRuntimeEvent(full("operation.start", { operationId: "a".repeat(129) })),
    ).toBeNull();
    expect(validateRuntimeEvent(full("process.end", { callId: "a".repeat(300) }))).toBeNull();
    expect(validateRuntimeEvent(full("process.end", { parentId: "bad\nvalue" }))).toBeNull();
  });

  it("does not execute accessor properties", () => {
    let invoked = false;
    const event = full("call.start") as Record<string, unknown>;
    Object.defineProperty(event, "tool", {
      enumerable: true,
      get() {
        invoked = true;
        return "execute";
      },
    });
    expect(validateRuntimeEvent(event)).toBeNull();
    expect(invoked).toBe(false);
  });
});
