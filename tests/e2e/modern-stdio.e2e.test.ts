import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type JsonRpcFrame,
  type PendingStdioRequest,
  RawStdioServer,
  SYNTHETIC_TOKEN_ENV,
  SyntheticSafeLineServer,
} from "./helpers/raw-stdio.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");
const REQUEST_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

const MODERN_REVISION = "2026-07-28";
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";
const MODES = ["codemode", "conventional"] as const;

type Mode = (typeof MODES)[number];

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  return value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

function toolName(tool: unknown): string {
  return asString(asRecord(tool, "tool")["name"], "tool.name");
}

function toolDescription(tool: unknown): string {
  const description = asRecord(tool, "tool")["description"];
  return typeof description === "string" ? description : "";
}

function requireToolName(tools: readonly unknown[], needle: string): string {
  const match = tools.find((tool) => toolDescription(tool).includes(needle));
  if (match === undefined) {
    throw new Error(`Expected a conventional tool whose description contains ${needle}`);
  }
  return toolName(match);
}

function modernMeta(): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
    [CLIENT_CAPABILITIES_META_KEY]: {},
    [CLIENT_INFO_META_KEY]: { name: "raw-modern-e2e", version: "1.0.0" },
  };
}

function modernParams(params: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...params, _meta: modernMeta() };
}

async function modernRequest(
  server: RawStdioServer,
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcFrame> {
  return await server.request(method, modernParams(params), REQUEST_TIMEOUT_MS);
}

function expectServerInfo(result: Record<string, unknown>, label: string): void {
  const meta = asRecord(result["_meta"], `${label}._meta`);
  const serverInfo = asRecord(meta[SERVER_INFO_META_KEY], `${label}._meta.serverInfo`);
  expect(serverInfo["name"]).toBe("safeline-mcp");
  expect(asString(serverInfo["version"], "serverInfo.version").length).toBeGreaterThan(0);
}

function expectComplete(result: Record<string, unknown>, label: string): void {
  expect(result["resultType"], `${label}.resultType`).toBe("complete");
  expectServerInfo(result, label);
}

function expectStructuredText(result: Record<string, unknown>): Record<string, unknown> {
  const content = asArray(result["content"], "content");
  expect(content).toHaveLength(1);
  const first = asRecord(content[0], "content[0]");
  expect(first["type"]).toBe("text");
  const text = asString(first["text"], "content[0].text");
  const structured = asRecord(result["structuredContent"], "structuredContent");
  expect(JSON.parse(text)).toEqual(structured);
  return structured;
}

function expectDiscoverResult(frame: JsonRpcFrame): Record<string, unknown> {
  expect(frame.error, "server/discover returned a JSON-RPC error").toBeUndefined();
  const result = asRecord(frame.result, "server/discover result");
  expectComplete(result, "server/discover result");
  expect(asArray(result["supportedVersions"], "supportedVersions")).toContain(MODERN_REVISION);
  expect(asRecord(result["capabilities"], "discover capabilities")).toHaveProperty("tools");
  return result;
}

function expectToolsResult(frame: JsonRpcFrame): readonly unknown[] {
  expect(frame.error, "tools/list returned a JSON-RPC error").toBeUndefined();
  const result = asRecord(frame.result, "tools/list result");
  expectComplete(result, "tools/list result");
  return asArray(result["tools"], "tools");
}

function expectInvalidEnvelope(frame: JsonRpcFrame, expectedKey: string): void {
  const error = asRecord(frame.error, "invalid envelope error");
  expect(error["code"]).toBe(-32602);
  expect(asString(error["message"], "error.message")).toContain("Invalid _meta envelope");
  const data = asRecord(error["data"], "error.data");
  expect(asRecord(data["envelope"], "error.data.envelope")["key"]).toBe(expectedKey);
}

function expectPinnedInvalidEnvelope(frame: JsonRpcFrame): void {
  const error = asRecord(frame.error, "pinned invalid envelope error");
  expect(error["code"]).toBe(-32602);
  expect(asString(error["message"], "error.message")).toContain("Invalid _meta envelope");
}

function legacyInitializeParams(): Record<string, unknown> {
  return {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "raw-modern-fallback", version: "1.0.0" },
  };
}

async function initializeLegacy(server: RawStdioServer): Promise<Record<string, unknown>> {
  const frame = await server.request("initialize", legacyInitializeParams(), REQUEST_TIMEOUT_MS);
  expect(frame.error).toBeUndefined();
  const result = asRecord(frame.result, "initialize result");
  expect(result["protocolVersion"]).toBe("2025-11-25");
  await server.notify("notifications/initialized");
  return result;
}

