import { Buffer } from "node:buffer";
import {
  CodemodeSandbox,
  renderDeclarations,
  type CodemodeExecuteOptions,
  type CodemodeOutputItem,
  type CodemodeResult,
  type CodemodeTool,
} from "@earendil-works/pi-codemode";
import type { SanitizedSchemaDocument } from "../types/contracts.js";
import { type FormattedOutput, formatAndTruncateOutput } from "./output.js";

const SANDBOX_TIMEOUT_MS = 60_000;
const SANDBOX_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
export const MAX_CODE_BYTES = 64 * 1024;
const MAX_EXECUTE_REQUESTS = 50;
const MAX_EXECUTE_CONCURRENCY = 4;
const MAX_GLOBAL_WORKERS = 4;
const MAX_CUMULATIVE_RESPONSE_BYTES = 16 * 1024 * 1024;

const SEARCH_GLOBAL_NAME = "safeline.schema";
const EXECUTE_GLOBAL_NAME = "safeline.request";
const SEARCH_SIGNATURE = "(): Promise<unknown>";
const EXECUTE_SIGNATURE =
  "(request: { method: string; path: string; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> }): Promise<{ data: unknown }>";

export class WorkerPool {
  readonly #maxWorkers: number;
  #active = 0;

  constructor(maxWorkers: number = MAX_GLOBAL_WORKERS) {
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1) {
      throw new Error("WorkerPool size must be a positive integer");
    }
    this.#maxWorkers = maxWorkers;
  }

  acquire(): () => void {
    if (this.#active >= this.#maxWorkers) {
      throw new Error(
        `Worker pool exhausted: ${this.#active} of ${this.#maxWorkers} workers are active`,
      );
    }

    this.#active += 1;
    let released = false;

    return () => {
      if (released) {
        return;
      }
      released = true;
      this.#active = Math.max(0, this.#active - 1);
    };
  }

  get activeCount(): number {
    return this.#active;
  }
}

const globalWorkerPool = new WorkerPool(MAX_GLOBAL_WORKERS);

interface ExecuteRequestResponse {
  readonly data: unknown;
  readonly rawBytes?: number;
}

export interface RunSearchSandboxOptions {
  readonly instanceName: string;
  readonly schemaDocument: SanitizedSchemaDocument;
  readonly code: string;
  readonly truncate?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly workerPool?: WorkerPool;
  readonly secrets?: readonly string[];
}

export interface RunExecuteSandboxOptions {
  readonly instanceName: string;
  readonly code: string;
  readonly executeRequest: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<ExecuteRequestResponse>;
  readonly truncate?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly workerPool?: WorkerPool;
  readonly maxRequests?: number;
  readonly maxConcurrency?: number;
  readonly maxCumulativeBytes?: number;
  readonly secrets?: readonly string[];
}

interface RequestState {
  count: number;
  inFlight: number;
  cumulativeBytes: number;
  budgetExceeded: boolean;
  finished: boolean;
}

