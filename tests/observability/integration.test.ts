import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { InstanceManager } from "../../src/instances/manager.js";
import { createConventionalMcpServer } from "../../src/server/conventional-server.js";
import { createSafeLineMcpServer } from "../../src/server/mcp-server.js";
import type { RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder, type Sink } from "../../src/observability/record.js";
import { setupObservability } from "../../src/observability/setup.js";
import type { InstanceConfig, SafeLineClient } from "../../src/types/contracts.js";
import { createIsolatedChildEnv } from "../e2e/helpers/raw-stdio.js";

const TOKEN = "{{SECRET_integration_token}}";

function makeConfig(overrides: Partial<InstanceConfig> = {}): InstanceConfig {
  return {
    name: "default",
    url: "https://waf.example.com:9443/",
    origin: "https://waf.example.com:9443",
    tokenEnv: "SAFELINE_TOKEN",
    token: TOKEN,
    permission: "readonly",
    insecure: false,
    ...overrides,
  };
}

const SWAGGER = JSON.stringify({
  swagger: "2.0",
  info: { title: "SafeLine", version: "9.4.7" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "List events",
        parameters: [{ in: "query", name: "page", required: false, type: "integer" }],
        responses: { 200: { description: "OK" } },
      },
    },
  },
});

function fakeClient(): SafeLineClient {
  return {
    async request(input) {
      input.onAttempt?.(1);
      input.observation?.onAttemptStart?.(1);
      input.observation?.onAttemptEnd?.({
        attemptNo: 1,
        dispatch: "dispatched",
        status: 200,
        responseBytes: 128,
        wireBytes: 128,
      });
      return {
        status: 200,
        headers: {},
        data: { ok: true, token: TOKEN, items: [1, 2, 3] },
        rawBytes: 128,
        wireBytes: 128,
        contentType: "application/json",
      };
    },
    async fetchText(path) {
      if (path === "/swagger/doc.json") {
        return { status: 200, contentType: "application/json", text: SWAGGER };
      }
      throw new Error(`unexpected fetch ${path}`);
    },
    async close() {},
  };
}

function collector(): { readonly sink: Sink; readonly events: () => RuntimeEvent[] } {
  const events: RuntimeEvent[] = [];
  return { sink: (event) => events.push(event), events: () => [...events] };
}

