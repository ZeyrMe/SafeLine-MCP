import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertIsolatedEnv,
  createIsolatedChildEnv,
  EVIDENCE_ROOT,
  type JsonRpcId,
  type PendingStdioRequest,
  probeIsolatedChild,
  RawStdioServer,
  SYNTHETIC_TOKEN_ENV,
  SyntheticSafeLineServer,
} from "./helpers/raw-stdio.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");
const REQUEST_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

const LEGACY_REVISIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] as const;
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

function expectToolError(
  result: Record<string, unknown>,
  expectedKind: string,
): Record<string, unknown> {
  expect(result["isError"]).toBe(true);
  const structured = expectStructuredText(result);
  expect(structured["ok"]).toBe(false);
  const error = asRecord(structured["error"], "structuredContent.error");
  expect(error["kind"]).toBe(expectedKind);
  return asRecord(error["detail"], "structuredContent.error.detail");
}

async function callTool(
  server: RawStdioServer,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const frame = await server.request("tools/call", { name, arguments: args }, REQUEST_TIMEOUT_MS);
  expect(frame.error, `tools/call ${name} returned a JSON-RPC error`).toBeUndefined();
  return asRecord(frame.result, `tools/call ${name} result`);
}

async function initializeSession(server: RawStdioServer, revision: string): Promise<void> {
  const frame = await server.request(
    "initialize",
    {
      protocolVersion: revision,
      capabilities: {},
      clientInfo: { name: "raw-stdio-e2e", version: "1.0.0" },
    },
    REQUEST_TIMEOUT_MS,
  );
  expect(frame.error).toBeUndefined();
  const result = asRecord(frame.result, "initialize result");
  expect(result["protocolVersion"]).toBe(revision);
  const capabilities = asRecord(result["capabilities"], "initialize capabilities");
  expect(capabilities).toHaveProperty("tools");
  asRecord(capabilities["tools"], "initialize capabilities.tools");
  const serverInfo = asRecord(result["serverInfo"], "initialize serverInfo");
  expect(serverInfo["name"]).toBe("safeline-mcp");
  expect(asString(serverInfo["version"], "serverInfo.version").length).toBeGreaterThan(0);

  await server.notify("notifications/initialized");
  const pingFrame = await server.request("ping", undefined, 5_000);
  expect(pingFrame.error).toBeUndefined();
  expect(pingFrame.result).toEqual({});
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

async function readTools(server: RawStdioServer): Promise<readonly unknown[]> {
  const frame = await server.request("tools/list", {}, REQUEST_TIMEOUT_MS);
  expect(frame.error).toBeUndefined();
  return asArray(asRecord(frame.result, "tools/list result")["tools"], "tools");
}

function expectNoResponseFor(server: RawStdioServer, id: JsonRpcId): void {
  expect(server.hasResponseFor(id)).toBe(false);
}

describe("raw STDIO fixture isolation", () => {
  it("uses an explicit minimal environment and isolated HOME", async () => {
    const isolated = await createIsolatedChildEnv("isolation-probe");
    try {
      assertIsolatedEnv(isolated.env);
      expect(Object.keys(isolated.env).sort()).toEqual(
        [
          "HOME",
          "PATH",
          SYNTHETIC_TOKEN_ENV,
          "TMPDIR",
          ...(process.platform === "win32"
            ? [
                "USERPROFILE",
                "HOMEDRIVE",
                "HOMEPATH",
                "TEMP",
                "TMP",
                "SystemRoot",
                "WINDIR",
                "SYSTEMDRIVE",
                "USERDOMAIN",
                "USERNAME",
                "LOGONSERVER",
              ]
            : []),
        ].sort(),
      );
      expect(
        isolated.homeDir.startsWith(`${path.join(EVIDENCE_ROOT, "raw-stdio")}${path.sep}`),
      ).toBe(true);

      const probe = await probeIsolatedChild(isolated);
      const isolatedEnvKeys = new Set(
        Object.keys(isolated.env).map((key) =>
          process.platform === "win32" ? key.toLowerCase() : key,
        ),
      );
      const injectedKeys = Object.keys(probe.env).filter(
        (key) => !isolatedEnvKeys.has(process.platform === "win32" ? key.toLowerCase() : key),
      );
      expect(
        injectedKeys.every((key) => key === "__CF_USER_TEXT_ENCODING"),
        `Unexpected child environment keys: ${injectedKeys.join(", ")}`,
      ).toBe(true);
      const probeEnv = { ...probe.env };
      for (const key of injectedKeys) {
        delete probeEnv[key];
      }
      const normalizeEnv = (env: Readonly<Record<string, string>>): Record<string, string> =>
        Object.fromEntries(
          Object.entries(env).map(([key, value]) => [
            process.platform === "win32" ? key.toLowerCase() : key,
            value,
          ]),
        );
      expect(normalizeEnv(probeEnv)).toEqual(normalizeEnv(isolated.env));
      expect(probe.home).toBe(isolated.homeDir);
      expect(await realpath(probe.cwd)).toBe(await realpath(isolated.homeDir));
      expect(probe.env[SYNTHETIC_TOKEN_ENV]).toBe(isolated.token);
      for (const key of [
        "ALL_PROXY",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NODE_EXTRA_CA_CERTS",
        "NODE_OPTIONS",
        "NO_PROXY",
        "SSH_AUTH_SOCK",
      ]) {
        expect(probe.env).not.toHaveProperty(key);
      }
      expect(probe.stderr).toBe("");
    } finally {
      await isolated.cleanup();
    }
  }, 20_000);
});

describe("raw STDIO legacy protocol matrix", () => {
  for (const mode of MODES) {
    describe(`${mode} mode`, () => {
      for (const revision of LEGACY_REVISIONS) {
        it(
          `negotiates ${revision} and serves initialize, ping, tools/list, and tools/call`,
          async () => {
            const synthetic = await SyntheticSafeLineServer.start();
            let child: RawStdioServer | undefined;
            try {
              child = await startChild(mode, synthetic, `${mode}-${revision}`);
              await initializeSession(child, revision);
              child.assertProtocolClean();

              const instancesResult = await callTool(child, "instances", {});
              const instancesStructured = expectStructuredText(instancesResult);
              const instances = asArray(instancesStructured["instances"], "instances");
              if (mode === "codemode") {
                expect(instances).toHaveLength(1);
                expect(asRecord(instances[0], "instance")).toMatchObject({
                  name: "raw",
                  status: "ready",
                  permission: "readonly",
                  docsStatus: "loaded",
                  availableOperations: 2,
                });
              } else {
                expect(instances).toHaveLength(2);
                expect(asRecord(instances[0], "instance")).toMatchObject({
                  name: "ro",
                  status: "ready",
                  permission: "readonly",
                  docsStatus: "loaded",
                  availableOperations: 2,
                });
                expect(asRecord(instances[1], "instance")).toMatchObject({
                  name: "full",
                  status: "ready",
                  permission: "full",
                  docsStatus: "loaded",
                  availableOperations: 3,
                });
              }

              const tools = await readTools(child);
              const names = tools.map(toolName).sort();
              if (mode === "codemode") {
                expect(names).toEqual(["execute", "instances", "search"]);
              } else {
                expect(names).toHaveLength(7);
                expect(names).toContain("feedback");
                expect(names).toContain("operation_chain");
                expect(names).toContain("artifacts_read");
                expect(names).toContain("instances");
              }
              for (const tool of tools) {
                expect(toolDescription(tool)).not.toContain("/api/open/auth/token");
              }

              const expectedValue = {
                data: { nodes: [{ id: 101 }], total: 1 },
                err: null,
              };
              const allBeforeSuccess = synthetic.allRequests.length;
              const apiBeforeSuccess = synthetic.apiRequests.length;
              const successResult =
                mode === "codemode"
                  ? await callTool(child, "execute", {
                      code: 'const result = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 1 } }); return result.data;',
                    })
                  : await callTool(child, requireToolName(tools, "GET /api/open/events"), {
                      instance: "ro",
                      query: { page: 1 },
                    });
              const successStructured = expectStructuredText(successResult);
              expect(successStructured["ok"]).toBe(true);
              expect(successStructured["value"]).toEqual(expectedValue);
              expect(successStructured["requestCount"]).toBe(1);
              expect(successStructured["httpAttempts"]).toBe(1);
              if (mode === "codemode") {
                expect(successStructured["instance"]).toBe("raw");
                expect(successStructured["mode"]).toBe("execute");
              } else {
                expect(successStructured["instance"]).toBe("ro");
                expect(successStructured["mode"]).toBe("tool");
              }
              expect(synthetic.allRequests.length).toBe(allBeforeSuccess + 1);
              expect(synthetic.apiRequests.length).toBe(apiBeforeSuccess + 1);

              const apiBeforeBusiness = synthetic.apiRequests.length;
              const businessResult =
                mode === "codemode"
                  ? await callTool(child, "execute", {
                      code: 'const result = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 500 } }); return result.data;',
                    })
                  : await callTool(child, requireToolName(tools, "GET /api/open/events"), {
                      instance: "ro",
                      query: { page: 500 },
                    });
              const businessDetail = expectToolError(businessResult, "business-error");
              expect(businessDetail["source"]).toBe("business");
              expect(businessDetail["dispatch"]).toBe("dispatched");
              expect(businessDetail["status"]).toBe(200);
              expect(synthetic.apiRequests.length).toBe(apiBeforeBusiness + 1);

              const allBeforeLocalCalls = synthetic.allRequests.length;
              const apiBeforeLocalCalls = synthetic.apiRequests.length;
              if (mode === "codemode") {
                const denied = await callTool(child, "execute", {
                  code: 'return await safeline.request({ method: "POST", path: "/api/open/site", body: { domain: "blocked.test" } });',
                });
                const deniedDetail = expectToolError(denied, "permission_denied");
                expect(deniedDetail["dispatch"]).toBe("not-dispatched");
                expect(synthetic.allRequests.length).toBe(allBeforeLocalCalls);

                const invalid = await callTool(child, "execute", {
                  code: 'return await safeline.request({ method: "GET", path: "/api/open/does_not_exist" });',
                });
                const invalidDetail = expectToolError(invalid, "operation_not_allowed");
                expect(invalidDetail["dispatch"]).toBe("not-dispatched");
                expect(synthetic.allRequests.length).toBe(allBeforeLocalCalls);

                const spoofed = await callTool(child, "execute", {
                  code: 'return await safeline.request({ method: "GET", path: "/api/open/events", headers: { "X-SLCE-API-TOKEN": "spoof" } });',
                });
                const spoofedDetail = expectToolError(spoofed, "forbidden_header");
                expect(spoofedDetail["dispatch"]).toBe("not-dispatched");
              } else {
                const denied = await callTool(
                  child,
                  requireToolName(tools, "POST /api/open/site"),
                  {
                    instance: "ro",
                    body: { domain: "blocked.test" },
                  },
                );
                const deniedDetail = expectToolError(denied, "permission_denied");
                expect(deniedDetail["dispatch"]).toBe("not-dispatched");
                expect(synthetic.allRequests.length).toBe(allBeforeLocalCalls);

                const invalidHeader = await callTool(
                  child,
                  requireToolName(tools, "GET /api/open/events"),
                  {
                    instance: "ro",
                    headers: { "x-undeclared": "1" },
                  },
                );
                const invalidHeaderDetail = expectToolError(invalidHeader, "invalid_header");
                expect(invalidHeaderDetail["dispatch"]).toBe("not-dispatched");
                expect(synthetic.allRequests.length).toBe(allBeforeLocalCalls);

                const unknown = await callTool(child, "safeline_get_open_auth_token_denied", {
                  instance: "ro",
                });
                const unknownDetail = expectToolError(unknown, "execution_failed");
                expect(unknownDetail["dispatch"]).toBe("not-dispatched");
              }
              expect(synthetic.allRequests.length).toBe(allBeforeLocalCalls);
              expect(synthetic.apiRequests.length).toBe(apiBeforeLocalCalls);
              expectSyntheticTraffic(synthetic, child);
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

describe("raw STDIO shutdown", () => {
  for (const mode of MODES) {
    describe(`${mode} mode`, () => {
      it(
        "exits cleanly on stdin EOF",
        async () => {
          const synthetic = await SyntheticSafeLineServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, synthetic, `${mode}-eof`);
            await initializeSession(child, "2025-11-25");
            child.closeStdin();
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

      for (const signal of ["SIGTERM", "SIGINT"] as const) {
        // Windows child.kill() terminates the process without POSIX signal delivery.
        it.skipIf(process.platform === "win32")(
          `exits cleanly on ${signal}`,
          async () => {
            const synthetic = await SyntheticSafeLineServer.start();
            let child: RawStdioServer | undefined;
            try {
              child = await startChild(mode, synthetic, `${mode}-${signal.toLowerCase()}`);
              await initializeSession(child, "2025-11-25");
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

describe("raw STDIO cancellation", () => {
  for (const mode of MODES) {
    it(
      `${mode} mode cancels an in-flight HTTP request without a response`,
      async () => {
        const synthetic = await SyntheticSafeLineServer.start();
        let child: RawStdioServer | undefined;
        try {
          child = await startChild(mode, synthetic, `${mode}-cancel`);
          await initializeSession(child, "2025-11-25");
          const tools = await readTools(child);
          const apiBefore = synthetic.apiRequests.length;

          let pending: PendingStdioRequest;
          if (mode === "codemode") {
            pending = child.startRequest(
              "tools/call",
              {
                name: "execute",
                arguments: {
                  code: 'return await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 999 } });',
                },
              },
              REQUEST_TIMEOUT_MS,
            );
          } else {
            pending = child.startRequest(
              "tools/call",
              {
                name: requireToolName(tools, "GET /api/open/events"),
                arguments: { instance: "ro", query: { page: 999 } },
              },
              REQUEST_TIMEOUT_MS,
            );
          }
          void pending.response.catch(() => undefined);

          const hanging = await synthetic.waitForApiRequest(
            (request) => request.path === "/api/open/events" && request.query["page"] === "999",
            10_000,
          );
          expect(synthetic.apiRequests.length).toBe(apiBefore + 1);

          await child.sendCancellation(pending.id, "raw stdio e2e cancellation");
          await synthetic.waitForApiAbort(hanging, 10_000);
          expect(synthetic.apiRequests.length).toBe(apiBefore + 1);

          child.closeStdin();
          const exit = await child.waitForExit(EXIT_TIMEOUT_MS);
          expect(exit.code).toBe(0);
          expect(exit.signal).toBeNull();
          expectNoResponseFor(child, pending.id);
          child.assertProtocolClean();
        } finally {
          await closeChildAndServer(child, synthetic);
        }
      },
      TEST_TIMEOUT_MS,
    );
  }
});
