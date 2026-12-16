import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InstanceManager } from "../../src/instances/manager.js";
import {
  endCall,
  endOperation,
  operationKeyHash,
  recordHostDiagnostic,
  recordProcessStart,
  startCall,
  startOperation,
  startSession,
} from "../../src/observability/context.js";
import { LocalDiagnostics } from "../../src/observability/diagnostics.js";
import { LocalEventReader } from "../../src/observability/event-reader.js";
import { MemoryEventBuffer } from "../../src/observability/memory.js";
import { EventRecorder } from "../../src/observability/record.js";
import type { SafeLineClient } from "../../src/types/contracts.js";

const TOKEN = "diagnostic-fixture-auth-marker";
const INPUT = "private-diagnostic-input.invalid";
const WRITE = "POST /api/open/site";
const EARLY = "2026-01-12T00:00:00.000Z";
const LATE = "2026-01-12T00:01:00.000Z";
const SWAGGER = JSON.stringify({
  swagger: "2.0",
  info: { title: "Synthetic", version: "1" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        parameters: [{ in: "query", name: "page", type: "integer" }],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/site": {
      post: {
        parameters: [
          {
            in: "body",
            name: "req",
            required: true,
            schema: { type: "object", properties: { name: { type: "string" } } },
          },
        ],
        responses: { 200: { description: "OK" } },
      },
    },
  },
});

async function fixture() {
  const clock = { time: EARLY };
  const counts = { requests: 0, discoveries: 0 };
  const memory = new MemoryEventBuffer();
  const recorder = new EventRecorder({
    wallNow: () => Date.parse(clock.time),
    sinks: [(event) => memory.push(event)],
  });
  const processStartEventId = recordProcessStart(recorder, {
    appVersion: "1.0.0",
    nodeMajor: 24,
    platform: "test",
    arch: "test",
    toolMode: "codemode",
    instanceCount: 3,
    sdkVersion: "2.5.0",
  });
  const manager = new InstanceManager(
    ["prod", "readonly", "broken"].map((name) => ({
      name,
      permission: name === "prod" ? "full" : "readonly",
      url: "https://private-origin.invalid/",
      origin: "https://private-origin.invalid",
      swaggerUrl: "/swagger/doc.json",
      token: TOKEN,
      tokenEnv: "SYNTHETIC",
      insecure: false,
    })),
    {
      recorder,
      clientFactory: ({ name }): SafeLineClient => ({
        fetchText: async () => {
          counts.discoveries++;
          if (name === "broken") throw new Error(`raw discovery detail ${TOKEN}`);
          return { status: 200, contentType: "application/json", text: SWAGGER };
        },
        request: async (input) => {
          counts.requests++;
          input.onAttempt?.(1);
          input.observation?.onAttemptStart?.(1);
          throw new Error(`raw transport detail ${TOKEN}`);
        },
        close: async () => {},
      }),
    },
  );
  await manager.initializeAll();
  const session = startSession(recorder, {
    toolMode: "codemode",
    ...(processStartEventId === undefined ? {} : { processStartEventId }),
  });
  const reader = new LocalEventReader({ memory, recorder, sinkState: () => "memory" });
  const diagnostics = new LocalDiagnostics(manager, session, reader);
  function begin(instance: string, owner = session) {
    return startCall(owner, "execute", manager.getCallInstanceId({ instance })).scope;
  }
  async function rejected(instance: string, key: string) {
    const scope = begin(instance);
    const input =
      key === WRITE
        ? { bodyProvided: true, body: { name: INPUT } }
        : { bodyProvided: false, query: { page: INPUT } };
    await expect(
      manager.executeOperation(instance, key, input, undefined, undefined, scope),
    ).rejects.toThrow();
    endCall(scope, { tool: "execute", outcome: "failure", isError: true, startedAtMs: 0 });
    return scope.callId;
  }
  function sandboxFailure(instance: string, owner = session) {
    const scope = begin(instance, owner);
    endCall(scope, {
      tool: "execute",
      outcome: "failure",
      isError: true,
      startedAtMs: 0,
      termination: { kind: "timeout", source: "sandbox", stage: "script" },
    });
    return scope.callId;
  }
  return {
    manager,
    recorder,
    session,
    memory,
    reader,
    diagnostics,
    counts,
    clock,
    begin,
    rejected,
    sandboxFailure,
  };
}

