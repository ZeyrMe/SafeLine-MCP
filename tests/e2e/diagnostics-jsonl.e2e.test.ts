import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import {
  createIsolatedChildEnv,
  RawStdioServer,
  SyntheticSafeLineServer,
} from "./helpers/raw-stdio.js";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");
const MODERN_ENVELOPE = {
  _meta: {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "diagnostic-session", version: "1" },
  },
};
const UNKNOWN_TOOL = "safeline_private_canary_0123456789abcdef";
const SESSION_REQUESTS = {
  probe: ["none"],
  legacy: ["none", "tools/call"],
  modern: [
    "tools/list",
    "tools/call",
    "resources/list",
    "resources/templates/list",
    "resources/read",
  ],
} as const;

const SWAGGER = {
  swagger: "2.0",
  info: { title: "SafeLine WAF Mock", version: "9.4.7" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "List attack events",
        responses: { 200: { description: "OK" } },
      },
    },
  },
};

function startMockSafeLine(): Promise<number> {
  const server = http.createServer((req, res) => {
    if (req.url === "/swagger/doc.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(SWAGGER));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { events: [{ id: 1, src: "10.0.0.8" }] }, err: null }));
  });
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        reject(new Error("Missing port"));
        return;
      }
      resolve(address.port);
    });
  });
}

