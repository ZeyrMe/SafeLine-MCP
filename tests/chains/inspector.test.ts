import { describe, expect, it } from "vitest";
import { ChainInspector, parseChainQuery } from "../../src/chains/inspector.js";
import { InstanceManager } from "../../src/instances/manager.js";
import { startSession, startCall, endCall, recordOutput } from "../../src/observability/context.js";
import { LocalEventReader } from "../../src/observability/event-reader.js";
import { MemoryEventBuffer } from "../../src/observability/memory.js";
import { EventRecorder } from "../../src/observability/record.js";
import type { SafeLineClient } from "../../src/types/contracts.js";
const SECRET = "chain-fixture-synthetic-secret-gtsxyxf";
const SWAGGER = JSON.stringify({
  swagger: "2.0",
  info: { title: "Synthetic", version: "1" },
  basePath: "/api",
  paths: {
    "/open/events": { get: { responses: { 200: { description: "OK" } } } },
    "/open/site": { post: { responses: { 200: { description: "OK" } } } },
    "/open/site/{id}": {
      get: {
        parameters: [{ name: "id", in: "path", required: true, type: "string" }],
        responses: { 200: { description: "OK" } },
      },
    },
  },
});
async function fixture(maxEvents = 2048, permission: "readonly" | "full" = "full") {
  let requests = 0;
  let discoveries = 0;
  const memory = new MemoryEventBuffer({ maxEvents });
  const recorder = new EventRecorder({ sinks: [(event) => memory.push(event)] });
  const manager = new InstanceManager(
    ["prod", "staging"].map((name) => ({
      name,
      url: "http://127.0.0.1:1/",
      origin: "http://127.0.0.1:1",
      token: SECRET,
      tokenEnv: "SYNTHETIC",
      permission,
      insecure: false,
    })),
    {
      recorder,
      clientFactory: (): SafeLineClient => ({
        request: async (input) => {
          requests++;
          input.onAttempt?.(1);
          input.observation?.onAttemptStart?.(1);
          input.observation?.onAttemptEnd?.({ attemptNo: 1, dispatch: "dispatched", status: 200 });
          return {
            status: 200,
            headers: {},
            data: { observed: true },
            rawBytes: 18,
            contentType: "application/json",
          };
        },
        fetchText: async () => {
          discoveries++;
          return { status: 200, contentType: "application/json", text: SWAGGER };
        },
        close: async () => {},
      }),
    },
  );
  await manager.initializeAll();
  const session = startSession(recorder, { toolMode: "codemode" });
  const reader = new LocalEventReader({ memory, recorder, sinkState: () => "memory" });
  const inspector = new ChainInspector(manager, session, reader);
  async function call(instances: readonly string[] = ["prod"], otherSession = session) {
    const only = new Set(instances).size === 1 ? instances[0] : undefined;
    const { scope } = startCall(
      otherSession,
      "execute",
      only === undefined ? undefined : manager.getCallInstanceId({ instance: only }),
    );
    for (const instance of instances) {
      const result = await manager.executeOperation(
        instance,
        "GET /api/open/events",
        { bodyProvided: false },
        undefined,
        undefined,
        scope,
      );
      result.observeDelivery?.("bridge_submitted");
    }
    recordOutput(scope, { truncated: false, dropped: false, outputBytes: 10 });
    endCall(scope, { tool: "execute", outcome: "success", isError: false, startedAtMs: 0 });
    return scope.callId;
  }
  async function callRaw(path: string) {
    const { scope } = startCall(
      session,
      "execute",
      manager.getCallInstanceId({ instance: "prod" }),
    );
    const result = await manager.executeRequest(
      "prod",
      { method: "GET", path },
      undefined,
      undefined,
      undefined,
      scope,
    );
    result.observeDelivery?.("bridge_submitted");
    recordOutput(scope, { truncated: false, dropped: false, outputBytes: 10 });
    endCall(scope, { tool: "execute", outcome: "success", isError: false, startedAtMs: 0 });
    return scope.callId;
  }
  return {
    memory,
    recorder,
    manager,
    session,
    reader,
    inspector,
    call,
    callRaw,
    requests: () => requests,
    discoveries: () => discoveries,
    cleanup: async () => {
      inspector.close();
      reader.close();
      await manager.close();
    },
  };
}
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected record");
  return Object.fromEntries(Object.entries(value));
}
function items(value: Record<string, unknown>): Record<string, unknown>[] {
  const list = value["items"];
  if (!Array.isArray(list)) throw new Error("Expected items");
  return list.map(record);
}
describe("connection-owned chain inspector", () => {
  it.each([
    null,
    [],
    {},
    { action: "anything" },
    { action: "read" },
    { action: "list", callId: "call" },
    { action: "read", callId: "c", since: "2026-01-01T00:00:00.000Z" },
    { action: "list", sessionId: "injected" },
    { action: "list", path: "/etc/passwd" },
    { action: "list", limit: 21 },
    { action: "read", callId: "c", limit: 11 },
    { action: "list", limit: NaN },
    { action: "list", cursor: "../escape" },
    { action: "list", since: "yesterday" },
    { action: "list", outcome: "success" },
    { action: "list", instance: "" },
  ])("rejects strict malformed query %j", (input) => {
    expect(() => parseChainQuery(input)).toThrow("Invalid operation chain query");
  });
  it("defaults Code queries to its instance but permits explicitly authorized cross-instance views", async () => {
    const f = await fixture();
    try {
      const callId = await f.call(["prod", "staging"]);
      const scoped = await f.inspector.query({ action: "read", callId }, undefined, "prod");
      expect(items(scoped)).toHaveLength(1);
      expect(scoped["lifecycle"]).toEqual({ status: "unattributed_scoped" });
      expect(JSON.stringify(scoped)).not.toContain("staging");
      const explicit = await f.inspector.query(
        { action: "read", callId, instance: "staging" },
        undefined,
        "prod",
      );
      expect(items(explicit)).toHaveLength(1);
      expect(items(explicit)[0]?.["instance"]).toBe("staging");
      expect(JSON.stringify(explicit)).not.toContain('"prod"');
      const both = await f.inspector.query({ action: "read", callId });
      expect(items(both)).toHaveLength(2);
    } finally {
      await f.cleanup();
    }
  });
  it("rejects accessors/prototype keys without executing them", () => {
    let ran = false;
    const accessor = {
      get action() {
        ran = true;
        return "list";
      },
    };
    expect(() => parseChainQuery(accessor)).toThrow();
    expect(ran).toBe(false);
    expect(() => parseChainQuery(JSON.parse('{"action":"list","__proto__":{}}'))).toThrow();
    expect(() => parseChainQuery({ action: "list", [Symbol("hidden")]: true })).toThrow();
  });
  it("lists and reads known facts through one passive service, with zero query HTTP", async () => {
    const f = await fixture();
    try {
      const callId = await f.call(["prod", "prod"]);
      const requests = f.requests(),
        discoveries = f.discoveries();
      const list = await f.inspector.query({ action: "list", instance: "prod" });
      expect(list["status"]).toBe("available");
      expect(items(list)[0]).toMatchObject({
        callId,
        outcome: "observed_success",
        observedCounts: { operations: 2, httpAttempts: 2 },
      });
      const result = await f.inspector.query({ action: "read", callId, instance: "prod" });
      expect(items(result)).toHaveLength(2);
      expect(items(result)[0]).toMatchObject({
        operation: { method: "GET", path: "/api/open/events" },
        dispatch: "dispatched",
        serviceOutcome: "success",
        delivery: "bridge_submitted",
      });
      const output = JSON.stringify(result);
      expect(output).not.toContain(SECRET);
      expect(output).not.toContain(f.recorder.processId);
      expect(output).not.toContain("operationKeyHash");
      expect(output).not.toContain("sessionId");
      expect(f.requests()).toBe(requests);
      expect(f.discoveries()).toBe(discoveries);
      expect(
        (await f.inspector.query({ action: "read", callId, instance: "missing" }))["status"],
      ).toBe("unavailable");
      expect(
        (
          await f.inspector.query(
            { action: "read", callId, instance: "staging" },
            undefined,
            "prod",
          )
        )["status"],
      ).toBe("unavailable");
    } finally {
      await f.cleanup();
    }
  });
  it("requires canonical terminal authorization before exposing rejected operations", async () => {
    const f = await fixture(2048, "readonly");
    try {
      const { scope } = startCall(
        f.session,
        "execute",
        f.manager.getCallInstanceId({ instance: "prod" }),
      );
      await expect(
        f.manager.executeOperation(
          "prod",
          "POST /api/open/site",
          { bodyProvided: false },
          undefined,
          undefined,
          scope,
        ),
      ).rejects.toThrow();
      recordOutput(scope, { truncated: false, dropped: false, outputBytes: 0 });
      endCall(scope, { tool: "execute", outcome: "failure", isError: true, startedAtMs: 0 });
      expect(
        (await f.inspector.query({ action: "read", callId: scope.callId }, undefined, "prod"))[
          "status"
        ],
      ).toBe("unavailable");
    } finally {
      await f.cleanup();
    }
  });
  it("authorizes parameterized Code Mode operations by their canonical terminal hash", async () => {
    const f = await fixture();
    try {
      const callId = await f.callRaw("/api/open/site/42");
      const result = await f.inspector.query({ action: "read", callId }, undefined, "prod");
      expect(result["status"]).toBe("available");
      expect(items(result)).toHaveLength(1);
      expect(items(result)[0]).toMatchObject({
        operation: { method: "GET", path: "/api/open/site/{id}" },
        dispatch: "dispatched",
        serviceOutcome: "success",
      });
    } finally {
      await f.cleanup();
    }
  });
  it("does not reveal other instance operations, parents, counts or caller-level output", async () => {
    const f = await fixture();
    try {
      const callId = await f.call(["prod", "staging"]);
      const raw = f.memory.snapshot();
      const hidden = raw.filter(
        (event) => event.instanceId === f.manager.getObservabilityInstanceId("staging"),
      );
      const result = await f.inspector.query({ action: "read", instance: "prod", callId });
      expect(result["observedCounts"]).toMatchObject({ operations: 1, httpAttempts: 1 });
      expect(items(result)).toHaveLength(1);
      const text = JSON.stringify(result);
      expect(text).not.toContain("staging");
      expect(text).not.toContain("outputBytes");
      for (const event of hidden) {
        expect(text).not.toContain(event.eventId);
        if ("operationId" in event) expect(text).not.toContain(event.operationId);
      }
    } finally {
      await f.cleanup();
    }
  });
  it("callId cannot switch connection or manager identity; closing scopes revoke reads", async () => {
    const f = await fixture();
    try {
      const own = await f.call();
      const other = startSession(f.recorder, { toolMode: "codemode" });
      const hidden = await f.call(["prod"], other);
      expect((await f.inspector.query({ action: "read", callId: hidden }))["status"]).toBe(
        "unavailable",
      );
      const otherInspector = new ChainInspector(f.manager, other, f.reader);
      expect((await otherInspector.query({ action: "read", callId: own }))["status"]).toBe(
        "unavailable",
      );
      otherInspector.close();
      f.inspector.close();
      expect((await f.inspector.query({ action: "read", callId: own }))["status"]).toBe(
        "unavailable",
      );
    } finally {
      await f.cleanup();
    }
  });
  it("freezes membership across pagination, permits query-only appends, rejects changed retained evidence", async () => {
    const f = await fixture();
    try {
      const ids = [await f.call(), await f.call(), await f.call()];
      const first = await f.inspector.query({ action: "list", instance: "prod", limit: 1 });
      const cursor = first["nextCursor"];
      expect(typeof cursor).toBe("string");
      startCall(f.session, "operation_chain");
      await f.call(); // above cutoff cannot enter old snapshot
      const next = await f.inspector.query({ action: "list", instance: "prod", limit: 1, cursor });
      expect(next["status"]).toBe("available");
      expect(items(first)[0]?.["callId"]).toBe(ids[2]);
      expect(items(next)[0]?.["callId"]).toBe(ids[1]);
      expect(
        (await f.inspector.query({ action: "list", instance: "staging", limit: 1, cursor }))[
          "status"
        ],
      ).toBe("unavailable");
      expect(
        (
          await f.inspector.query({
            action: "list",
            instance: "prod",
            limit: 1,
            cursor: `${String(cursor).slice(0, -4)}AAAA`,
          })
        )["status"],
      ).toBe("unavailable");
      f.memory.clear();
      expect(
        (await f.inspector.query({ action: "list", instance: "prod", limit: 1, cursor }))["status"],
      ).toBe("unavailable");
    } finally {
      await f.cleanup();
    }
  });
  it("separates explicit auxiliary records and safe observation boundary from business counts", async () => {
    const f = await fixture();
    try {
      const callId = await f.call();
      const start = f.memory
        .snapshot()
        .find((e) => e.eventName === "call.start" && e.callId === callId);
      if (start?.instanceId === undefined) throw new Error("missing bound call");
      f.recorder.record({
        eventName: "resource.activity",
        sessionId: f.session.sessionId,
        callId,
        instanceId: start.instanceId,
        parentId: start.eventId,
        action: "read",
        outcome: "success",
        bytes: 10,
        count: 1,
      });
      const result = await f.inspector.query({ action: "read", callId });
      expect(result["observedCounts"]).toMatchObject({
        operations: 1,
        httpAttempts: 1,
        auxiliaryRecords: 1,
      });
      expect(result["observationBoundary"]).toMatchObject({
        meaning: "last_selected_visible_event_before_reader_cutoff",
        timestamp: expect.any(String),
      });
      const crossId = await f.call(["prod", "staging"]);
      const scoped = await f.inspector.query({ action: "read", callId: crossId, instance: "prod" });
      expect(record(scoped["observedCounts"])["auxiliaryRecords"]).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });
  it("preserves ambiguous call identity as partial rather than reconstructing complete success", async () => {
    const f = await fixture();
    try {
      const callId = await f.call();
      const original = f.memory
        .snapshot()
        .find((e) => e.eventName === "call.start" && e.callId === callId);
      if (original === undefined) throw new Error("missing call");
      f.recorder.record({
        eventName: "call.start",
        sessionId: f.session.sessionId,
        callId,
        ...(original.instanceId === undefined ? {} : { instanceId: original.instanceId }),
        ...(original.parentId === undefined ? {} : { parentId: original.parentId }),
        tool: "execute",
      });
      const result = await f.inspector.query({ action: "read", callId });
      expect(result["status"]).toBe("partial");
      expect(result["outcome"]).not.toBe("observed_success");
      expect(items(result)[0]?.["serviceOutcome"]).toBe("success");
    } finally {
      await f.cleanup();
    }
  });
  it("bounds read pages and count semantics without counting queries as operations", async () => {
    const f = await fixture();
    try {
      const callId = await f.call(["prod", "prod", "prod"]);
      const first = await f.inspector.query({ action: "read", callId, limit: 1 });
      expect(items(first)).toHaveLength(1);
      expect(first["observedCounts"]).toMatchObject({ operations: 3 });
      expect(first["hasMore"]).toBe(true);
      const second = await f.inspector.query({
        action: "read",
        callId,
        limit: 1,
        cursor: first["nextCursor"],
      });
      expect(items(second)).toHaveLength(1);
      expect(items(second)[0]?.["operationId"]).not.toBe(items(first)[0]?.["operationId"]);
      for (let i = 0; i < 4; i++) await f.inspector.query({ action: "read", callId });
      expect(
        f.memory.snapshot().filter((event) => event.eventName === "operation.start"),
      ).toHaveLength(3);
    } finally {
      await f.cleanup();
    }
  });
  it("rejects invalid windows and aborted/absent evidence without IO", async () => {
    const f = await fixture();
    try {
      expect((await f.inspector.query({ action: "list" }))["status"]).toBe("unavailable");
      await expect(
        f.inspector.query({
          action: "list",
          since: "2026-01-02T00:00:00.000Z",
          until: "2026-01-01T00:00:00.000Z",
        }),
      ).rejects.toThrow();
      await expect(
        f.inspector.query({
          action: "list",
          since: "2020-01-01T00:00:00.000Z",
          until: "2026-01-01T00:00:00.000Z",
        }),
      ).rejects.toThrow();
      const controller = new AbortController();
      controller.abort();
      expect((await f.inspector.query({ action: "list" }, controller.signal))["status"]).toBe(
        "unavailable",
      );
      const missing = new ChainInspector(f.manager, f.session);
      expect((await missing.query({ action: "list" }))["status"]).toBe("unavailable");
      missing.close();
      const callId = await f.call();
      await f.manager.close();
      expect((await f.inspector.query({ action: "read", callId }))["status"]).toBe("unavailable");
    } finally {
      await f.cleanup();
    }
  });
});