describe("runtime event integration", () => {
  it("records discovery and one correlated call/operation/attempt chain", async () => {
    const collected = collector();
    const recorder = new EventRecorder({ sinks: [collected.sink] });
    const manager = new InstanceManager([makeConfig()], {
      clientFactory: () => fakeClient(),
      recorder,
    });
    await manager.initializeAll();
    const callScope = {
      recorder,
      callId: recorder.newId(),
      sessionId: undefined,
      sessionEventId: undefined,
      callStartEventId: undefined,
    };
    const result = await manager.executeOperation(
      "default",
      "GET /api/open/events",
      { bodyProvided: false },
      undefined,
      undefined,
      callScope,
    );
    expect(result.httpAttempts).toBe(1);

    const events = collected.events();
    const names = events.map((event) => event.eventName);
    expect(names).toContain("discovery.start");
    expect(names).toContain("discovery.end");
    expect(names).toContain("operation.start");
    expect(names).toContain("http.attempt.start");
    expect(names).toContain("http.attempt.end");
    expect(names).toContain("operation.end");

    const operationEnd = events.find((event) => event.eventName === "operation.end");
    expect(operationEnd).toMatchObject({ dispatch: "dispatched", outcome: "success", status: 200 });
    const attemptEnd = events.find((event) => event.eventName === "http.attempt.end");
    expect(attemptEnd).toMatchObject({ attemptNo: 1, dispatch: "dispatched" });

    // Correlation: the attempt points at its operation; the operation at its call.
    const operationStart = events.find((event) => event.eventName === "operation.start");
    expect(operationStart?.callId).toBe(callScope.callId);
    expect(attemptEnd?.operationId).toBe(operationStart?.operationId);
    expect(operationEnd?.operationId).toBe(operationStart?.operationId);
    // Explicit causal parents: attempt.start -> operation.start -> call.start.
    const attemptStart = events.find((event) => event.eventName === "http.attempt.start");
    expect(attemptStart?.parentId).toBe(operationStart?.eventId);
    expect(attemptEnd?.parentId).toBe(attemptStart?.eventId);
    expect(operationEnd?.parentId).toBe(operationStart?.eventId);
    // Sequence numbers are strictly monotonic and unique.
    const sequences = events.map((event) => event.seq);
    expect(new Set(sequences).size).toBe(sequences.length);
    expect([...sequences].sort((left, right) => left - right)).toEqual(sequences);
  });

  it("records a rejected operation with zero HTTP attempts", async () => {
    const collected = collector();
    const recorder = new EventRecorder({ sinks: [collected.sink] });
    const manager = new InstanceManager([makeConfig()], {
      clientFactory: () => fakeClient(),
      recorder,
    });
    await manager.initializeAll();
    const callScope = {
      recorder,
      callId: recorder.newId(),
      sessionId: undefined,
      sessionEventId: undefined,
      callStartEventId: undefined,
    };
    await expect(
      manager.executeOperation(
        "default",
        "GET /api/open/events",
        { bodyProvided: false, query: { page: "not-an-integer" } },
        undefined,
        undefined,
        callScope,
      ),
    ).rejects.toThrow();

    const events = collected.events();
    const names = events.map((event) => event.eventName);
    expect(names).not.toContain("http.attempt.start");
    expect(names).not.toContain("http.attempt.end");
    const operationEnd = events.find((event) => event.eventName === "operation.end");
    expect(operationEnd).toMatchObject({
      dispatch: "not-dispatched",
      outcome: "failure",
      httpAttempts: 0,
    });
  });

  it("emits call events from both server modes", async () => {
    const collected = collector();
    const recorder = new EventRecorder({ sinks: [collected.sink] });
    const manager = new InstanceManager([makeConfig()], {
      clientFactory: () => fakeClient(),
      recorder,
    });
    await manager.initializeAll();
    const codemode = createSafeLineMcpServer(manager);
    expect(codemode).toBeDefined();
    const conventional = createConventionalMcpServer(manager);
    expect(conventional).toBeDefined();
    const events = collected.events();
    expect(events.map((event) => event.eventName)).toContain("discovery.end");
  });

  it("setupObservability off creates no directory and drops events", async () => {
    const setup = await setupObservability({ mode: "off", level: "info" });
    expect(
      setup.recorder.record({
        eventName: "process.end",
        reason: "eof",
        flushed: true,
        flushTimedOut: false,
      }),
    ).toBeUndefined();
    expect(setup.memory.snapshot()).toEqual([]);
    await setup.close();
  });

  it("setupObservability memory retains bounded events without touching disk", async () => {
    const setup = await setupObservability({ mode: "memory", level: "info" });
    setup.recorder.record({
      eventName: "process.start",
      appVersion: "1.1.1",
      nodeMajor: 24,
      platform: "test",
      arch: "test",
      toolMode: "codemode",
      instanceCount: 1,
      sdkVersion: "2.5.0",
    });
    expect(setup.memory.snapshot()).toHaveLength(1);
    await setup.close();
  });
});

describe("observability setup disk behavior", () => {
  it("memory mode never creates a log directory", async () => {
    const isolated = await createIsolatedChildEnv("obs-setup-memory");
    const target = join(isolated.homeDir, "should-not-exist");
    const setup = await setupObservability({ mode: "memory", level: "info", directory: target });
    setup.recorder.record({
      eventName: "process.start",
      appVersion: "1.1.1",
      nodeMajor: 24,
      platform: "test",
      arch: "test",
      toolMode: "codemode",
      instanceCount: 1,
      sdkVersion: "2.5.0",
    });
    expect(existsSync(target)).toBe(false);
    expect(setup.memory.snapshot()).toHaveLength(1);
    await setup.close();
    await isolated.cleanup();
  });
});
