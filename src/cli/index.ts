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
import {
  recordProcessEnd,
  recordProcessStart,
  recordHostDiagnostic,
} from "../observability/context.js";
import { setupObservability } from "../observability/setup.js";
import { safeErrorText, redactValue } from "../security/redaction-policy.js";
import { createSafeLineMcpServer } from "../server/mcp-server.js";
import { ToolCallTracker } from "../server/tool-call-tracker.js";
import type { CliConfig } from "../types/contracts.js";
import { PACKAGE_VERSION, SDK_VERSION } from "../version.js";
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
    process.stderr.write(`Error: ${safeErrorText(error)}\n`);
    process.exitCode = 1;
    return;
  }

  for (const warning of config.warnings) {
    process.stderr.write(`Warning: ${warning}\n`);
  }

  const observability = await setupObservability(config.log);
  const processStartEventId = recordProcessStart(observability.recorder, {
    appVersion: PACKAGE_VERSION,
    nodeMajor: Number.parseInt(process.versions.node.split(".", 1)[0] ?? "0", 10),
    platform: process.platform,
    arch: process.arch,
    toolMode: config.codemode ? "codemode" : "conventional",
    instanceCount: config.instances.length,
    sdkVersion: SDK_VERSION,
  });
  if (config.warnings.length > 0)
    recordHostDiagnostic(observability.recorder, "startup.warning", "warn");

  const manager = new InstanceManager(config.instances, {
    recorder: observability.recorder,
    approval: config.approval,
  });
  const shutdownController = new AbortController();
  const calls = new ToolCallTracker();
  let handle: StdioServerHandle | undefined;
  let initialization: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let resolveDone: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const startupChunks: Buffer[] = [];
  let startupBytes = 0;
  let endReason: "eof" | "signal" | "close" | "error" | "complete" = "close";

  const shutdown = (): Promise<void> => {
    cleanup ??= (async () => {
      shutdownController.abort(new Error("Shutting down"));
      process.stdin.pause();
      startupChunks.length = 0;
      const results = await Promise.allSettled([handle?.close(), manager.close(), initialization]);
      await calls.close();
      if (results.some((result) => result.status === "rejected")) {
        process.stderr.write("[safeline-mcp] Shutdown failed\n");
        process.exitCode = 1;
      }
      // This is the last event, so it is recorded before the final drain and can
      // only state what was already true. Whether the drain succeeded is reported
      // on stderr below, never claimed here.
      recordProcessEnd(observability.recorder, {
        reason: endReason,
        sinkState: observability.sinkState(),
      });
      let flushTimedOut = false;
      try {
        await Promise.race([
          observability.close(),
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              flushTimedOut = true;
              resolve();
            }, 1_000);
            timer.unref?.();
          }),
        ]);
      } catch {
        flushTimedOut = true;
      }
      if (flushTimedOut) {
        process.stderr.write("[safeline-mcp] Diagnostic log flush timed out\n");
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
          message: safeErrorText(message.error.message, {
            context: "diagnostic",
            secrets: manager.secretRefs,
          }),
          ...(message.error.data === undefined
            ? {}
            : {
                data: redactValue(message.error.data, "business", {
                  secrets: manager.secretRefs,
                  transformText: (text) => safeErrorText(text, { context: "diagnostic" }),
                }),
              }),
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
    endReason = "signal";
    void shutdown();
  };
  const onStdinEnd = (): void => {
    endReason = "eof";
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
          eventReader: observability.reader,
          codemode: config.codemode,
          callTracker: calls,
          ...(processStartEventId === undefined ? {} : { processStartEventId }),
        });
      },
      {
        transport: new ProcessStdioTransport(),
        // Protocol/transport errors can contain raw caller input. Keep diagnostics fixed.
        onerror: () => {
          recordHostDiagnostic(observability.recorder, "transport.warning", "warn");
          process.stderr.write("[safeline-mcp] MCP transport error\n");
        },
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
    process.stderr.write(`Fatal error: ${safeErrorText(error)}\n`);
    process.exitCode = 1;
  });
}