describe("local diagnostic extraction", () => {
  let state: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    state = await fixture();
  });
  afterEach(async () => {
    state.diagnostics.close();
    state.reader.close();
    await state.manager.close();
  });

  it("selects startup and failed discovery without retrying an unavailable instance", async () => {
    const { diagnostics, counts } = state;
    const before = { ...counts };
    const startup = await diagnostics.extract("prod", { area: "startup" });
    expect(startup).toMatchObject({
      version: 1,
      source: "memory",
      runtime: expect.any(Object),
      missing: expect.any(Array),
      hints: expect.any(Array),
    });
    expect(startup.evidence).toContainEqual(
      expect.objectContaining({ event: "process.start", area: "startup" }),
    );
    const failed = await diagnostics.extract("broken", { area: "discovery" });
    expect(failed.runtime).toMatchObject({ instanceStatus: "error" });
    expect(failed.evidence).toContainEqual(
      expect.objectContaining({ event: "discovery.end", area: "discovery", outcome: "failure" }),
    );
    expect(
      failed.evidence.every((item) => item.area === "discovery" && item.outcome !== "success"),
    ).toBe(true);
    expect(JSON.stringify(failed)).not.toContain("raw discovery detail");
    expect(counts).toEqual(before);
  });

  it("preserves unknown dispatch and outcome for a write interrupted by a plain transport error", async () => {
    const { diagnostics, counts, recorder, session } = state;
    const callId = await state.rejected("prod", WRITE);
    expect(counts.requests).toBe(1);
    const before = { ...counts };
    const result = await diagnostics.extract("prod", { area: "transport", callId });
    expect(result.hints).toContain("verify_outcome_before_retry");
    expect(result.evidence).toContainEqual(
      expect.objectContaining({
        event: "operation.end",
        area: "transport",
        stage: "request",
        dispatch: "unknown",
        outcome: "unknown",
      }),
    );
    expect(result.evidence.every((item) => item.area === "transport")).toBe(true);
    const text = JSON.stringify(result);
    for (const raw of [
      TOKEN,
      INPUT,
      "private-origin.invalid",
      "raw transport detail",
      recorder.processId,
      session.sessionId,
      operationKeyHash(WRITE),
    ])
      expect(text).not.toContain(raw);
    expect(counts).toEqual(before);
  });

  it("does not classify an STDIO warning as evidence about the instance network", async () => {
    recordHostDiagnostic(state.recorder, "transport.warning", "warn");
    const startup = await state.diagnostics.extract("prod", { area: "startup" });
    expect(startup.evidence).toContainEqual(
      expect.objectContaining({ diagnostic: "stdio.warning" }),
    );
    expect((await state.diagnostics.extract("prod", { area: "transport" })).evidence).toEqual([]);
  });

  it("reports incomplete authorized work without inferring dispatch from a start event", async () => {
    const scope = state.begin("prod");
    const operation = startOperation(scope, {
      method: "POST",
      operationKey: WRITE,
      ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    });
    const selector = { callId: scope.callId };
    const pending = await state.diagnostics.extract("prod", selector);
    expect(pending.status).toBe("partial");
    expect(pending.missing).toContain("operation_end_missing");
    expect(pending.evidence).toEqual([
      expect.objectContaining({
        event: "operation.start",
        outcome: "unknown",
        dispatch: "unknown",
      }),
    ]);
    expect(pending.hints).toContain("verify_outcome_before_retry");
    state.clock.time = LATE;
    endOperation(operation, {
      operationKey: WRITE,
      source: "transport",
      stage: "request",
      dispatch: "unknown",
      outcome: "unknown",
      errorKind: "connection",
      httpAttempts: 1,
    });
    expect(
      (await state.diagnostics.extract("prod", { ...selector, until: EARLY })).evidence,
    ).toEqual([]);
    const completed = await state.diagnostics.extract("prod", selector);
    expect(completed.evidence).toEqual([
      expect.objectContaining({ event: "operation.end", diagnostic: "connection" }),
    ]);
  });

  it("distinguishes parameter and permission rejections without exposing a forbidden descriptor", async () => {
    const { diagnostics, counts } = state;
    const invalid = await state.rejected("prod", "GET /api/open/events");
    const denied = await state.rejected("readonly", WRITE);
    const validation = await diagnostics.extract("prod", { area: "validation", callId: invalid });
    expect(validation.evidence).toContainEqual(
      expect.objectContaining({
        event: "operation.end",
        area: "validation",
        stage: "validation",
        dispatch: "not-dispatched",
      }),
    );
    const permissions = await diagnostics.extract("readonly", {
      area: "permissions",
      callId: denied,
    });
    expect(permissions.evidence).toContainEqual(
      expect.objectContaining({
        event: "operation.end",
        area: "permissions",
        stage: "authorization",
        dispatch: "not-dispatched",
      }),
    );
    expect(JSON.stringify(validation)).not.toContain(INPUT);
    expect(JSON.stringify(permissions)).not.toContain("/api/open/site");
    expect(JSON.stringify(permissions)).not.toContain(operationKeyHash(WRITE));
    expect(counts.requests).toBe(0);
  });

  it("filters historical write facts against current read-only authority", async () => {
    const scope = state.begin("readonly");
    const operation = startOperation(scope, {
      method: "POST",
      operationKey: WRITE,
      ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    });
    endOperation(operation, {
      operationKey: WRITE,
      source: "transport",
      stage: "request",
      dispatch: "dispatched",
      outcome: "unknown",
      status: 599,
      httpAttempts: 1,
    });
    endCall(scope, { tool: "execute", outcome: "failure", isError: true, startedAtMs: 0 });
    const result = await state.diagnostics.extract("readonly", {
      area: "transport",
      callId: scope.callId,
    });
    expect(result.evidence).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("/api/open/site");
    const absent = await state.diagnostics.extract("readonly", { callId: "absent" });
    expect(await state.diagnostics.extract("readonly", { callId: scope.callId })).toEqual(absent);
    expect(await state.diagnostics.extract("prod", { callId: scope.callId })).toEqual(absent);
  });

  it("checks the entire call before attributing an in-window failure to the selected instance", async () => {
    const scope = state.begin("prod");
    startOperation(scope, {
      method: "GET",
      instanceId: state.manager.getCallInstanceId({ instance: "readonly" }) ?? "unknown",
    });
    state.clock.time = LATE;
    endCall(scope, { tool: "execute", outcome: "failure", isError: true, startedAtMs: 0 });
    const report = await state.diagnostics.extract("prod", { since: LATE, callId: scope.callId });
    expect(report.evidence).toEqual([]);
  });

  it("reports missing prefixes and rejects malformed observations without copying log data", async () => {
    const memory = new MemoryEventBuffer({ maxEvents: 3 });
    state.sandboxFailure("prod");
    for (const event of state.memory.snapshot()) memory.push(event);
    const newest = memory.snapshot().at(-1);
    if (!newest) throw new Error("Missing event");
    const malformed = { ...newest, eventId: "bogus:77", unexpected: INPUT };
    memory.push(malformed);
    const reader = new LocalEventReader({
      memory,
      recorder: state.recorder,
      sinkState: () => "memory",
    });
    try {
      const report = await new LocalDiagnostics(state.manager, state.session, reader).extract(
        "prod",
      );
      expect(report.status).toBe("partial");
      expect(report.missing).toEqual(
        expect.arrayContaining(["retention_gap", "incomplete_source"]),
      );
      expect(JSON.stringify(report)).not.toContain(INPUT);
      expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(12 * 1024);
    } finally {
      reader.close();
    }
  });

  it("isolates sandbox terminations by connection, instance, call and UTC interval", async () => {
    const { diagnostics, sandboxFailure, recorder, clock } = state;
    const hiddenSession = sandboxFailure("prod", startSession(recorder, { toolMode: "codemode" }));
    const hiddenInstance = sandboxFailure("readonly");
    const early = sandboxFailure("prod");
    clock.time = LATE;
    const late = sandboxFailure("prod");
    const matching = await diagnostics.extract("prod", {
      area: "execution",
      callId: late,
      since: LATE,
    });
    expect(matching.evidence).toEqual([
      expect.objectContaining({
        event: "call.end",
        area: "execution",
        outcome: "failure",
        source: "sandbox",
        stage: "script",
        observedAt: LATE,
      }),
    ]);
    const output = JSON.stringify(matching);
    for (const hidden of [early, hiddenInstance, hiddenSession])
      expect(output).not.toContain(hidden);
    for (const selector of [
      { callId: hiddenSession },
      { callId: hiddenInstance },
      { callId: early, since: LATE },
      { callId: late, until: EARLY },
    ]) {
      const result = await diagnostics.extract("prod", selector);
      expect(result).toMatchObject({ status: "unavailable", evidence: [] });
    }
  });

  it("reports partial evidence when a selection exceeds the report limit", async () => {
    const scope = state.begin("prod");
    if (!scope.instanceId) throw new Error("Missing instance");
    startOperation(scope, { instanceId: scope.instanceId, method: "POST", operationKey: WRITE });
    for (let index = 0; index < 24; index++) state.sandboxFailure("prod");
    const report = await state.diagnostics.extract("prod", { area: "execution" });
    expect(report.status).toBe("partial");
    expect(report.missing).toContain("selection_limit");
    expect(report.evidence).toHaveLength(20);
    expect(report.evidence[0]).toMatchObject({ outcome: "unknown" });
    expect(report.hints).toContain("verify_outcome_before_retry");
  });

  it("retains verified sibling failures while withholding a pending path without an authorized template", async () => {
    const scope = state.begin("prod");
    if (!scope.instanceId) throw new Error("Missing instance");
    const operation = startOperation(scope, {
      instanceId: scope.instanceId,
      method: "POST",
      operationKey: WRITE,
    });
    endOperation(operation, {
      operationKey: WRITE,
      source: "transport",
      stage: "request",
      dispatch: "dispatched",
      outcome: "unknown",
      httpAttempts: 1,
    });
    startOperation(scope, {
      instanceId: scope.instanceId,
      method: "GET",
      operationKey: "GET /api/open/site/1234",
    });
    endCall(scope, { tool: "execute", outcome: "failure", isError: true, startedAtMs: 0 });
    const report = await state.diagnostics.extract("prod", { callId: scope.callId });
    expect(report.missing).toContain("incomplete_call");
    expect(report.evidence).toEqual([
      expect.objectContaining({ event: "operation.end", outcome: "unknown" }),
    ]);
  });

  it("recognizes a conventional argument rejection before an operation exists", async () => {
    const session = startSession(state.recorder, { toolMode: "conventional" });
    const tool = "safeline_read_example_123456789abc";
    const { scope } = startCall(
      session,
      tool,
      state.manager.getCallInstanceId({ instance: "prod" }),
    );
    endCall(scope, {
      tool,
      outcome: "failure",
      isError: true,
      startedAtMs: 0,
      termination: { kind: "invalid_tool_arguments", source: "local", stage: "validation" },
    });
    const diagnostics = new LocalDiagnostics(state.manager, session, state.reader);
    const report = await diagnostics.extract("prod", { area: "validation", callId: scope.callId });
    expect(report.evidence).toEqual([
      expect.objectContaining({
        event: "call.end",
        area: "validation",
        dispatch: "not-dispatched",
      }),
    ]);
    expect(JSON.stringify(report)).not.toContain(tool);
    diagnostics.close();
  });

  it("rejects invalid selectors and caller-supplied scope", async () => {
    for (const selector of [
      null,
      [],
      { area: "other" },
      { callId: "" },
      { callId: 42 },
      { since: "yesterday" },
      { until: "2026-02-30T00:00:00.000Z" },
      { since: LATE, until: EARLY },
      { processId: "foreign" },
      { sessionId: "foreign" },
      { instance: "readonly" },
      { path: "private" },
    ]) {
      await expect(state.diagnostics.extract("prod", selector)).rejects.toThrow();
    }
    await expect(state.diagnostics.extract("prod", { [Symbol("hidden")]: true })).rejects.toThrow();
  });

  it("rejects selectors with accessors without evaluating them", async () => {
    let accessed = false;
    const accessor = {
      get area() {
        accessed = true;
        return "startup";
      },
    };
    await expect(state.diagnostics.extract("prod", accessor)).rejects.toThrow();
    expect(accessed).toBe(false);
  });

  it("returns no evidence for disabled, absent, cancelled and closed readers or managers", async () => {
    const { diagnostics, manager, reader, session, memory, recorder } = state;
    const unavailable = { status: "unavailable", evidence: [] };
    const off = new LocalEventReader({ memory, recorder, sinkState: () => "off" });
    try {
      await expect(
        new LocalDiagnostics(manager, session, off).extract("prod"),
      ).resolves.toMatchObject(unavailable);
      await expect(new LocalDiagnostics(manager, session).extract("prod")).resolves.toMatchObject(
        unavailable,
      );
      await expect(diagnostics.extract("prod", {}, AbortSignal.abort())).resolves.toMatchObject(
        unavailable,
      );
      await expect(diagnostics.extract("missing")).resolves.toMatchObject(unavailable);
      const detached = new LocalDiagnostics(manager, session, reader);
      detached.close();
      await expect(detached.extract("prod")).resolves.toMatchObject(unavailable);
      await manager.close();
      await expect(diagnostics.extract("prod")).resolves.toMatchObject(unavailable);
    } finally {
      off.close();
    }
  });

  it("returns unavailable after the process reader closes", async () => {
    state.reader.close();
    await expect(state.diagnostics.extract("prod")).resolves.toMatchObject({
      status: "unavailable",
      missing: ["evidence_unavailable"],
      evidence: [],
    });
  });
});
