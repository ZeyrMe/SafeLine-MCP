import { execFile } from "node:child_process";
import http from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { createIsolatedChildEnv } from "./helpers/raw-stdio.js";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");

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

describe("local diagnostics JSONL", () => {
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
