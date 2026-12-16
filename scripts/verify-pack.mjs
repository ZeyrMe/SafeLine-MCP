import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const rootDir = process.cwd();
const mockToken = "pack-verify-token";
const packageJson = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
const packageNameParts = String(packageJson.name).split("/").filter(Boolean);
if (process.argv.length > 3) {
  throw new Error("Usage: corepack pnpm run verify:pack [tarball.tgz]");
}
const suppliedTarball = process.argv[2];
const pnpmEntry = process.env.npm_execpath;
if (!pnpmEntry) {
  throw new Error("Run the pack verifier through corepack pnpm run verify:pack");
}
const npmEntry = path.resolve(
  path.dirname(process.execPath),
  process.platform === "win32"
    ? "node_modules/npm/bin/npm-cli.js"
    : "../lib/node_modules/npm/bin/npm-cli.js",
);
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "safeline-mcp-pack-"));

function run(cmd, args, cwd) {
  // Windows .cmd shims cannot be launched with execFileSync. Invoke the CLI directly.
  if (cmd === "pnpm") {
    cmd = pnpmEntry;
    if (/\.[cm]?js$/i.test(cmd)) {
      args = [cmd, ...args];
      cmd = process.execPath;
    }
  } else if (cmd === "npm" && process.platform === "win32") {
    args = [npmEntry, ...args];
    cmd = process.execPath;
  }
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function startMinimalSwaggerServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/swagger/doc.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            swagger: "2.0",
            basePath: "/api",
            paths: {
              "/open/events": {
                get: { summary: "List events", responses: { 200: { description: "OK" } } },
              },
            },
          }),
        );
        return;
      }
      if (req.url === "/api/open/events") {
        if (req.headers["x-slce-api-token"] !== mockToken) {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { total: 1 }, err: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        reject(new Error("Failed to bind mock HTTP server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function verifyMcpStdioHandshake(binPath, mockUrl, conventional = false, modern = false) {
  const args = [binPath, "--url", mockUrl];
  if (conventional) args.push("--codemode=false");
  const child = spawn(process.execPath, args, {
    cwd: tempRoot,
    env: {
      HOME: tempRoot,
      ...(process.platform === "win32" ? { USERPROFILE: tempRoot } : {}),
      PATH: path.dirname(process.execPath),
      SAFELINE_TOKEN: mockToken,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuffer = "";
  let stderrBuffer = "";
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderrBuffer += chunk.toString("utf8");
  });

  const send = (message) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const envelope = modern
    ? {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "pack-verifier", version: "1.0.0" },
        },
      }
    : {};

  const waitForId = (targetId) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(
          new Error(`Timeout waiting for MCP response id=${targetId}. stderr=${stderrBuffer}`),
        );
      }, 15_000);

      const onData = () => {
        const lines = stdoutBuffer.split("\n").slice(0, -1);
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
            if (parsed.jsonrpc !== "2.0") throw new Error("Expected a JSON-RPC 2.0 frame");
          } catch (error) {
            clearTimeout(deadline);
            reject(new Error(`Non-JSON-RPC line on stdout: ${trimmed} (${String(error)})`));
            return;
          }
          if (parsed.id === targetId) {
            clearTimeout(deadline);
            child.stdout.off("data", onData);
            resolve(parsed);
            return;
          }
        }
      };

      child.stdout.on("data", onData);
      child.once("exit", (code) => {
        clearTimeout(deadline);
        reject(new Error(`CLI exited early with code ${String(code)}: ${stderrBuffer}`));
      });
      onData();
    });

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: modern ? "server/discover" : "initialize",
      params: modern
        ? envelope
        : {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "pack-verifier", version: "1.0.0" },
          },
    });
    const initResp = await waitForId(1);
    const serverInfo = modern
      ? initResp.result?._meta?.["io.modelcontextprotocol/serverInfo"]
      : initResp.result?.serverInfo;
    if (
      !serverInfo?.name ||
      (modern && !initResp.result.supportedVersions?.includes("2026-07-28"))
    ) {
      throw new Error(`Invalid opening response: ${JSON.stringify(initResp)}`);
    }

    if (!modern) send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: envelope });
    const listResp = await waitForId(2);
    const tools = listResp.result?.tools ?? [];
    const toolNames = tools.map((t) => t.name).sort();
    const operation = tools.find((tool) => tool.description?.includes("GET /api/open/events"));
    if (
      conventional
        ? tools.length !== 5 ||
          !toolNames.includes("instances") ||
          !toolNames.includes("artifacts_read") ||
          !toolNames.includes("operation_chain") ||
          !toolNames.includes("feedback") ||
          !operation
        : JSON.stringify(toolNames) !== JSON.stringify(["execute", "instances", "search"])
    ) {
      throw new Error(`Unexpected tools/list result: ${JSON.stringify(toolNames)}`);
    }

    const call = async (id, name, args) => {
      send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { ...envelope, name, arguments: args },
      });
      const response = await waitForId(id);
      if (
        response.error ||
        response.result?.isError ||
        response.result?.structuredContent?.ok !== true
      ) {
        throw new Error(`Packed tool call failed: ${JSON.stringify(response)}`);
      }
      if (
        (modern && response.result.resultType !== "complete") ||
        response.result.content?.length !== 1 ||
        !isDeepStrictEqual(
          JSON.parse(response.result.content[0].text),
          response.result.structuredContent,
        )
      ) {
        throw new Error("Packed tool result changed its text/structured content contract");
      }
      return response.result.structuredContent;
    };
    if (conventional) {
      const result = await call(3, operation.name, {});
      if (result.requestCount !== 1) throw new Error("Packed conventional tool did not execute");
    } else {
      const search = await call(3, "search", {
        code: "return (await safeline.catalog()).operations.map(o => o.method + ' ' + o.path);",
      });
      if (JSON.stringify(search.value) !== JSON.stringify(["GET /api/open/events"])) {
        throw new Error("Packed QuickJS search returned the wrong catalog");
      }
      const execute = await call(4, "execute", {
        code: "return (await safeline.request({ method: 'GET', path: '/api/open/events' })).data.data.total;",
      });
      if (execute.value !== 1)
        throw new Error("Packed QuickJS execute returned the wrong response");
    }
    const recent = await call(
      5,
      conventional ? "operation_chain" : "execute",
      conventional ? { action: "list" } : { code: "return await chain.list({});" },
    );
    const callId = recent.value?.items?.[0]?.callId;
    if (typeof callId !== "string")
      throw new Error("Packed chain list did not locate business call");
    const detail = await call(
      6,
      conventional ? "operation_chain" : "execute",
      conventional
        ? { action: "read", callId }
        : { code: `return await chain.read({callId:${JSON.stringify(callId)}});` },
    );
    if (
      detail.value?.observedCounts?.operations !== 1 ||
      detail.value?.observedCounts?.httpAttempts !== 1 ||
      detail.value?.items?.[0]?.serviceOutcome !== "success"
    )
      throw new Error("Packed chain detail changed observed facts");
    const feedback = await call(
      7,
      conventional ? "feedback" : "execute",
      conventional
        ? { kind: "enhancement" }
        : { code: "return await feedback.draft({kind:'enhancement'});" },
    );
    if (
      feedback.value?.kind !== "enhancement" ||
      feedback.value?.diagnostics?.status !== "not_requested" ||
      !feedback.value?.draft?.title ||
      !feedback.value?.draft?.body ||
      feedback.value?.issueUrl !== "https://github.com/ZeyrMe/SafeLine-MCP/issues/new"
    )
      throw new Error("Packed feedback draft changed its local output contract");
  } finally {
    child.stdin.end();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Packed CLI did not shut down after STDIO EOF"));
      }, 3_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Packed CLI exited with code ${String(code)}: ${stderrBuffer}`));
      });
    });
  }
  // Include shutdown output: diagnostics after the last response still violate STDIO.
  if (stdoutBuffer.includes(mockToken) || stderrBuffer.includes(mockToken)) {
    throw new Error("Packed CLI leaked its synthetic host token");
  }
  for (const line of stdoutBuffer.split("\n")) {
    if (line.trim().length === 0) continue;
    if (JSON.parse(line).jsonrpc !== "2.0") {
      throw new Error("Non-JSON-RPC output during packed CLI shutdown");
    }
  }
}

try {
  const packDir = path.join(tempRoot, "pack");
  const installDir = path.join(tempRoot, "install");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(installDir, { recursive: true });

  const packOutput =
    suppliedTarball ??
    run("pnpm", ["pack", "--pack-destination", packDir], rootDir).trim().split(/\r?\n/).at(-1);
  if (!packOutput) {
    throw new Error("pnpm pack did not output tarball path");
  }
  const tarballPath = path.isAbsolute(packOutput) ? packOutput : path.resolve(rootDir, packOutput);
  const sha256 = createHash("sha256").update(readFileSync(tarballPath)).digest("hex");

  const tarListing = run("tar", ["-tzf", tarballPath], rootDir).split(/\r?\n/).filter(Boolean);
  const requiredEntries = [
    "package/package.json",
    "package/dist/cli/index.js",
    "package/LICENSE",
    "package/NOTICE",
    "package/README.md",
    "package/README.zh-CN.md",
    "package/SECURITY.md",
    "package/CHANGELOG.md",
  ];
  for (const required of requiredEntries) {
    if (!tarListing.includes(required)) {
      throw new Error(`Tarball missing required file: ${required}`);
    }
  }
  for (const entry of tarListing) {
    if (
      /swagger.*\.json$/i.test(entry) ||
      /pasted-text/i.test(entry) ||
      /(^|\/)\.env/i.test(entry) ||
      /^package\/(src|tests)\//.test(entry) ||
      /\.(pem|key)$/i.test(entry)
    ) {
      throw new Error(`Forbidden file found in tarball: ${entry}`);
    }
  }

  const packedPackage = JSON.parse(
    run("tar", ["-xOf", tarballPath, "package/package.json"], rootDir),
  );
  if (packedPackage.name !== packageJson.name || packedPackage.version !== packageJson.version) {
    throw new Error("Tarball package name/version does not match package.json");
  }

  run("npm", ["init", "-y"], installDir);
  run(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts=false", tarballPath],
    installDir,
  );

  const installedBin = path.join(
    installDir,
    "node_modules",
    ...packageNameParts,
    "dist",
    "cli",
    "index.js",
  );
  const binContent = readFileSync(installedBin, "utf8");
  if (!binContent.startsWith("#!/usr/bin/env node\n")) {
    throw new Error("Installed CLI entrypoint is missing LF shebang #!/usr/bin/env node");
  }
  if (process.platform !== "win32") {
    const mode = statSync(installedBin).mode & 0o777;
    if ((mode & 0o111) === 0) {
      throw new Error(`Installed CLI entrypoint is not executable (mode=${mode.toString(8)})`);
    }
  }

  const versionOut = run(process.execPath, [installedBin, "--version"], installDir).trim();
  if (versionOut !== packageJson.version) {
    throw new Error(`Unexpected --version output: ${versionOut}`);
  }

  const mockServer = await startMinimalSwaggerServer();
  try {
    await verifyMcpStdioHandshake(installedBin, mockServer.url);
    await verifyMcpStdioHandshake(installedBin, mockServer.url, true);
    await verifyMcpStdioHandshake(installedBin, mockServer.url, false, true);
    await verifyMcpStdioHandshake(installedBin, mockServer.url, true, true);
  } finally {
    await mockServer.close();
  }

  if (createHash("sha256").update(readFileSync(tarballPath)).digest("hex") !== sha256) {
    throw new Error("Tarball changed during package verification");
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        tarball: path.basename(tarballPath),
        sha256,
        fileCount: tarListing.length,
        tarballBytes: statSync(tarballPath).size,
        version: versionOut,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