function childArgs(mode: Mode, synthetic: SyntheticSafeLineServer): readonly string[] {
  if (!existsSync(CLI_ENTRY)) {
    throw new Error(`Missing build output ${CLI_ENTRY}; run "corepack pnpm run build" first`);
  }
  if (mode === "codemode") {
    return [
      CLI_ENTRY,
      "--codemode=true",
      "--instance",
      JSON.stringify({
        name: "raw",
        url: synthetic.url,
        tokenEnv: SYNTHETIC_TOKEN_ENV,
        permission: "readonly",
      }),
    ];
  }
  return [
    CLI_ENTRY,
    "--codemode=false",
    "--instance",
    JSON.stringify({
      name: "ro",
      url: synthetic.url,
      tokenEnv: SYNTHETIC_TOKEN_ENV,
      permission: "readonly",
    }),
    "--instance",
    JSON.stringify({
      name: "full",
      url: synthetic.url,
      tokenEnv: SYNTHETIC_TOKEN_ENV,
      permission: "full",
    }),
  ];
}

async function startChild(
  mode: Mode,
  synthetic: SyntheticSafeLineServer,
  label: string,
): Promise<RawStdioServer> {
  return await RawStdioServer.start({
    label,
    args: childArgs(mode, synthetic),
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    exitTimeoutMs: EXIT_TIMEOUT_MS,
  });
}

async function closeChildAndServer(
  child: RawStdioServer | undefined,
  synthetic: SyntheticSafeLineServer,
): Promise<void> {
  try {
    if (child !== undefined) {
      await child.stop();
    }
  } finally {
    await synthetic.close();
  }
}

async function pinModern(server: RawStdioServer): Promise<readonly unknown[]> {
  expectDiscoverResult(await modernRequest(server, "server/discover"));
  return expectToolsResult(await modernRequest(server, "tools/list", {}));
}

function startReadCall(
  server: RawStdioServer,
  tools: readonly unknown[],
  mode: Mode,
  page: number,
): PendingStdioRequest {
  if (mode === "codemode") {
    return server.startRequest(
      "tools/call",
      modernParams({
        name: "execute",
        arguments: {
          code: `const result = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: ${page} } }); return result.data;`,
        },
      }),
      REQUEST_TIMEOUT_MS,
    );
  }
  return server.startRequest(
    "tools/call",
    modernParams({
      name: requireToolName(tools, "GET /api/open/events"),
      arguments: { instance: "ro", query: { page } },
    }),
    REQUEST_TIMEOUT_MS,
  );
}

function startDeniedMutation(
  server: RawStdioServer,
  tools: readonly unknown[],
  mode: Mode,
): PendingStdioRequest {
  if (mode === "codemode") {
    return server.startRequest(
      "tools/call",
      modernParams({
        name: "execute",
        arguments: {
          code: 'return await safeline.request({ method: "POST", path: "/api/open/site", body: { domain: "cancelled.example" } });',
        },
      }),
      REQUEST_TIMEOUT_MS,
    );
  }
  return server.startRequest(
    "tools/call",
    modernParams({
      name: requireToolName(tools, "POST /api/open/site"),
      arguments: { instance: "ro", body: { domain: "cancelled.example" } },
    }),
    REQUEST_TIMEOUT_MS,
  );
}

async function cancelRequest(
  server: RawStdioServer,
  requestId: number,
  reason: string,
): Promise<void> {
  await server.notify("notifications/cancelled", modernParams({ requestId, reason }));
}

function expectSyntheticTraffic(synthetic: SyntheticSafeLineServer, server: RawStdioServer): void {
  expect(synthetic.allRequests.length).toBeGreaterThan(0);
  for (const request of synthetic.allRequests) {
    expect(request.token, `${request.method} ${request.path} token`).toBe(server.token);
    expect(request.authorization).toBeUndefined();
    expect(request.cookie).toBeUndefined();
  }
  expect(synthetic.allRequests.some((request) => request.path === "/api/open/auth/token")).toBe(
    false,
  );
}

