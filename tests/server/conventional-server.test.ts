import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { buildConventionalTools } from "../../src/conventional/tools.js";
import { ApiExecutionError } from "../../src/execution/results.js";
import { InstanceManager } from "../../src/instances/manager.js";
import { type ObservabilitySetup, setupObservability } from "../../src/observability/setup.js";
import { createSafeLineMcpServer } from "../../src/server/mcp-server.js";
import type {
  InstanceConfig,
  SafeLineClient,
  SafeLineHttpResponse,
} from "../../src/types/contracts.js";

type RequestInput = Parameters<SafeLineClient["request"]>[0];

interface MockControl {
  readonly observability?: ObservabilitySetup;
  readonly request?: (
    config: InstanceConfig,
    request: RequestInput,
  ) => Promise<SafeLineHttpResponse>;
  readonly fetchText?: (
    config: InstanceConfig,
    path: string,
  ) => ReturnType<SafeLineClient["fetchText"]>;
}

function makeInstance(overrides: Partial<InstanceConfig> = {}): InstanceConfig {
  return {
    name: "default",
    url: "https://waf.example.com:9443/",
    origin: "https://waf.example.com:9443",
    tokenEnv: "SAFELINE_TOKEN",
    token: "secret-mcp-token-123",
    permission: "readonly",
    insecure: false,
    ...overrides,
  };
}

