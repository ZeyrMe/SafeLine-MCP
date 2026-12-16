#!/usr/bin/env node

import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  isJSONRPCErrorResponse,
  type JSONRPCMessage,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from "@modelcontextprotocol/server";
import {
  type StdioServerHandle,
  StdioServerTransport,
  serveStdio,
} from "@modelcontextprotocol/server/stdio";
import { InstanceManager } from "../instances/manager.js";
import { formatSafeError, redactSecretsInValue } from "../security/redact.js";
import { createSafeLineMcpServer } from "../server/mcp-server.js";
import type { CliConfig } from "../types/contracts.js";
import { PACKAGE_VERSION } from "../version.js";
import { CliExitError, parseCliArgs } from "./config.js";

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
  const shutdownController = new AbortController();
  let handle: StdioServerHandle | undefined;
  let initialization: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let resolveDone: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const startupChunks: Buffer[] = [];
  let startupBytes = 0;

  const shutdown = (): Promise<void> => {
    cleanup ??= (async () => {
      shutdownController.abort(new Error("Shutting down"));
      process.stdin.pause();
      startupChunks.length = 0;
      // The manager also aborts sockets while discovery or handlers are unwinding.
      const results = await Promise.allSettled([handle?.close(), manager.close(), initialization]);
      if (results.some((result) => result.status === "rejected")) {
        process.stderr.write("[safeline-mcp] Shutdown failed\n");
        process.exitCode = 1;
      }
      resolveDone?.();
    })();
    return cleanup;
  };

  // serveStdio owns onclose. Observe the public transport close method instead:
  // closing a disposable probe's channel never closes this process-owned wire.
  class ProcessStdioTransport extends StdioServerTransport {
    override send(message: JSONRPCMessage): Promise<void> {
      if (!isJSONRPCErrorResponse(message)) return super.send(message);
      // Entry-generated negotiation errors never pass through the SDK Server.
      return super.send({
        ...message,
        error: {
          ...message.error,
          message: formatSafeError(message.error.message, manager.secrets),
          ...(message.error.data === undefined
            ? {}
            : { data: redactSecretsInValue(message.error.data, manager.secrets, formatSafeError) }),
        },
      });
    }

    override async close(): Promise<void> {
      try {
        await super.close();
      } finally {
        void shutdown();
      }
    }
  }

  const onSignal = (): void => {
    void shutdown();
  };
  const onStdinEnd = (): void => {
    void shutdown();
  };
  // Do not let a slow discovery turn serveStdio's opening queue into a second
  // unbounded request buffer. Stage opaque bytes only; the SDK still owns framing.
  const onStartupData = (chunk: Buffer): void => {
    startupBytes += chunk.byteLength;
    if (startupBytes > STDIO_DEFAULT_MAX_BUFFER_SIZE) {
      process.stderr.write("[safeline-mcp] Startup input limit exceeded\n");
      process.exitCode = 1;
      void shutdown();
      return;
    }
    startupChunks.push(chunk);
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.stdin.once("end", onStdinEnd);
  process.stdin.once("close", onStdinEnd);
  process.stdin.on("data", onStartupData);
  try {
    initialization = manager.initializeAll(shutdownController.signal);
    await initialization;
    process.stdin.pause();
    process.stdin.off("data", onStartupData);
    if (shutdownController.signal.aborted) return;
    for (let index = startupChunks.length - 1; index >= 0; index -= 1) {
      const chunk = startupChunks[index];
      if (chunk !== undefined) process.stdin.unshift(chunk);
    }
    startupChunks.length = 0;
    handle = serveStdio(
      () => {
        return createSafeLineMcpServer(manager, {
          version: PACKAGE_VERSION,
          codemode: config.codemode,
        });
      },
      {
        transport: new ProcessStdioTransport(),
        // Protocol/transport errors can contain raw caller input. Keep diagnostics fixed.
        onerror: () => process.stderr.write("[safeline-mcp] MCP transport error\n"),
      },
    );
    process.stdin.resume();
    await done;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.stdin.off("end", onStdinEnd);
    process.stdin.off("close", onStdinEnd);
    process.stdin.off("data", onStartupData);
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