export async function runSearchSandbox(options: RunSearchSandboxOptions): Promise<FormattedOutput> {
  assertCodeSize(options.code);

  const pool = options.workerPool ?? globalWorkerPool;
  let sandbox: CodemodeSandbox | undefined;

  try {
    sandbox = createSandbox(pool, options.timeoutMs, [createSearchGlobal(options.schemaDocument)]);

    const result = await sandbox.execute(options.code, executeOptions(options.signal));
    return formatResult("search", options.instanceName, result, {
      ...(options.truncate === undefined ? {} : { truncate: options.truncate }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    });
  } catch (error) {
    return formatUnexpectedError("search", options.instanceName, error, options);
  } finally {
    if (sandbox !== undefined) {
      await closeSandbox(sandbox);
    }
  }
}

export async function runExecuteSandbox(
  options: RunExecuteSandboxOptions,
): Promise<FormattedOutput> {
  assertCodeSize(options.code);

  const pool = options.workerPool ?? globalWorkerPool;
  const maxRequests = options.maxRequests ?? MAX_EXECUTE_REQUESTS;
  const maxConcurrency = options.maxConcurrency ?? MAX_EXECUTE_CONCURRENCY;
  const maxCumulativeBytes = options.maxCumulativeBytes ?? MAX_CUMULATIVE_RESPONSE_BYTES;
  const state: RequestState = {
    count: 0,
    inFlight: 0,
    cumulativeBytes: 0,
    budgetExceeded: false,
    finished: false,
  };
  const budgetController = new AbortController();
  const effectiveSignal =
    options.signal === undefined
      ? budgetController.signal
      : AbortSignal.any([options.signal, budgetController.signal]);

  let sandbox: CodemodeSandbox | undefined;

  try {
    sandbox = createSandbox(pool, options.timeoutMs, [
      createExecuteGlobal(
        options.executeRequest,
        state,
        maxRequests,
        maxConcurrency,
        maxCumulativeBytes,
        budgetController,
      ),
    ]);

    const result = await sandbox.execute(options.code, executeOptions(effectiveSignal));
    state.finished = true;

    return formatResult("execute", options.instanceName, result, {
      requestCount: state.count,
      ...(options.truncate === undefined ? {} : { truncate: options.truncate }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    });
  } catch (error) {
    state.finished = true;
    return formatUnexpectedError("execute", options.instanceName, error, options, state.count);
  } finally {
    state.finished = true;
    if (sandbox !== undefined) {
      await closeSandbox(sandbox);
    }
  }
}

export function getSearchDeclarations(): string {
  return renderDeclarations({
    tools: [],
    globals: [
      declarationTool(
        SEARCH_GLOBAL_NAME,
        "Return the sanitized SafeLine schema document for the current instance. Reads no network data.",
        SEARCH_SIGNATURE,
      ),
    ],
  });
}

export function getExecuteDeclarations(): string {
  return renderDeclarations({
    tools: [],
    globals: [
      declarationTool(
        EXECUTE_GLOBAL_NAME,
        "Send one SafeLine API request through the host client and return its data.",
        EXECUTE_SIGNATURE,
      ),
    ],
  });
}

function createSandbox(
  pool: WorkerPool,
  timeoutMs: number | undefined,
  globals: CodemodeTool[],
): CodemodeSandbox {
  return new CodemodeSandbox({
    tools: [],
    globals,
    timeoutMs: timeoutMs ?? SANDBOX_TIMEOUT_MS,
    memoryLimitBytes: SANDBOX_MEMORY_LIMIT_BYTES,
    acquireWorker: () => pool.acquire(),
  });
}

function createSearchGlobal(schemaDocument: SanitizedSchemaDocument): CodemodeTool {
  return {
    name: SEARCH_GLOBAL_NAME,
    description:
      "Return the sanitized SafeLine schema document for the current instance. Reads no network data.",
    signature: SEARCH_SIGNATURE,
    execute: () => schemaDocument,
  };
}

function createExecuteGlobal(
  executeRequest: RunExecuteSandboxOptions["executeRequest"],
  state: RequestState,
  maxRequests: number,
  maxConcurrency: number,
  maxCumulativeBytes: number,
  budgetController: AbortController,
): CodemodeTool {
  return {
    name: EXECUTE_GLOBAL_NAME,
    description: "Send one SafeLine API request through the host client and return its data.",
    signature: EXECUTE_SIGNATURE,
    execute: async (request, context) => {
      if (state.budgetExceeded) {
        throw new Error(
          `Cumulative response size limit exceeded: maximum ${maxCumulativeBytes} bytes`,
        );
      }
      if (state.finished || context.signal.aborted || budgetController.signal.aborted) {
        throw new Error("Execution has already finished; request rejected");
      }
      if (state.count >= maxRequests) {
        throw new Error(`Request limit exceeded: maximum ${maxRequests} requests per execution`);
      }
      if (state.inFlight >= maxConcurrency) {
        throw new Error(
          `Concurrent request limit exceeded: maximum ${maxConcurrency} in-flight requests`,
        );
      }

      state.count += 1;
      state.inFlight += 1;

      const requestSignal = AbortSignal.any([context.signal, budgetController.signal]);

      try {
        const response = await executeRequest(request, requestSignal);
        const bytes = responseBytes(response);
        state.cumulativeBytes += bytes;

        if (state.cumulativeBytes > maxCumulativeBytes) {
          state.budgetExceeded = true;
          const budgetError = new Error(
            `Cumulative response size limit exceeded: maximum ${maxCumulativeBytes} bytes`,
          );
          budgetController.abort(budgetError);
          throw budgetError;
        }
        if (requestSignal.aborted) {
          throw new Error("Execution aborted; request rejected");
        }

        return { data: response.data };
      } finally {
        state.inFlight = Math.max(0, state.inFlight - 1);
      }
    },
  };
}

function declarationTool(name: string, description: string, signature: string): CodemodeTool {
  return {
    name,
    description,
    signature,
    execute: () => {
      throw new Error("Declaration tools are never executed");
    },
  };
}

function formatResult(
  mode: "search" | "execute",
  instanceName: string,
  result: CodemodeResult,
  extras: {
    readonly requestCount?: number;
    readonly truncate?: boolean;
    readonly secrets?: readonly string[];
  },
): FormattedOutput {
  return formatAndTruncateOutput({
    instance: instanceName,
    mode,
    ok: result.ok,
    ...(result.ok && result.value !== undefined ? { value: result.value } : {}),
    logs: collectLogs(result.output),
    ...(result.ok ? {} : { error: { kind: result.error.kind, message: result.error.message } }),
    ...(extras.requestCount === undefined ? {} : { requestCount: extras.requestCount }),
    ...(extras.truncate === undefined ? {} : { truncate: extras.truncate }),
    ...(extras.secrets === undefined ? {} : { secrets: extras.secrets }),
  });
}

function formatUnexpectedError(
  mode: "search" | "execute",
  instanceName: string,
  error: unknown,
  options: {
    readonly truncate?: boolean;
    readonly secrets?: readonly string[];
  },
  requestCount?: number,
): FormattedOutput {
  return formatAndTruncateOutput({
    instance: instanceName,
    mode,
    ok: false,
    logs: [],
    error: { kind: "sandbox", message: safeErrorMessage(error) },
    ...(requestCount === undefined ? {} : { requestCount }),
    ...(options.truncate === undefined ? {} : { truncate: options.truncate }),
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
  });
}

function collectLogs(output: readonly CodemodeOutputItem[]): string[] {
  const logs: string[] = [];
  for (const item of output) {
    if (item.type === "text") {
      logs.push(item.text);
    }
  }
  return logs;
}

function assertCodeSize(code: string): void {
  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > MAX_CODE_BYTES) {
    throw new Error(`Code is ${bytes} bytes; maximum is ${MAX_CODE_BYTES} bytes`);
  }
}

function executeOptions(signal: AbortSignal | undefined): CodemodeExecuteOptions | undefined {
  return signal === undefined ? undefined : { signal };
}

async function closeSandbox(sandbox: CodemodeSandbox): Promise<void> {
  try {
    await sandbox.close();
  } catch {
    // close() aborts in-flight work; an already-failed worker must not mask the result.
  }
}

function responseBytes(response: ExecuteRequestResponse): number {
  if (
    response.rawBytes !== undefined &&
    Number.isFinite(response.rawBytes) &&
    response.rawBytes >= 0
  ) {
    return Math.floor(response.rawBytes);
  }

  try {
    const serialized = JSON.stringify(response.data);
    return typeof serialized === "string" ? Buffer.byteLength(serialized, "utf8") : 0;
  } catch {
    return 0;
  }
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
