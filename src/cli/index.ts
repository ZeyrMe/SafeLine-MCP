#!/usr/bin/env node

import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { InstanceManager } from "../instances/manager.js";
import { formatSafeError } from "../security/redact.js";
import { createSafeLineMcpServer } from "../server/mcp-server.js";
import type { CliConfig } from "../types/contracts.js";
import { CliExitError, parseCliArgs } from "./config.js";
import { PACKAGE_VERSION } from "../version.js";

export function getPackageVersion(): string {
  return PACKAGE_VERSION;
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  let config: CliConfig;
  try {
    config = parseCliArgs(argv, process.env);
  } catch (error) {
    if (error instanceof CliExitError) {
      process.exitCode = error.exitCode;
      return;
    }
    process.stderr.write(`Error: ${formatSafeError(error)}\n`);
    process.exitCode = 1;
    return;
  }

  for (const warning of config.warnings) {
    process.stderr.write(`Warning: ${warning}\n`);
  }

  const manager = new InstanceManager(config.instances);
  let server: ReturnType<typeof createSafeLineMcpServer> | undefined;
  const transport = new StdioServerTransport();

  const shutdownController = new AbortController();
  let shuttingDown = false;
  let resolveDone: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    shutdownController.abort(new Error("Shutting down"));
    if (server !== undefined) {
      try {
        await server.close();
      } catch {
        // Best-effort MCP transport close during shutdown.
      }
    }
    try {
      await manager.close();
    } catch {
      // Best-effort client/tunnel cleanup during shutdown.
    }
    resolveDone?.();
  };

  const onSignal = (): void => {
    void shutdown();
  };
  const onStdinEnd = (): void => {
    void shutdown();
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.stdin.once("end", onStdinEnd);
  process.stdin.once("close", onStdinEnd);
  transport.onclose = () => {
    void shutdown();
  };

  try {
    await manager.initializeAll(shutdownController.signal);
    if (shuttingDown) {
      return;
    }
    server = createSafeLineMcpServer(manager, {
      version: PACKAGE_VERSION,
      codemode: config.codemode,
    });
    await server.connect(transport);
    await done;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.stdin.off("end", onStdinEnd);
    process.stdin.off("close", onStdinEnd);
    await shutdown();
  }
}

function isExecutedAsCli(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return false;
  }
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(entry);
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isExecutedAsCli()) {
  void runCli().catch((error: unknown) => {
    process.stderr.write(`Fatal error: ${formatSafeError(error)}\n`);
    process.exitCode = 1;
  });
}