describe("raw STDIO modern protocol", () => {
  for (const mode of MODES) {
    describe(`${mode} mode`, () => {
      it(
        "serves discover, tools/list, and tools/call with independent per-request envelopes",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-session`);

            expectDiscoverResult(await modernRequest(child, "server/discover"));
            expect(synthetic.apiRequests).toHaveLength(0);

            const tools = expectToolsResult(await modernRequest(child, "tools/list", {}));
            if (mode === "codemode") {
              expect(tools.map(toolName).sort()).toEqual(["execute", "instances", "search"]);
            } else {
              expect(tools).toHaveLength(7);
              expect(tools.map(toolName)).toContain("feedback");
              expect(tools.map(toolName)).toContain("artifacts_read");
              expect(tools.map(toolName)).toContain("instances");
            }

            const apiBefore = synthetic.apiRequests.length;
            const pending = startReadCall(child, tools, mode, 1);
            const frame = await pending.response;
            expect(frame.error, "tools/call returned a JSON-RPC error").toBeUndefined();
            const result = asRecord(frame.result, "tools/call result");
            expectComplete(result, "tools/call result");

            const structured = expectStructuredText(result);
            expect(structured["ok"]).toBe(true);
            expect(structured["value"]).toEqual({
              data: { nodes: [{ id: 101 }], total: 1 },
              err: null,
            });
            expect(structured["httpAttempts"]).toBe(1);
            expect(synthetic.apiRequests.length).toBe(apiBefore + 1);

            expectSyntheticTraffic(synthetic, child);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "rejects an unknown opening revision with -32022 and keeps negotiating",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-unknown-revision`);
            const meta = modernMeta();
            meta[PROTOCOL_VERSION_META_KEY] = "2099-01-01";

            const rejected = await child.request(
              "server/discover",
              { _meta: meta },
              REQUEST_TIMEOUT_MS,
            );
            const error = asRecord(rejected.error, "unsupported revision error");
            expect(error["code"]).toBe(-32022);
            const data = asRecord(error["data"], "unsupported revision data");
            expect(asArray(data["supported"], "supported")).toContain(MODERN_REVISION);
            expect(data["requested"]).toBe("2099-01-01");
            expect(child.stderrText).not.toContain("2099-01-01");

            expectDiscoverResult(await modernRequest(child, "server/discover"));
            expect(synthetic.apiRequests).toHaveLength(0);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "returns -32602 for malformed opening envelopes and recovers",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-invalid-envelope`);

            const missing = modernMeta();
            delete missing[CLIENT_CAPABILITIES_META_KEY];
            expectInvalidEnvelope(
              await child.request("server/discover", { _meta: missing }, REQUEST_TIMEOUT_MS),
              CLIENT_CAPABILITIES_META_KEY,
            );

            const wrongType = modernMeta();
            wrongType[PROTOCOL_VERSION_META_KEY] = 42;
            expectInvalidEnvelope(
              await child.request("server/discover", { _meta: wrongType }, REQUEST_TIMEOUT_MS),
              PROTOCOL_VERSION_META_KEY,
            );

            expectDiscoverResult(await modernRequest(child, "server/discover"));
            expect(synthetic.apiRequests).toHaveLength(0);
            // Disconnect before a non-discover request commits the modern era.
            child.closeStdin();
            expect(await child.waitForExit(EXIT_TIMEOUT_MS)).toEqual({ code: 0, signal: null });
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "pins modern and rejects a later legacy initialize with -32022",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-late-initialize`);
            await pinModern(child);

            const rejected = await child.request(
              "initialize",
              legacyInitializeParams(),
              REQUEST_TIMEOUT_MS,
            );
            const error = asRecord(rejected.error, "late initialize error");
            expect(error["code"]).toBe(-32022);
            const data = asRecord(error["data"], "late initialize data");
            expect(asArray(data["supported"], "supported")).toContain(MODERN_REVISION);
            expect(data["requested"]).toBe("2025-11-25");

            expectToolsResult(await modernRequest(child, "tools/list", {}));
            expect(synthetic.apiRequests).toHaveLength(0);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "answers an unknown method with -32601 under a valid envelope",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-unknown-method`);
            await pinModern(child);

            const apiBefore = synthetic.apiRequests.length;
            const rejected = await modernRequest(child, "unknown/method", { value: 1 });
            const error = asRecord(rejected.error, "unknown method error");
            expect(error["code"]).toBe(-32601);
            expect(synthetic.apiRequests.length).toBe(apiBefore);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "rejects a malformed envelope on a pinned modern connection",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-pinned-envelope`);
            await pinModern(child);

            const missing = modernMeta();
            delete missing[CLIENT_CAPABILITIES_META_KEY];
            const apiBefore = synthetic.apiRequests.length;
            expectPinnedInvalidEnvelope(
              await child.request("tools/list", { _meta: missing }, REQUEST_TIMEOUT_MS),
            );
            expect(synthetic.apiRequests.length).toBe(apiBefore);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "serves repeated probes and then falls back to the legacy initialize handshake",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-probe-fallback`);
            expectDiscoverResult(await modernRequest(child, "server/discover"));
            expectDiscoverResult(await modernRequest(child, "server/discover"));
            expect(synthetic.apiRequests).toHaveLength(0);

            await initializeLegacy(child);
            const listFrame = await child.request("tools/list", {}, REQUEST_TIMEOUT_MS);
            expect(listFrame.error).toBeUndefined();
            const listResult = asRecord(listFrame.result, "legacy tools/list result");
            expect(listResult["resultType"]).toBeUndefined();
            expect(listResult["_meta"]).toBeUndefined();
            expect(asArray(listResult["tools"], "tools").length).toBeGreaterThan(0);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "pipelines discover then initialize and preserves both responses",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-pipelined-fallback`);
            const discoverPending = child.startRequest(
              "server/discover",
              modernParams(),
              REQUEST_TIMEOUT_MS,
            );
            const initializePending = child.startRequest(
              "initialize",
              legacyInitializeParams(),
              REQUEST_TIMEOUT_MS,
            );

            expectDiscoverResult(await discoverPending.response);
            const initialized = await initializePending.response;
            expect(initialized.error).toBeUndefined();
            expect(asRecord(initialized.result, "initialize result")["protocolVersion"]).toBe(
              "2025-11-25",
            );

            await child.notify("notifications/initialized");
            const listFrame = await child.request("tools/list", {}, REQUEST_TIMEOUT_MS);
            expect(listFrame.error).toBeUndefined();
            expect(
              asArray(asRecord(listFrame.result, "tools/list result")["tools"], "tools").length,
            ).toBeGreaterThan(0);
            expect(synthetic.apiRequests).toHaveLength(0);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "cancels in-flight HTTP and never dispatches a cancelled local mutation",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-cancel`);
            const tools = await pinModern(child);
            const apiBefore = synthetic.apiRequests.length;

            const hanging = startReadCall(child, tools, mode, 999);
            void hanging.response.catch(() => undefined);
            const observed = await synthetic.waitForApiRequest(
              (request) => request.path === "/api/open/events" && request.query["page"] === "999",
              10_000,
            );
            expect(synthetic.apiRequests.length).toBe(apiBefore + 1);

            const mutation = startDeniedMutation(child, tools, mode);
            void mutation.response.catch(() => undefined);
            await cancelRequest(child, mutation.id, "cancel local mutation");
            await cancelRequest(child, hanging.id, "cancel in-flight HTTP");
            await synthetic.waitForApiAbort(observed, 10_000);

            expect(child.hasResponseFor(hanging.id)).toBe(false);
            expect(
              synthetic.apiRequests.filter((request) => request.method === "POST"),
            ).toHaveLength(0);
            expect(
              synthetic.allRequests.some(
                (request) => request.method === "POST" && request.path === "/api/open/site",
              ),
            ).toBe(false);

            child.closeStdin();
            const exit = await child.waitForExit(EXIT_TIMEOUT_MS);
            expect(exit.code).toBe(0);
            expect(exit.signal).toBeNull();
            expect(synthetic.apiRequests.length).toBe(apiBefore + 1);
            child.assertProtocolClean();
          } finally {
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "exits cleanly when stdin closes while Swagger discovery is pending",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          synthetic.holdSwaggerRequests();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-modern-startup-eof`);
            const swagger = await synthetic.waitForSwaggerRequest(() => true, 10_000);
            expect(swagger.path).toBe("/swagger/doc.json");
            expect(synthetic.apiRequests).toHaveLength(0);

            child.closeStdin();
            const exit = await child.waitForExit(EXIT_TIMEOUT_MS);
            expect(exit.code).toBe(0);
            expect(exit.signal).toBeNull();
            expect(child.stdoutFrames).toHaveLength(0);
            child.assertProtocolClean();
          } finally {
            synthetic.releaseHeldSwagger();
            await closeChildAndServer(child, synthetic);
          }
        },
        TEST_TIMEOUT_MS,
      );

      for (const signal of ["SIGTERM", "SIGINT"] as const) {
        // Windows child.kill() terminates the process without POSIX signal delivery.
        it.skipIf(process.platform === "win32")(
          `exits cleanly on ${signal}`,
          async () => {
            const synthetic = await SyntheticSafeLineServer.start();
            let child: RawStdioServer | undefined;
            try {
              child = await startChild(mode, synthetic, `${mode}-modern-${signal.toLowerCase()}`);
              await pinModern(child);
              expect(child.kill(signal)).toBe(true);
              const exit = await child.waitForExit(EXIT_TIMEOUT_MS);
              expect(exit.code).toBe(0);
              expect(exit.signal).toBeNull();
              child.assertProtocolClean();
            } finally {
              await closeChildAndServer(child, synthetic);
            }
          },
          TEST_TIMEOUT_MS,
        );
      }
    });
  }
});
