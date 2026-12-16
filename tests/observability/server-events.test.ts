import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { WorkerPool } from "../../src/codemode/sandbox.js";
import { InstanceManager } from "../../src/instances/manager.js";
import { recordProcessStart } from "../../src/observability/context.js";
import type { RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder, type Sink } from "../../src/observability/record.js";
import { createSafeLineMcpServer } from "../../src/server/mcp-server.js";
import type { InstanceConfig, SafeLineClient } from "../../src/types/contracts.js";

const TOKEN = "evt-fixture-token-9f3c1a";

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

function makeConfig(name = "default"): InstanceConfig {
  return {
    name,
    url: "https://waf.example.com:9443/",
    origin: "https://waf.example.com:9443",
    tokenEnv: "SAFELINE_TOKEN",
    token: TOKEN,
    permission: "readonly",
    insecure: false,
  };
}

function fakeClient(): SafeLineClient {
  return {
    async request(input) {
      input.onAttempt?.(1);
      input.observation?.onAttemptStart?.(1);
      input.observation?.onAttemptEnd?.({
        attemptNo: 1,
        dispatch: "dispatched",
        status: 200,
        responseBytes: 64,
      });
      return {
        status: 200,
        headers: {},
        data: { data: { events: [{ id: 1 }] }, err: null },
        rawBytes: 64,
        contentType: "application/json",
      };
    },
    async fetchText(path) {
      if (path === "/swagger/doc.json") {
        return { status: 200, contentType: "application/json", text: SWAGGER };
      }
      return { status: 404, contentType: "text/plain", text: "" };
    },
    async close() {},
  };
}

function collector(): { readonly sink: Sink; readonly events: () => RuntimeEvent[] } {
  const events: RuntimeEvent[] = [];
  return { sink: (event) => void events.push(event), events: () => [...events] };
}

interface Harness {
  readonly client: Client;
  readonly instanceId: (name: string) => string | undefined;
  readonly events: () => RuntimeEvent[];
  readonly cleanup: () => Promise<void>;
}