function swaggerFor(instanceName: string): string {
  const requiresPage = instanceName === "a";
  const hasStatic = instanceName !== "c";
  const hasSitePost = instanceName === "b";
  const paths: Record<string, unknown> = {
    "/open/events": {
      get: {
        summary: "List attack events",
        parameters: [
          {
            in: "query",
            name: "page",
            required: requiresPage,
            type: "integer",
          },
        ],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/site": {
      get: {
        summary: "List sites",
        responses: { 200: { description: "OK" } },
      },
      ...(hasSitePost
        ? {
            post: {
              summary: "Create site",
              parameters: [
                {
                  in: "body",
                  name: "body",
                  required: true,
                  schema: {
                    type: "object",
                    properties: { domain: { type: "string" } },
                    required: ["domain"],
                  },
                },
              ],
              responses: { 200: { description: "OK" } },
            },
          }
        : {}),
    },
    ...(hasStatic
      ? {
          "/open/site/{id}/static": {
            get: {
              summary: "Read static files",
              parameters: [
                { in: "path", name: "id", required: true, type: "integer" },
                { in: "query", name: "path", required: true, type: "string" },
                {
                  in: "header",
                  name: "X-Mode",
                  required: false,
                  type: "string",
                  enum: ["safe"],
                },
                {
                  in: "header",
                  name: "X-Page",
                  required: false,
                  type: "integer",
                  enum: [1, 2],
                },
              ],
              responses: { 200: { description: "OK" } },
            },
          },
        }
      : {}),
    "/open/auth/token": {
      get: {
        summary: "Get token (denied)",
        responses: { 200: { description: "OK" } },
      },
    },
  };
  return JSON.stringify({
    swagger: "2.0",
    info: { title: "SafeLine", version: "9.4.7" },
    basePath: "/api",
    paths,
  });
}

async function connectConventional(
  configs: readonly InstanceConfig[],
  control: MockControl = {},
  options: {
    readonly approval?: InstanceManager["approvalMode"];
    readonly maxConcurrentCalls?: number;
    readonly maxQueuedCalls?: number;
    readonly queueWaitTimeoutMs?: number;
  } = {},
) {
  const { approval, ...serverOptions } = options;
  const manager = new InstanceManager(configs, {
    ...(control.observability === undefined ? {} : { recorder: control.observability.recorder }),
    ...(approval === undefined ? {} : { approval }),
    clientFactory: (config) => ({
      async fetchText(path) {
        if (control.fetchText !== undefined) {
          return control.fetchText(config, path);
        }
        if (path === "/swagger/doc.json") {
          return {
            status: 200,
            contentType: "application/json",
            text: swaggerFor(config.name),
          };
        }
        return { status: 404, contentType: "text/plain", text: "" };
      },
      async request(request) {
        if (control.request !== undefined) {
          return control.request(config, request);
        }
        return {
          status: 200,
          headers: {},
          data: {
            instance: config.name,
            method: request.method,
            path: request.path,
            query: request.query,
            headers: request.headers,
            body: request.body,
          },
          rawBytes: 64,
          contentType: "application/json",
        };
      },
      async close() {},
    }),
  });
  await manager.initializeAll();

  const server = createSafeLineMcpServer(manager, {
    version: "1.0.0",
    codemode: false,
    ...(control.observability === undefined ? {} : { eventReader: control.observability.reader }),
    ...serverOptions,
  });
  const client = new Client({ name: "conventional-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    manager,
    client,
    async operationName(operationKey: string): Promise<string> {
      const definition = buildConventionalTools(manager.getOperationSnapshots()).find(
        (tool) => tool.operationKey === operationKey,
      );
      if (definition === undefined) {
        throw new Error(
          `Missing conventional tool ${operationKey}; available: ${buildConventionalTools(
            manager.getOperationSnapshots(),
          )
            .map((tool) => tool.operationKey)
            .join(" | ")}`,
        );
      }
      return definition.name;
    },
    async cleanup() {
      await client.close();
      await server.close();
      await manager.close();
    },
  };
}

function textOf(result: unknown): string {
  if (typeof result !== "object" || result === null || !("content" in result)) {
    return "";
  }
  const content: unknown = result.content;
  if (!Array.isArray(content)) {
    return "";
  }
  const first = content[0] as { type?: string; text?: string } | undefined;
  return first?.type === "text" ? (first.text ?? "") : "";
}

function errorMessage(result: unknown): string {
  try {
    const parsed: unknown = JSON.parse(textOf(result));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof parsed.error === "object" &&
      parsed.error !== null &&
      "message" in parsed.error &&
      typeof parsed.error.message === "string"
    ) {
      return parsed.error.message;
    }
  } catch {
    // Fall back to raw text for non-JSON errors.
  }
  return textOf(result);
}

describe("conventional MCP server", () => {
  it("drafts local feedback without selecting a default instance or starting an operation", async () => {
    const observability = await setupObservability({ mode: "memory", level: "info" });
    let discoveries = 0;
    let requests = 0;
    const ctx = await connectConventional(
      [makeInstance({ name: "a" }), makeInstance({ name: "b" })],
      {
        observability,
        async fetchText(config) {
          discoveries++;
          return { status: 200, contentType: "application/json", text: swaggerFor(config.name) };
        },
        async request() {
          requests++;
          return successResponse();
        },
      },
    );
    try {
      const { tools } = await ctx.client.listTools();
      expect(tools.slice(0, 4).map((tool) => tool.name)).toEqual([
        "instances",
        "artifacts_read",
        "operation_chain",
        "feedback",
      ]);
      expect(tools[3]).toMatchObject({
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { required: ["kind"], additionalProperties: false },
      });
      const draft = await ctx.client.callTool({
        name: "feedback",
        arguments: { kind: "enhancement" },
      });
      expect(draft.isError).not.toBe(true);
      expect(JSON.parse(textOf(draft))).toEqual(draft.structuredContent);
      expect(draft.structuredContent).toMatchObject({
        instance: "local",
        mode: "tool",
        ok: true,
        value: {
          kind: "enhancement",
          draft: { title: expect.stringMatching(/\S/), body: expect.stringMatching(/\S/) },
          guidance: expect.stringMatching(/\S/),
          issueUrl: "https://github.com/ZeyrMe/SafeLine-MCP/issues/new",
          diagnostics: { status: "not_requested" },
        },
      });
      const rejected = await ctx.client.callTool({
        name: "feedback",
        arguments: { kind: "bug", requestApproval: true, body: "private-feedback-text" },
      });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected)).not.toContain("private-feedback-text");
      const events = observability.memory.snapshot().filter((event) => event.callId !== undefined);
      expect(events).toMatchObject([
        { eventName: "call.start", tool: "feedback" },
        { eventName: "output.end" },
        { eventName: "call.end", tool: "feedback", outcome: "success" },
        { eventName: "call.start", tool: "feedback" },
        { eventName: "output.end" },
        { eventName: "call.end", tool: "feedback", outcome: "failure" },
      ]);
      expect(JSON.stringify(events)).not.toContain("private-feedback-text");
      expect(discoveries).toBe(2);
      expect(requests).toBe(0);
    } finally {
      await ctx.cleanup();
      await observability.close();
    }
  });

  it("enforces the tool argument byte limit before reading a resource", async () => {
    const ctx = await connectConventional([makeInstance()]);
    try {
      const result = await ctx.client.callTool({
        name: "artifacts_read",
        arguments: {
          uri: `safeline-resource://${"0".repeat(48)}`,
          offset: "0".repeat(4 * 1024 * 1024),
        },
      });
      expect(result.isError).toBe(true);
      expect(errorMessage(result)).toContain("maximum is 4194304 bytes");
    } finally {
      await ctx.cleanup();
    }
  });

  it("publishes and invokes path placeholders omitted from Swagger parameter declarations", async () => {
    const ctx = await connectConventional([makeInstance()], {
      fetchText: async (_config, path) => ({
        status: path === "/swagger/doc.json" ? 200 : 404,
        contentType: "application/json",
        text: JSON.stringify({
          swagger: "2.0",
          info: { title: "SafeLine", version: "9.4.7" },
          basePath: "/api",
          paths: {
            "/open/site/{id}/static": {
              get: { responses: { 200: { description: "OK" } } },
            },
          },
        }),
      }),
    });
    try {
      const name = await ctx.operationName("GET /api/open/site/{id}/static");
      const list = await ctx.client.listTools();
      const tool = list.tools.find((entry) => entry.name === name);
      expect(tool).toBeDefined();
      const validate = new Ajv2020({ strict: false }).compile(tool?.inputSchema ?? {});
      const args = { path: { id: "7" } };
      expect(validate(args)).toBe(true);
      expect(validate({})).toBe(false);

      const result = await ctx.client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: true,
        value: { path: "/api/open/site/7/static" },
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("exposes instances and only the authorized operations for a single instance", async () => {
    const ctx = await connectConventional([makeInstance({ name: "a", permission: "readonly" })]);
    try {
      const list = await ctx.client.listTools();
      expect(list.tools.map((tool) => tool.name)).toContain("instances");
      expect(list.tools).toHaveLength(7);
      expect(list.tools.map((tool) => tool.name)).toContain("feedback");
      expect(list.tools.map((tool) => tool.name)).toContain("artifacts_read");
      expect(list.tools.some((tool) => tool.description?.includes("POST /api/open/site"))).toBe(
        false,
      );
      expect(list.tools.some((tool) => tool.description?.includes("/api/open/auth/token"))).toBe(
        false,
      );

      const eventsName = await ctx.operationName("GET /api/open/events");
      const events = await ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 2 } },
      });
      expect(events.isError).not.toBe(true);
      expect(events.structuredContent).toMatchObject({
        instance: "a",
        mode: "tool",
        ok: true,
        requestCount: 1,
        value: {
          instance: "a",
          method: "GET",
          path: "/api/open/events",
          query: { page: ["2"] },
        },
      });

      const sitesName = await ctx.operationName("GET /api/open/site");
      const omittedArguments = await ctx.client.callTool({ name: sitesName });
      expect(omittedArguments.isError).not.toBe(true);

      const staticName = await ctx.operationName("GET /api/open/site/{id}/static");
      const staticResult = await ctx.client.callTool({
        name: staticName,
        arguments: { path: { id: 7 }, query: { path: "/" }, headers: {} },
      });
      expect(staticResult.isError).not.toBe(true);
      expect(staticResult.structuredContent).toMatchObject({
        value: { path: "/api/open/site/7/static", query: { path: ["%2F"] } },
      });

      const forcedMethod = await ctx.client.callTool({
        name: eventsName,
        arguments: { method: "POST", query: { page: 1 } },
      });
      expect(forcedMethod.isError).toBe(true);
      expect(errorMessage(forcedMethod)).toContain("HTTP method is bound");

      const traversal = await ctx.client.callTool({
        name: staticName,
        arguments: { path: { id: "../" }, query: { path: "/" } },
      });
      expect(traversal.isError).toBe(true);

      const spoofedToken = await ctx.client.callTool({
        name: staticName,
        arguments: {
          path: { id: 7 },
          query: { path: "/" },
          headers: { "X-SLCE-API-TOKEN": "spoof" },
        },
      });
      expect(spoofedToken.isError).toBe(true);
      expect(errorMessage(spoofedToken)).toContain('Header "X-SLCE-API-TOKEN" is not supported');

      const invalidHeader = await ctx.client.callTool({
        name: staticName,
        arguments: {
          path: { id: 7 },
          query: { path: "/" },
          headers: { "X-Mode": "unsafe" },
        },
      });
      expect(invalidHeader.isError).toBe(true);
      expect(errorMessage(invalidHeader)).toContain("Header validation failed");

      const validHeader = await ctx.client.callTool({
        name: staticName,
        arguments: {
          path: { id: 7 },
          query: { path: "/" },
          headers: { "x-mode": "safe" },
        },
      });
      expect(validHeader.isError).not.toBe(true);

      const typedHeader = await ctx.client.callTool({
        name: staticName,
        arguments: {
          path: { id: 7 },
          query: { path: "/" },
          headers: { "X-Page": 1 },
        },
      });
      expect(typedHeader.isError).not.toBe(true);
      expect(typedHeader.structuredContent).toMatchObject({
        value: { headers: { "X-Page": "1" } },
      });

      const invalidTypedHeader = await ctx.client.callTool({
        name: staticName,
        arguments: {
          path: { id: 7 },
          query: { path: "/" },
          headers: { "X-Page": 3 },
        },
      });
      expect(invalidTypedHeader.isError).toBe(true);
      expect(errorMessage(invalidTypedHeader)).toContain("Header validation failed");

      const instances = await ctx.client.callTool({ name: "instances", arguments: {} });
      expect(instances.structuredContent).toEqual({
        instances: [
          {
            name: "a",
            status: "ready",
            permission: "readonly",
            docsStatus: "loaded",
            availableOperations: 3,
          },
        ],
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps typed object headers through the shared guard", async () => {
    const ctx = await connectConventional([makeInstance()], {
      fetchText: async (_config, path) => ({
        status: path === "/swagger/doc.json" ? 200 : 404,
        contentType: "application/json",
        text: JSON.stringify({
          swagger: "2.0",
          info: { title: "Synthetic", version: "1" },
          basePath: "/api",
          paths: {
            "/open/events": {
              get: {
                parameters: [
                  {
                    name: "X-Object",
                    in: "header",
                    required: true,
                    type: "object",
                    properties: { role: { type: "string" } },
                  },
                ],
                responses: { 200: { description: "OK" } },
              },
            },
          },
        }),
      }),
    });
    try {
      const name = await ctx.operationName("GET /api/open/events");
      const result = await ctx.client.callTool({
        name,
        arguments: { headers: { "X-Object": { role: "admin" } } },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        value: { headers: { "X-Object": "role,admin" } },
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("registers one union and requires an explicit supported target instance", async () => {
    const ctx = await connectConventional([
      makeInstance({ name: "a", permission: "readonly" }),
      makeInstance({ name: "b", permission: "full", token: "b-token-value-123" }),
      makeInstance({ name: "c", permission: "readonly", token: "c-token-value-456" }),
    ]);
    try {
      const list = await ctx.client.listTools();
      expect(list.tools).toHaveLength(8);
      expect(list.tools.map((tool) => tool.name)).toContain("feedback");
      expect(list.tools.map((tool) => tool.name)).toContain("artifacts_read");
      const postName = await ctx.operationName("POST /api/open/site");
      const postTool = list.tools.find((tool) => tool.name === postName);
      expect(postTool?.inputSchema.required).toContain("instance");
      expect(postTool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });

      const missingInstance = await ctx.client.callTool({
        name: postName,
        arguments: { body: { domain: "example.com" } },
      });
      expect(missingInstance.isError).toBe(true);
      expect(errorMessage(missingInstance)).toContain("available: a, b, c");

      const unavailableOnA = await ctx.client.callTool({
        name: postName,
        arguments: { instance: "a", body: { domain: "example.com" } },
      });
      expect(unavailableOnA.isError).toBe(true);
      expect(errorMessage(unavailableOnA)).toContain("not available on instance");

      const created = await ctx.client.callTool({
        name: postName,
        arguments: {
          instance: "b",
          body: { domain: "example.com" },
          truncate: false,
        },
      });
      expect(created.isError).not.toBe(true);
      expect(created.structuredContent).toMatchObject({
        instance: "b",
        value: {
          instance: "b",
          method: "POST",
          path: "/api/open/site",
          body: { domain: "example.com" },
        },
      });

      const staticName = await ctx.operationName("GET /api/open/site/{id}/static");
      const staticOnC = await ctx.client.callTool({
        name: staticName,
        arguments: { instance: "c", path: { id: 7 }, query: { path: "/" } },
      });
      expect(staticOnC.isError).toBe(true);
      expect(errorMessage(staticOnC)).toContain("not available on instance");

      const eventsName = await ctx.operationName("GET /api/open/events");
      const missingRequired = await ctx.client.callTool({
        name: eventsName,
        arguments: { instance: "a" },
      });
      expect(missingRequired.isError).toBe(true);
      expect(errorMessage(missingRequired)).toMatch(/query validation failed/i);

      const invalid = await ctx.client.callTool({
        name: eventsName,
        arguments: { instance: "a", query: { page: "bad" } },
      });
      expect(invalid.isError).toBe(true);
      expect(errorMessage(invalid)).toMatch(/query validation failed/i);

      const corrected = await ctx.client.callTool({
        name: eventsName,
        arguments: { instance: "a", query: { page: 3 } },
      });
      expect(corrected.isError).not.toBe(true);

      const unknownQuery = await ctx.client.callTool({
        name: eventsName,
        arguments: { instance: "b", query: { unknown: 1 } },
      });
      expect(unknownQuery.isError).toBe(true);
      expect(errorMessage(unknownQuery)).toContain('Query parameter "unknown"');
    } finally {
      await ctx.cleanup();
    }
  });

  it("redacts, truncates, and preserves non-retryable mutation execution", async () => {
    const calls: RequestInput[] = [];
    const token = "mock-secret-token-xyz";
    const ctx = await connectConventional(
      [makeInstance({ name: "b", permission: "full", token })],
      {
        async request(config, request) {
          calls.push(request);
          if (request.query?.["page"]?.includes("999")) {
            throw new ApiExecutionError({
              kind: "http-status",
              source: "upstream",
              stage: "response",
              instance: config.name,
              method: request.method,
              path: request.path,
              dispatch: "dispatched",
              outcome: "unknown",
              message: `upstream failed with ${config.token}`,
              status: 503,
              upstream: { message: `upstream failed with ${config.token}` },
              retry: { later: true, replay: "unsafe" },
            });
          }
          return {
            status: 200,
            headers: {},
            data: {
              token: config.token,
              blob: "x".repeat(400_000),
              method: request.method,
            },
            rawBytes: 400_100,
            contentType: "application/json",
          };
        },
      },
    );
    try {
      const eventsName = await ctx.operationName("GET /api/open/events");
      const result = await ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 1 } },
      });
      expect(result.isError).not.toBe(true);
      expect(textOf(result)).not.toContain(token);
      expect(textOf(result).length).toBeLessThanOrEqual(24_000);
      expect(Buffer.byteLength(textOf(result), "utf8")).toBeLessThanOrEqual(65_536);
      expect(result.structuredContent).toMatchObject({ truncated: true });

      const hardCapped = await ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 1 }, truncate: false },
      });
      expect(hardCapped.isError).not.toBe(true);
      expect(textOf(hardCapped)).not.toContain(token);
      expect(Buffer.byteLength(textOf(hardCapped), "utf8")).toBeLessThanOrEqual(262_144);
      expect(hardCapped.structuredContent).toMatchObject({ truncated: true });

      const failed = await ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 999 } },
      });
      expect(failed.isError).toBe(true);
      expect(errorMessage(failed)).not.toContain(token);
      expect(JSON.stringify(failed)).not.toContain(token);

      const postName = await ctx.operationName("POST /api/open/site");
      const created = await ctx.client.callTool({
        name: postName,
        arguments: { body: { domain: "example.com" } },
      });
      expect(created.isError).not.toBe(true);
      const mutation = calls.find((call) => call.method === "POST");
      expect(mutation?.allowRetry).toBe(false);
      const read = calls.find((call) => call.method === "GET");
      expect(read?.allowRetry).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it.each([
    { approval: "auto", notice: "approvalUnavailable", source: "upstream" },
    { approval: "off", notice: "approvalIgnored", source: "transport" },
  ] as const)("retains $notice and $source failure facts", async ({ approval, notice, source }) => {
    const instance = makeInstance({ name: "b", permission: "full" });
    let requests = 0;
    const ctx = await connectConventional(
      [instance],
      {
        async request(config, request) {
          requests += 1;
          if (source === "transport") throw new Error(`Disconnected ${config.token}`);
          throw new ApiExecutionError({
            kind: "http-status",
            source,
            stage: "response",
            method: request.method,
            dispatch: "dispatched",
            outcome: "unknown",
            status: 503,
            message: `Service unavailable ${config.token}`,
            retry: { later: true, replay: "unsafe" },
          });
        },
      },
      { approval },
    );
    try {
      const name = await ctx.operationName("POST /api/open/site");
      const result = await ctx.client.callTool({
        name,
        arguments: { body: { domain: "example.com" }, requestApproval: true },
      });
      expect(requests).toBe(1);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        [notice]: true,
        error: {
          detail: {
            source,
            method: "POST",
            outcome: "unknown",
            ...(source === "upstream"
              ? { status: 503, dispatch: "dispatched", retry: { replay: "unsafe" } }
              : { dispatch: "unknown", retry: { replay: "unknown" } }),
          },
        },
      });
      expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
      expect(JSON.stringify(result)).not.toContain(instance.token);
    } finally {
      await ctx.cleanup();
    }
  });

  it("bounds concurrent execution, queues callers, and propagates cancellation", async () => {
    const pending: {
      readonly signal: AbortSignal | undefined;
      readonly resolve: (response: SafeLineHttpResponse) => void;
      readonly reject: (error: Error) => void;
    }[] = [];
    const ctx = await connectConventional(
      [makeInstance({ name: "a", permission: "readonly" })],
      {
        request(_config, request) {
          return new Promise((resolve, reject) => {
            pending.push({ signal: request.signal, resolve, reject });
            request.signal?.addEventListener("abort", () => reject(new Error("request aborted")), {
              once: true,
            });
          });
        },
      },
      { maxConcurrentCalls: 1, maxQueuedCalls: 1, queueWaitTimeoutMs: 2_000 },
    );
    try {
      const eventsName = await ctx.operationName("GET /api/open/events");
      const first = ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 1 } },
      });
      await expect.poll(() => pending.length).toBe(1);

      const second = ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 2 } },
      });
      await Promise.resolve();

      const third = await ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 3 } },
      });
      expect(third.isError).toBe(true);
      expect(errorMessage(third)).toContain("queue full");
      for (const local of [
        { name: "feedback", arguments: { kind: "bug" } },
        { name: "operation_chain", arguments: { action: "list" } },
      ]) {
        const rejected = await ctx.client.callTool(local);
        expect(rejected.isError).toBe(true);
        expect(errorMessage(rejected)).toContain("queue full");
      }

      pending[0]?.resolve(successResponse());
      await expect.poll(() => pending.length).toBe(2);
      pending[1]?.resolve(successResponse());
      await expect(first).resolves.toMatchObject({ structuredContent: { ok: true } });
      await expect(second).resolves.toMatchObject({ structuredContent: { ok: true } });

      const controller = new AbortController();
      const cancelled = ctx.client.callTool(
        { name: eventsName, arguments: { query: { page: 4 } } },
        { signal: controller.signal },
      );
      await expect.poll(() => pending.length).toBe(3);
      controller.abort();
      await expect(cancelled).rejects.toThrow(/abort/i);
      await expect.poll(() => pending[2]?.signal?.aborted).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it("times out queued calls without losing the active execution slot", async () => {
    const pending: {
      readonly resolve: (response: SafeLineHttpResponse) => void;
    }[] = [];
    const ctx = await connectConventional(
      [makeInstance({ name: "a", permission: "readonly" })],
      {
        request() {
          return new Promise((resolve) => {
            pending.push({ resolve });
          });
        },
      },
      { maxConcurrentCalls: 1, maxQueuedCalls: 1, queueWaitTimeoutMs: 40 },
    );
    try {
      const eventsName = await ctx.operationName("GET /api/open/events");
      const first = ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 1 } },
      });
      await expect.poll(() => pending.length).toBe(1);

      const timedOut = await ctx.client.callTool({
        name: eventsName,
        arguments: { query: { page: 2 } },
      });
      expect(timedOut.isError).toBe(true);
      expect(errorMessage(timedOut)).toContain("queue wait timed out");
      expect(pending).toHaveLength(1);

      pending[0]?.resolve(successResponse());
      await expect(first).resolves.toMatchObject({ structuredContent: { ok: true } });
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps initialization failures isolated and never marks them unsupported", async () => {
    const ctx = await connectConventional(
      [
        makeInstance({ name: "healthy", permission: "readonly" }),
        makeInstance({ name: "broken", token: "broken-token-value-123" }),
      ],
      {
        async fetchText(config) {
          if (config.name === "broken") {
            throw new Error("discovery failed with broken-token-value-123");
          }
          return {
            status: 200,
            contentType: "application/json",
            text: swaggerFor(config.name),
          };
        },
      },
    );
    try {
      const list = await ctx.client.listTools();
      expect(list.tools).toHaveLength(7);
      expect(list.tools.map((tool) => tool.name)).toContain("feedback");
      expect(list.tools.map((tool) => tool.name)).toContain("artifacts_read");
      for (const tool of list.tools.slice(1)) {
        expect(tool.description).not.toContain("broken");
        expect(tool.description).not.toContain("Unavailable on: broken");
      }

      const instances = await ctx.client.callTool({ name: "instances", arguments: {} });
      expect(instances.structuredContent).toMatchObject({
        instances: [
          { name: "healthy", status: "ready" },
          { name: "broken", status: "error" },
        ],
      });
      expect(textOf(instances)).not.toContain("broken-token-value-123");
    } finally {
      await ctx.cleanup();
    }
  });

  it("rejects path values that would replace the operation bound at registration", async () => {
    const swagger = JSON.stringify({
      swagger: "2.0",
      info: { title: "SafeLine", version: "9.4.7" },
      basePath: "/api",
      paths: {
        "/open/site/{id}": {
          get: {
            summary: "Read site detail",
            parameters: [{ in: "path", name: "id", required: true, type: "string" }],
            responses: { 200: { description: "OK" } },
          },
        },
        "/open/site/group": {
          get: {
            summary: "List site groups",
            responses: { 200: { description: "OK" } },
          },
        },
      },
    });
    let requests = 0;
    const ctx = await connectConventional([makeInstance({ name: "a", permission: "readonly" })], {
      async fetchText() {
        return { status: 200, contentType: "application/json", text: swagger };
      },
      async request() {
        requests += 1;
        return successResponse();
      },
    });
    try {
      const detailName = await ctx.operationName("GET /api/open/site/{id}");
      const result = await ctx.client.callTool({
        name: detailName,
        arguments: { path: { id: "group" } },
      });
      expect(result.isError).toBe(true);
      expect(errorMessage(result)).toContain("Operation binding mismatch");
      expect(requests).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});

function successResponse(): SafeLineHttpResponse {
  return {
    status: 200,
    headers: {},
    data: { ok: true },
    rawBytes: 11,
    contentType: "application/json",
  };
}