async function readEvents(logDir: string): Promise<Record<string, unknown>[]> {
  const events: Record<string, unknown>[] = [];
  for (const file of await readdir(logDir)) {
    if (!file.endsWith(".jsonl")) continue;
    const content = await readFile(path.join(logDir, file), "utf8");
    expect(content).not.toContain(UNKNOWN_TOOL);
    expect(content).not.toContain("safeline-resource://");
    events.push(
      ...content
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
  }
  return events;
}

describe("local diagnostics JSONL", () => {
  for (const conventional of [false, true]) {
    const mode = conventional ? "conventional" : "Code Mode";
    for (const opening of ["probe", "legacy", "modern"] as const) {
      for (const method of SESSION_REQUESTS[opening]) {
        it(`records only negotiated sessions (${mode}, ${opening}, ${method})`, async () => {
          const logRoot = await mkdtemp(path.join(homedir(), ".safeline-session-"));
          const logDir = path.join(logRoot, "logs");
          let upstream: SyntheticSafeLineServer | undefined;
          let child: RawStdioServer | undefined;
          try {
            upstream = await SyntheticSafeLineServer.start();
            child = await RawStdioServer.start({
              label: "diagnostic-session",
              args: [
                CLI_ENTRY,
                "--url",
                upstream.url,
                "--log=file",
                "--log-dir",
                logDir,
                ...(conventional ? ["--codemode=false"] : []),
              ],
            });
            const probes = method.startsWith("resources/") ? 0 : 2;
            for (let probe = 0; probe < probes; probe += 1) {
              const discovery = await child.request("server/discover", MODERN_ENVELOPE);
              expect(discovery.result).toMatchObject({ resultType: "complete" });
            }
            if (opening === "legacy") {
              const initialized = await child.request("initialize", {
                protocolVersion: "2025-11-25",
                capabilities: {},
                clientInfo: { name: "diagnostic-session", version: "1" },
              });
              expect(initialized.result).toMatchObject({ protocolVersion: "2025-11-25" });
              await child.notify("notifications/initialized");
            }
            if (method === "tools/call") {
              const response = await child.request(method, {
                ...(opening === "modern" ? MODERN_ENVELOPE : {}),
                name: conventional ? UNKNOWN_TOOL : "instances",
                arguments: {},
              });
              expect(response.error).toBeUndefined();
              if (conventional) expect(response.result).toMatchObject({ isError: true });
            } else if (method === "resources/read") {
              const response = await child.request(method, {
                ...MODERN_ENVELOPE,
                uri: `safeline-resource://${"a".repeat(48)}`,
              });
              expect(response.error).toMatchObject({
                code: -32602,
                data: { code: "resource_unavailable" },
              });
            } else if (method !== "none") {
              const listed = await child.request(method, MODERN_ENVELOPE);
              expect(listed.result).toMatchObject({ resultType: "complete" });
            }
            expect(upstream.apiRequests).toHaveLength(0);
            child.closeStdin();
            expect(await child.waitForExit()).toEqual({ code: 0, signal: null });
            child.assertProtocolClean();
            const events = await readEvents(logDir);
            expect(events.at(-1)?.["eventName"]).toBe("process.end");
            const sessions = events.filter((event) => event["eventName"] === "session.negotiated");
            expect(sessions).toHaveLength(opening === "probe" ? 0 : 1);
            if (opening !== "probe") {
              const started = events.find((event) => event["eventName"] === "process.start");
              expect(started?.["eventId"]).toBeTypeOf("string");
              expect(sessions[0]).toMatchObject({
                protocolRevision: opening === "legacy" ? "2025-11-25" : "2026-07-28",
                toolMode: conventional ? "conventional" : "codemode",
                parentId: started?.["eventId"],
              });
            }
            const starts = events.filter((event) => event["eventName"] === "call.start");
            const ends = events.filter((event) => event["eventName"] === "call.end");
            const call = method === "tools/call" || method === "resources/read";
            expect(starts).toHaveLength(call ? 1 : 0);
            expect(ends).toHaveLength(call ? 1 : 0);
            if (call) {
              const sessionId = sessions[0]?.["sessionId"];
              const callId = starts[0]?.["callId"];
              expect(sessionId).toBeTypeOf("string");
              expect(callId).toBeTypeOf("string");
              const tool =
                method === "resources/read"
                  ? "resources_read"
                  : conventional
                    ? "unknown"
                    : "instances";
              expect(starts[0]).toMatchObject({
                sessionId,
                tool,
                parentId: sessions[0]?.["eventId"],
              });
              expect(ends[0]).toMatchObject({
                sessionId,
                callId,
                tool,
                parentId: starts[0]?.["eventId"],
              });
              if (method === "resources/read") {
                expect(events.filter((event) => event["callId"] === callId)).toMatchObject([
                  { eventName: "call.start" },
                  {
                    eventName: "resource.activity",
                    sessionId,
                    parentId: starts[0]?.["eventId"],
                    action: "read",
                    outcome: "unavailable",
                  },
                  { eventName: "output.end", dropped: false },
                  { eventName: "call.end", outcome: "failure" },
                ]);
              }
            }
          } finally {
            try {
              await child?.stop();
            } finally {
              await upstream?.close();
              await rm(logRoot, { recursive: true, force: true, maxRetries: 3 });
            }
          }
        });
      }
    }

    for (const duringDiscovery of [false, true]) {
      for (const shutdown of ["eof", "SIGTERM"] as const) {
        it.skipIf(shutdown === "SIGTERM" && process.platform === "win32")(
          `drains ${duringDiscovery ? "discovery" : "active calls"} before process.end (${conventional ? "conventional" : "Code Mode"}, ${shutdown})`,
          async () => {
            const upstream = await SyntheticSafeLineServer.start();
            const logRoot = await mkdtemp(path.join(homedir(), ".safeline-shutdown-"));
            const logDir = path.join(logRoot, "logs");
            let child: RawStdioServer | undefined;
            try {
              if (duringDiscovery) upstream.holdSwaggerRequests();
              child = await RawStdioServer.start({
                label: "diagnostic-shutdown",
                args: [
                  CLI_ENTRY,
                  "--url",
                  upstream.url,
                  "--log=file",
                  "--log-dir",
                  logDir,
                  ...(conventional ? ["--codemode=false"] : []),
                ],
              });
              if (duringDiscovery) {
                await upstream.waitForSwaggerRequest(() => true);
              } else {
                await child.request("initialize", {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  clientInfo: { name: "diagnostic-shutdown", version: "1" },
                });
                await child.notify("notifications/initialized");
                const listed = await child.request("tools/list");
                const tools = (listed.result as { tools: { name: string; description: string }[] })
                  .tools;
                const tool = tools.find((entry) =>
                  entry.description.includes("GET /api/open/events"),
                );
                const pending = child.startRequest("tools/call", {
                  name: conventional ? tool?.name : "execute",
                  arguments: conventional
                    ? { query: { page: 999 } }
                    : {
                        code: 'return await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 999 } });',
                      },
                });
                void pending.response.catch(() => undefined);
                await upstream.waitForApiRequest((request) => request.query["page"] === "999");
              }
              if (shutdown === "eof") child.closeStdin();
              else expect(child.kill(shutdown)).toBe(true);
              expect(await child.waitForExit()).toEqual({ code: 0, signal: null });
              child.assertProtocolClean();
              const events = await readEvents(logDir);
              const names = events.map((event) => event["eventName"]);
              expect(names.at(-1)).toBe("process.end");
              expect(names.filter((name) => name === "process.end")).toHaveLength(1);
              if (duringDiscovery) {
                const ends = events.filter((event) => event["eventName"] === "discovery.end");
                expect(ends).toMatchObject([{ outcome: "cancelled" }]);
                expect(names.indexOf("discovery.end")).toBeLessThan(names.indexOf("process.end"));
              } else {
                expect(names).toContain("http.attempt.end");
                expect(names).toContain("operation.end");
                expect(names).toContain("call.end");
              }
            } finally {
              try {
                await child?.stop();
              } finally {
                await upstream.close();
                await rm(logRoot, { recursive: true, force: true });
              }
            }
          },
        );
      }
    }
  }

  it("writes correlated safe events and never writes secrets", async () => {
    const token = "sk-synthetic-e2e-observability-token";
    process.env["OBS_E2E_TOKEN"] = token;
    const port = await startMockSafeLine();
    const isolated = await createIsolatedChildEnv("observability-jsonl");
    const logRoot = await mkdtemp(path.join(homedir(), ".safeline-diag-"));
    const logDir = path.join(logRoot, "logs");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        CLI_ENTRY,
        "--log=file",
        "--log-dir",
        logDir,
        "--instance",
        JSON.stringify({
          name: "default",
          url: `http://127.0.0.1:${port}`,
          tokenEnv: "OBS_E2E_TOKEN",
          permission: "readonly",
        }),
      ],
      env: {
        ...isolated.env,
        OBS_E2E_TOKEN: token,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "observability-e2e", version: "1.0.0" });
    const lines: string[] = [];
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
        "execute",
        "instances",
        "search",
      ]);
      const result = await client.callTool({
        name: "execute",
        arguments: {
          code: 'const r = await safeline.request({ method: "GET", path: "/api/open/events" }); return r.data;',
        },
      });
      expect(result.isError).not.toBe(true);
      const text = JSON.stringify(result);
      expect(text).not.toContain(token);
      expect(text).toContain("10.0.0.8");
      await client.close();
      const files = await readdir(logDir);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const content = await readFile(path.join(logDir, file), "utf8");
        lines.push(...content.split("\n").filter((line) => line.length > 0));
      }
    } finally {
      await isolated.cleanup();
      await rm(logRoot, { recursive: true, force: true });
    }

    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const names = new Set(events.map((event) => event["eventName"]));
    expect(names.has("process.start")).toBe(true);
    expect(names.has("session.negotiated")).toBe(true);
    expect(names.has("call.start")).toBe(true);
    expect(names.has("operation.end")).toBe(true);
    expect(names.has("http.attempt.end")).toBe(true);
    expect(names.has("call.end")).toBe(true);
    // Canary scan: the configured secret and common credential shapes never hit disk.
    const joined = lines.join("\n");
    expect(joined).not.toContain(token);
    expect(joined).not.toContain("sk-synthetic");
    expect(joined).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/=-]+/);
    expect(joined).not.toContain("/api/open/events");
  });

  it("rejects --log-dir without --log=file", async () => {
    const isolated = await createIsolatedChildEnv("observability-invalid-log-dir");
    try {
      const { stderr } = await execFileAsync(
        process.execPath,
        [
          CLI_ENTRY,
          "--log=memory",
          "--log-dir",
          "/tmp/should-be-rejected",
          "--url",
          "http://127.0.0.1:1",
          "--token-env",
          "SAFELINE_TOKEN",
        ],
        { env: { ...isolated.env }, rejectValue: false } as never,
      ).catch((error: unknown) => {
        const failure = error as { stderr?: string };
        return { stderr: failure.stderr ?? "" };
      });
      expect(stderr).toContain("log-dir: requires --log=file");
    } finally {
      await isolated.cleanup();
    }
  });
});