async function connect(
  codemode: boolean,
  configs: readonly InstanceConfig[] = [makeConfig()],
): Promise<Harness> {
  const collected = collector();
  const recorder = new EventRecorder({ sinks: [collected.sink] });
  const processStartEventId = recordProcessStart(recorder, {
    appVersion: "1.1.1",
    nodeMajor: 24,
    platform: "test",
    arch: "test",
    toolMode: codemode ? "codemode" : "conventional",
    instanceCount: configs.length,
    sdkVersion: "2.5.0",
  });
  const manager = new InstanceManager(configs, {
    clientFactory: () => fakeClient(),
    recorder,
  });
  await manager.initializeAll();
  const pool = new WorkerPool(2);
  const server = createSafeLineMcpServer(manager, {
    version: "1.0.0",
    codemode,
    workerPool: pool,
    ...(processStartEventId === undefined ? {} : { processStartEventId }),
  });
  const client = new Client({ name: "server-events-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    instanceId: (name) => manager.getObservabilityInstanceId(name),
    events: collected.events,
    cleanup: async () => {
      await client.close();
      await server.close();
      await manager.close();
    },
  };
}

function textOf(result: unknown): string {
  if (typeof result !== "object" || result === null || !("content" in result)) return "";
  const content: unknown = result.content;
  if (!Array.isArray(content)) return "";
  const first = content[0] as { type?: string; text?: string } | undefined;
  return first?.type === "text" ? (first.text ?? "") : "";
}

function eventsForCall(events: readonly RuntimeEvent[], callId: string): RuntimeEvent[] {
  return events.filter((event) => event.callId === callId);
}

/**
 * The contract: every call that returns a result has exactly one `output.end`
 * whose byte count is the text actually delivered, ordered before `call.end`.
 */
function expectOneOutputPerCall(events: readonly RuntimeEvent[]): void {
  const callEnds = events.filter((event) => event.eventName === "call.end");
  const outputs = events.filter((event) => event.eventName === "output.end");
  expect(outputs).toHaveLength(callEnds.length);
  for (const callEnd of callEnds) {
    if (callEnd.callId === undefined) throw new Error("call.end without callId");
    const own = eventsForCall(events, callEnd.callId);
    const ownOutputs = own.filter((event) => event.eventName === "output.end");
    expect(ownOutputs).toHaveLength(1);
    const output = ownOutputs[0];
    if (output === undefined || output.eventName !== "output.end") {
      throw new Error("missing output.end");
    }
    expect(output.dropped).toBe(false);
    expect(output.truncated).toBe(false);
    // output.end precedes the terminal call.end for the same call.
    const ownNames = own.map((event) => event.eventName);
    expect(ownNames.indexOf("output.end")).toBeLessThan(ownNames.indexOf("call.end"));
  }
}

describe("server call events", () => {
  it("records native SDK warnings without retaining SDK arguments", async () => {
    const collected = collector();
    const manager = new InstanceManager([makeConfig()], {
      clientFactory: () => fakeClient(),
      recorder: new EventRecorder({ sinks: [collected.sink] }),
    });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const server = createSafeLineMcpServer(manager);
    try {
      if (!(server instanceof McpServer)) throw new Error("Expected Code Mode server");
      server.registerTool(`invalid name ${TOKEN}`, {}, async () => ({ content: [] }));
      const warnings = collected.events().filter((event) => event.eventName === "host.diagnostic");
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ diagnostic: "sdk.warning", level: "warn" }),
        ]),
      );
      expect(JSON.stringify(warnings)).not.toContain(TOKEN);
      expect(stderr).toHaveBeenCalledWith("[safeline-mcp] SDK warning\n");
      expect(JSON.stringify(stderr.mock.calls)).not.toContain(TOKEN);
    } finally {
      stderr.mockRestore();
      await server.close();
      await manager.close();
    }
  });

  it("links session.negotiated to process.start in both modes", async () => {
    for (const codemode of [true, false]) {
      const harness = await connect(codemode);
      try {
        const events = harness.events();
        const processStart = events.find((event) => event.eventName === "process.start");
        const session = events.find((event) => event.eventName === "session.negotiated");
        expect(processStart).toBeDefined();
        expect(session?.parentId).toBe(processStart?.eventId);
      } finally {
        await harness.cleanup();
      }
    }
  });

  it("records output.end for an error result: unknown instance (search)", async () => {
    const harness = await connect(true);
    try {
      const result = await harness.client.callTool({
        name: "search",
        arguments: { instance: "missing", code: "return 1;" },
      });
      expect(result.isError).toBe(true);
      const events = harness.events();
      expectOneOutputPerCall(events);
      const output = events.find((event) => event.eventName === "output.end");
      expect(output?.outputBytes).toBe(Buffer.byteLength(textOf(result), "utf8"));
    } finally {
      await harness.cleanup();
    }
  });

  it("records output.end for an error result: invalid instance (execute)", async () => {
    const harness = await connect(true);
    try {
      const result = await harness.client.callTool({
        name: "execute",
        arguments: { instance: "missing", code: "return 1;" },
      });
      expect(result.isError).toBe(true);
      const events = harness.events();
      expectOneOutputPerCall(events);
      const output = events.find((event) => event.eventName === "output.end");
      expect(output?.outputBytes).toBe(Buffer.byteLength(textOf(result), "utf8"));
    } finally {
      await harness.cleanup();
    }
  });

  it("associates search script failures with their sandbox and selected instance", async () => {
    const harness = await connect(true);
    try {
      const result = await harness.client.callTool({
        name: "search",
        arguments: { code: "throw new Error('private script detail');" },
      });
      expect(result.isError).toBe(true);
      const events = harness.events();
      const discovery = events.find((event) => event.eventName === "discovery.start");
      expect(discovery?.instanceId).toBeTruthy();
      expect(events.find((event) => event.eventName === "call.end")).toMatchObject({
        instanceId: discovery?.instanceId,
        outcome: "failure",
        termination: { source: "sandbox", stage: "script" },
      });
      expect(JSON.stringify(events)).not.toContain("private script detail");
      expectOneOutputPerCall(events);
    } finally {
      await harness.cleanup();
    }
  });

  it("records output.end when the sandbox returns a script error", async () => {
    const harness = await connect(true);
    try {
      const result = await harness.client.callTool({
        name: "execute",
        arguments: { code: "throw new Error('script failed');" },
      });
      expect(result.isError).toBe(true);
      expectOneOutputPerCall(harness.events());
    } finally {
      await harness.cleanup();
    }
  });

  it("preserves budget termination without marking a returned error as dropped", async () => {
    const harness = await connect(true);
    try {
      const result = await harness.client.callTool({
        name: "execute",
        arguments: { code: "await runtime.sleep(15001); return 1;" },
      });
      expect(result.isError).toBe(true);
      const structured = result.structuredContent as Record<string, unknown> | undefined;
      expect(structured?.["termination"]).toMatchObject({
        kind: "wait_budget_exceeded",
        source: "budget",
        stage: "budget",
      });
      const events = harness.events();
      expectOneOutputPerCall(events);
      expect(events.find((event) => event.eventName === "call.end")).toMatchObject({
        outcome: "failure",
        termination: {
          kind: "wait_budget_exceeded",
          source: "budget",
          stage: "budget",
        },
      });
      const output = events.find((event) => event.eventName === "output.end");
      expect(output?.outputBytes).toBe(Buffer.byteLength(textOf(result), "utf8"));
    } finally {
      await harness.cleanup();
    }
  });

  it("does not accept script-supplied termination as host metadata", async () => {
    const harness = await connect(true);
    try {
      const result = await harness.client.callTool({
        name: "execute",
        arguments: {
          code: 'return { termination: { kind: "timeout", source: "sandbox", stage: "script" } };',
        },
      });
      expect(result.isError).toBe(false);
      expectOneOutputPerCall(harness.events());
      const callEnd = harness.events().find((event) => event.eventName === "call.end");
      expect(callEnd).toMatchObject({ outcome: "success" });
      expect(callEnd).not.toHaveProperty("termination");
    } finally {
      await harness.cleanup();
    }
  });

  it.each(["safeline_missing_tool_0123456789abcdef", "execute", "unregistered"])(
    "records output but not the unregistered conventional name %s",
    async (name) => {
      const harness = await connect(false);
      try {
        const result = await harness.client.callTool({ name, arguments: {} });
        expect(result.isError).toBe(true);
        const events = harness.events();
        expectOneOutputPerCall(events);
        expect(events.find((event) => event.eventName === "call.start")?.tool).toBe("unknown");
        expect(events.find((event) => event.eventName === "call.end")?.tool).toBe("unknown");
        expect(JSON.stringify(events)).not.toContain(name);
        const output = events.find((event) => event.eventName === "output.end");
        expect(output?.outputBytes).toBe(Buffer.byteLength(textOf(result), "utf8"));
      } finally {
        await harness.cleanup();
      }
    },
  );

  it.each([true, false])("correlates opaque instance IDs (codemode=%s)", async (codemode) => {
    const instances = ["private-east", "private-west"];
    const harness = await connect(codemode, instances.map(makeConfig));
    try {
      const tools = await harness.client.listTools();
      const operation = tools.tools.find((tool) => tool.name.startsWith("safeline_"));
      const name = codemode ? "execute" : operation?.name;
      if (name === undefined) throw new Error("missing conventional tool");
      const ids = instances.map(harness.instanceId);
      expect(new Set(ids).size).toBe(2);
      for (const instance of instances) {
        const instanceId = harness.instanceId(instance);
        expect(instanceId).toBeDefined();
        const before = harness.events().length;
        const result = await harness.client.callTool({
          name,
          arguments: codemode
            ? {
                instance,
                code: 'return await safeline.request({ method: "GET", path: "/api/open/events" });',
              }
            : { instance },
        });
        expect(result.isError).not.toBe(true);
        const events = harness.events();
        expect(events).toContainEqual(
          expect.objectContaining({ eventName: "discovery.end", instanceId }),
        );
        expect(JSON.stringify(events)).not.toContain(instance);
        const call = events.slice(before);
        const start = call.find((event) => event.eventName === "call.start");
        expect(start?.tool).toBe(name);
        const operations = call.filter((event) => "operationId" in event);
        expect(operations.map((event) => event.eventName)).toEqual([
          "operation.start",
          "http.attempt.start",
          "http.attempt.end",
          "operation.end",
          "operation.delivery",
        ]);
        for (const event of operations) {
          expect(event).toMatchObject({ instanceId, callId: start?.callId });
        }
      }
    } finally {
      await harness.cleanup();
    }
  });

  it("records output.end when conventional argument validation fails", async () => {
    const harness = await connect(false);
    try {
      const tools = await harness.client.listTools();
      const operation = tools.tools.find((tool) => tool.name.startsWith("safeline_"));
      expect(operation).toBeDefined();
      // The endpoint declares `page` as an integer; a non-integer is rejected locally.
      const result = await harness.client.callTool({
        name: operation?.name ?? "",
        arguments: { query: { page: "not-an-integer" } },
      });
      expect(result.isError).toBe(true);
      const events = harness.events();
      expectOneOutputPerCall(events);
      const callEnd = events.find((event) => event.eventName === "call.end");
      if (callEnd?.callId === undefined) throw new Error("missing call.end");
      const operationEnd = eventsForCall(events, callEnd.callId).find(
        (event) => event.eventName === "operation.end",
      );
      // Rejected before dispatch: zero HTTP attempts, still one delivered output.
      expect(operationEnd).toMatchObject({ dispatch: "not-dispatched", httpAttempts: 0 });
    } finally {
      await harness.cleanup();
    }
  });

  it("records output.end when arguments are rejected before an operation exists", async () => {
    const harness = await connect(false);
    try {
      const tools = await harness.client.listTools();
      const operation = tools.tools.find((tool) => tool.name.startsWith("safeline_"));
      // A flat dotted key is not a declared argument; the server rejects the
      // call before any operation is created.
      const result = await harness.client.callTool({
        name: operation?.name ?? "",
        arguments: { "query.page": "1" },
      });
      expect(result.isError).toBe(true);
      const events = harness.events();
      expectOneOutputPerCall(events);
      const callEnd = events.find((event) => event.eventName === "call.end");
      if (callEnd?.callId === undefined) throw new Error("missing call.end");
      expect(callEnd.termination).toEqual({
        kind: "invalid_tool_arguments",
        source: "local",
        stage: "validation",
      });
      expect(eventsForCall(events, callEnd.callId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ eventName: "call.start" }),
          expect.objectContaining({ eventName: "output.end" }),
          expect.objectContaining({ eventName: "call.end" }),
        ]),
      );
      expect(
        eventsForCall(events, callEnd.callId).some(
          (event) => event.eventName === "operation.start",
        ),
      ).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps exactly one output.end per call across a mixed sequence", async () => {
    const harness = await connect(true);
    try {
      await harness.client.callTool({ name: "instances", arguments: {} });
      await harness.client.callTool({
        name: "execute",
        arguments: {
          code: 'return await safeline.request({ method: "GET", path: "/api/open/events" });',
        },
      });
      await harness.client.callTool({
        name: "search",
        arguments: { instance: "missing", code: "return 1;" },
      });
      // `execute` has two separate error branches: an unresolvable instance
      // and a failure after the instance resolves. Neither may double-record.
      await harness.client.callTool({
        name: "execute",
        arguments: { instance: "missing", code: "return 1;" },
      });
      await harness.client.callTool({
        name: "execute",
        arguments: { code: "throw new Error('second failure');" },
      });
      const events = harness.events();
      expectOneOutputPerCall(events);
      expect(events.filter((event) => event.eventName === "call.end")).toHaveLength(5);
      expect(
        events.filter((event) => event.eventName === "call.end" && event.isError),
      ).toHaveLength(3);
    } finally {
      await harness.cleanup();
    }
  });
});
