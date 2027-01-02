import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { createEphemeralSelfSignedCert, startMockSshBastion } from "../transport/helpers.js";
import { createIsolatedChildEnv } from "./helpers/raw-stdio.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");

const MOCK_SWAGGER = {
  swagger: "2.0",
  info: { title: "SafeLine WAF Mock", version: "9.4.7" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "List attack events",
        parameters: [{ in: "query", name: "page", type: "integer" }],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/site": {
      get: {
        summary: "List sites",
        responses: { 200: { description: "OK" } },
      },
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
    },
    "/open/auth/token": {
      get: {
        summary: "Get token (must be denied)",
        responses: { 200: { description: "OK" } },
      },
    },
  },
};

function startMockSafeLineHttp() {
  const seenTokens: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/swagger/doc.json") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.url === "/swagger/index.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<script>window.ui = SwaggerUIBundle({ url: "./custom-doc.json" });</script>');
      return;
    }
    if (req.url === "/swagger/custom-doc.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(MOCK_SWAGGER));
      return;
    }
    seenTokens.push(String(req.headers["x-slce-api-token"] ?? ""));
    if (req.url?.startsWith("/api/open/events")) {
      const payload = JSON.stringify({ data: { nodes: [{ id: 101 }], total: 1 }, err: null });
      const acceptsGzip = String(req.headers["accept-encoding"] ?? "").includes("gzip");
      if (acceptsGzip) {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
        res.end(gzipSync(payload));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ err: "not_found" }));
  });

  return new Promise<{
    readonly port: number;
    readonly seenTokens: readonly string[];
    readonly close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr !== "object" || addr === null) {
        reject(new Error("Missing port"));
        return;
      }
      resolve({
        port: addr.port,
        seenTokens,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function startMockSafeLineHttps() {
  const certPair = createEphemeralSelfSignedCert("127.0.0.1");
  const seenTokens: string[] = [];
  const server = https.createServer(certPair, (req, res) => {
    if (req.url === "/swagger/doc.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(MOCK_SWAGGER));
      return;
    }
    seenTokens.push(String(req.headers["x-slce-api-token"] ?? ""));
    if (req.url === "/api/open/site" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: 1, domain: "hk.example.com" }], err: null }));
      return;
    }
    if (req.url === "/api/open/site" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { domain: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { created: body.domain }, msg: "ok", err: null }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise<{
    readonly port: number;
    readonly seenTokens: readonly string[];
    readonly close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr !== "object" || addr === null) {
        reject(new Error("Missing port"));
        return;
      }
      resolve({
        port: addr.port,
        seenTokens,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe("MCP STDIO end-to-end", () => {
  it("handles --version, --help, and invalid CLI config cleanly", () => {
    const version = execFileSync(process.execPath, [CLI_ENTRY, "--version"], {
      encoding: "utf8",
    }).trim();
    expect(version).toBe("1.3.1");

    const help = execFileSync(process.execPath, [CLI_ENTRY, "--help"], {
      encoding: "utf8",
    });
    expect(help).toContain("safeline-mcp");

    expect(() =>
      execFileSync(process.execPath, [CLI_ENTRY, "--url", "https://waf.example.com"], {
        env: { PATH: process.env["PATH"] ?? "" },
        encoding: "utf8",
        stdio: "pipe",
      }),
    ).toThrow();
  });

  it.each(["legacy", "auto"] as const)(
    "connects via STDIO across loopback HTTP and SSH+HTTPS (%s)",
    async (negotiation) => {
      const localSrv = await startMockSafeLineHttp();
      const hkSrv = await startMockSafeLineHttps();
      const bastion = await startMockSshBastion("wafadmin");
      const isolated = await createIsolatedChildEnv("sdk-client-multi-instance");

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          CLI_ENTRY,
          "--instance",
          JSON.stringify({
            name: "local",
            url: `http://127.0.0.1:${localSrv.port}`,
            tokenEnv: "LOCAL_TOKEN",
            permission: "readonly",
          }),
          "--instance",
          JSON.stringify({
            name: "hk",
            url: `https://127.0.0.1:${hkSrv.port}`,
            tokenEnv: "HK_TOKEN",
            permission: "full",
            ssh: `wafadmin@127.0.0.1:${bastion.port}`,
            sshKey: bastion.clientPrivateKeyPath,
            sshFingerprint: bastion.hostFingerprint,
            insecure: true,
          }),
        ],
        env: {
          ...isolated.env,
          LOCAL_TOKEN: "local-secret-token-111",
          HK_TOKEN: "hk-secret-token-222",
        },
        stderr: "pipe",
        cwd: isolated.homeDir,
      });

      const stderrChunks: string[] = [];
      transport.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk.toString("utf8"));
      });

      const client = new Client(
        { name: "e2e-stdio-client", version: "1.0.0" },
        negotiation === "auto" ? { versionNegotiation: { mode: "auto" } } : {},
      );

      try {
        await client.connect(transport);
        expect(client.getNegotiatedProtocolVersion()).toBe(
          negotiation === "auto" ? "2026-07-28" : "2025-11-25",
        );

        const toolsList = await client.listTools();
        expect(toolsList.tools.map((t) => t.name).sort()).toEqual([
          "execute",
          "instances",
          "search",
        ]);
        const search = toolsList.tools.find((tool) => tool.name === "search")?.description;
        const execute = toolsList.tools.find((tool) => tool.name === "execute")?.description;
        expect(search).toContain("safeline.find(");
        expect(search).toContain("safeline.example(");
        expect(execute).toContain("safeline.capabilities()");
        expect(execute).toContain("safeline.sites.list()");
        expect(execute).toContain("safeline.events.list(");
        expect(execute).toContain("safeline.paginate(");
        expect(execute).toContain("Promise<ReadResult>");
        expect(execute).toContain("'unrecognized'");

        const instancesResult = await client.callTool({ name: "instances", arguments: {} });
        expect(instancesResult.structuredContent).toEqual({
          instances: [
            {
              name: "local",
              status: "ready",
              permission: "readonly",
              docsStatus: "loaded",
              availableOperations: 2,
            },
            {
              name: "hk",
              status: "ready",
              permission: "full",
              docsStatus: "loaded",
              availableOperations: 3,
            },
          ],
        });

        const localSearch = await client.callTool({
          name: "search",
          arguments: {
            instance: "local",
            code: `
            const cat = await safeline.catalog();
            const op = await safeline.operation("GET", "/api/open/events");
            const s = await safeline.schema();
            return {
              catalogPaths: cat.operations.map(o => o.method + ' ' + o.path),
              hasEventOp: op !== null && op.parameters.length === 1,
              schemaPaths: s.operations.map(o => o.method + ' ' + o.path),
            };
          `,
          },
        });
        expect(localSearch.structuredContent).toMatchObject({
          ok: true,
          value: {
            catalogPaths: ["GET /api/open/events", "GET /api/open/site"],
            hasEventOp: true,
            schemaPaths: ["GET /api/open/events", "GET /api/open/site"],
          },
        });

        // Spoofing X-SLCE-API-TOKEN inside execute is rejected by RequestGuard
        const spoofedHeader = await client.callTool({
          name: "execute",
          arguments: {
            instance: "local",
            code: `return await safeline.request({ method: "GET", path: "/api/open/events", headers: { "X-SLCE-API-TOKEN": "spoof" } });`,
          },
        });
        expect(spoofedHeader.isError).toBe(true);
        expect(localSrv.seenTokens).not.toContain("spoof");

        // Readonly instance allows GET events and injects real host token
        const localExec = await client.callTool({
          name: "execute",
          arguments: {
            instance: "local",
            code: `
            const events = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 1 } });
            return events.data;
          `,
          },
        });
        expect(localExec.isError).not.toBe(true);
        expect(localExec.structuredContent).toMatchObject({
          ok: true,
          value: { data: { nodes: [{ id: 101 }], total: 1 }, err: null },
        });
        expect(localSrv.seenTokens).toContain("local-secret-token-111");

        const localWriteBlocked = await client.callTool({
          name: "execute",
          arguments: {
            instance: "local",
            code: `return await safeline.request({ method: "POST", path: "/api/open/site", body: { domain: "evil.test" } });`,
          },
        });
        expect(localWriteBlocked.isError).toBe(true);

        // Full instance over SSH + HTTPS executes Promise.all read+write and still denies /api/open/auth/token
        const hkExec = await client.callTool({
          name: "execute",
          arguments: {
            instance: "hk",
            code: `
            const [sites, created] = await Promise.all([
              safeline.request({ method: "GET", path: "/api/open/site" }),
              safeline.request({ method: "POST", path: "/api/open/site", body: { domain: "new.hk.test" } }),
            ]);
            return { sites: sites.data, created: created.data };
          `,
          },
        });
        expect(hkExec.isError).not.toBe(true);
        expect(hkExec.structuredContent).toMatchObject({
          ok: true,
          value: {
            sites: { data: [{ id: 1, domain: "hk.example.com" }], err: null },
            created: { data: { created: "new.hk.test" }, msg: "ok", err: null },
          },
        });
        expect(hkSrv.seenTokens).toContain("hk-secret-token-222");

        const tokenDenied = await client.callTool({
          name: "execute",
          arguments: {
            instance: "hk",
            code: `return await safeline.request({ method: "GET", path: "/api/open/auth/token" });`,
          },
        });
        expect(tokenDenied.isError).toBe(true);

        // Warnings go to stderr only, never polluting stdout JSON-RPC
        expect(stderrChunks.join("")).toContain("--insecure");
      } finally {
        await client.close();
        await bastion.close();
        await localSrv.close();
        await hkSrv.close();
        await isolated.cleanup();
      }
    },
  );

  it.each(["legacy", "auto"] as const)(
    "serves conventional tools over STDIO (%s)",
    async (negotiation) => {
      const localSrv = await startMockSafeLineHttp();
      const isolated = await createIsolatedChildEnv("sdk-client-conventional");
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          CLI_ENTRY,
          "--codemode=false",
          "--url",
          `http://127.0.0.1:${localSrv.port}`,
          "--name",
          "local",
          "--permission",
          "readonly",
        ],
        env: {
          ...isolated.env,
          SAFELINE_TOKEN: "local-fdpan-hrevx-927",
        },
        stderr: "pipe",
        cwd: isolated.homeDir,
      });
      const client = new Client(
        { name: "e2e-conventional-client", version: "1.0.0" },
        negotiation === "auto" ? { versionNegotiation: { mode: "auto" } } : {},
      );

      try {
        await client.connect(transport);
        expect(client.getNegotiatedProtocolVersion()).toBe(
          negotiation === "auto" ? "2026-07-28" : "2025-11-25",
        );
        const list = await client.listTools();
        expect(list.tools.map((tool) => tool.name)).not.toContain("search");
        expect(list.tools.map((tool) => tool.name)).not.toContain("execute");
        expect(list.tools).toHaveLength(6);
        expect(list.tools.map((tool) => tool.name)).toContain("feedback");
        expect(list.tools.map((tool) => tool.name)).toContain("artifacts_read");

        const eventsTool = list.tools.find((tool) =>
          tool.description?.includes("GET /api/open/events"),
        );
        expect(eventsTool).toBeDefined();
        const result = await client.callTool({
          name: eventsTool?.name ?? "",
          arguments: { query: { page: 1 } },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          instance: "local",
          mode: "tool",
          ok: true,
          requestCount: 1,
        });
        expect(localSrv.seenTokens).toEqual(["local-fdpan-hrevx-927"]);
      } finally {
        await client.close();
        await localSrv.close();
        await isolated.cleanup();
      }
    },
  );
});
