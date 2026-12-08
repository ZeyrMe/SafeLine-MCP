import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const rootDir = process.cwd();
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
  } else if (cmd === "npm") {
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

async function verifyMcpStdioHandshake(binPath, mockUrl) {
  const child = spawn(process.execPath, [binPath, "--url", mockUrl], {
    env: { ...process.env, SAFELINE_TOKEN: "pack-verify-token" },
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

  const waitForId = (targetId) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(
          new Error(`Timeout waiting for MCP response id=${targetId}. stderr=${stderrBuffer}`),
        );
      }, 15_000);

      const onData = () => {
        const lines = stdoutBuffer.split("\n");
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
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
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "pack-verifier", version: "1.0.0" },
      },
    });
    const initResp = await waitForId(1);
    if (!initResp.result?.serverInfo?.name) {
      throw new Error(`Invalid initialize response: ${JSON.stringify(initResp)}`);
    }

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listResp = await waitForId(2);
    const toolNames = (listResp.result?.tools ?? []).map((t) => t.name).sort();
    if (JSON.stringify(toolNames) !== JSON.stringify(["execute", "instances", "search"])) {
      throw new Error(`Unexpected tools/list result: ${JSON.stringify(toolNames)}`);
    }
  } finally {
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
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
  } finally {
    await mockServer.close();
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        tarball: path.basename(tarballPath),
        sha256,
        fileCount: tarListing.length,
        version: versionOut,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
