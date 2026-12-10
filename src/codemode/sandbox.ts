import { Buffer } from "node:buffer";
import {
  type CodemodeExecuteOptions,
  type CodemodeOutcome,
  type CodemodeOutputItem,
  type CodemodeResult,
  type CodemodeRun,
  CodemodeSandbox,
  type CodemodeTool,
  renderDeclarations,
} from "@earendil-works/pi-codemode";
import {
  type ApiExecutionFailure,
  executionFailurePayload,
  localExecutionError,
} from "../execution/results.js";
import type {
  ApiCatalog,
  ApiCatalogFilter,
  ApiOperation,
  SanitizedSchemaDocument,
} from "../types/contracts.js";
import { type FormattedOutput, formatAndTruncateOutput } from "./output.js";

const SANDBOX_TIMEOUT_MS = 60_000;
const SANDBOX_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
export const MAX_CODE_BYTES = 64 * 1024;
const MAX_EXECUTE_REQUESTS = 50;
const MAX_EXECUTE_CONCURRENCY = 4;
const MAX_GLOBAL_WORKERS = 4;
const MAX_CUMULATIVE_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_QUEUE_LENGTH = 32;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

const SEARCH_SCHEMA_GLOBAL_NAME = "safeline.schema";
const SEARCH_CATALOG_GLOBAL_NAME = "safeline.catalog";
const SEARCH_OPERATION_GLOBAL_NAME = "safeline.operation";
const EXECUTE_GLOBAL_NAME = "safeline.request";
const CATALOG_SIGNATURE =
  '(filter?: { query?: string; path?: string; category?: string; tag?: string; method?: string; tier?: "readonly" | "full"; offset?: number; limit?: number }): Promise<ApiCatalog>';
const OPERATION_SIGNATURE = "(method: string, path: string): Promise<ApiOperation | null>";
const SCHEMA_SIGNATURE = "(): Promise<SanitizedSchemaDocument>";
const EXECUTE_SIGNATURE =
  "(request: { method: string; path: string; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> }): Promise<{ data: unknown }>; // Rejected requests throw Error with a sanitized `detail` object: kind/source/stage/dispatch/outcome/retry, plus HTTP/upstream facts when observed.";

export interface WorkerPoolOptions {
  readonly maxQueueLength?: number;
  readonly waitTimeoutMs?: number;
}

export interface WorkerReservationOptions {
  readonly signal?: AbortSignal;
  readonly waitTimeoutMs?: number;
}

/**
 * One pool slot held on behalf of a sandbox execution.
 *
 * A reservation is granted immediately (`reserve()` while a slot is free) or by a FIFO transfer
 * from a queued waiter. `acquireWorker()` then claims it right before the worker starts; the slot
 * returns to the pool exactly once, whichever comes first: the worker's exit callback or the
 * host's `finally` when the sandbox never started a worker.
 */
export class WorkerReservation {
  #pool: WorkerPool | undefined;
  #waiter: PoolWaiter | undefined;
  #timeout: ReturnType<typeof setTimeout> | undefined;
  #abortListener: (() => void) | undefined;
  #signal: AbortSignal | undefined;
  #settled = false;
  #claimed = false;
  #workerAcquired = false;
  #released = false;

  constructor(
    pool: WorkerPool | undefined,
    waiter: PoolWaiter | undefined,
    timeout: ReturnType<typeof setTimeout> | undefined,
    abortListener: (() => void) | undefined,
    signal: AbortSignal | undefined,
    settled: boolean,
    claimed: boolean,
  ) {
    this.#pool = pool;
    this.#waiter = waiter;
    this.#timeout = timeout;
    this.#abortListener = abortListener;
    this.#signal = signal;
    this.#settled = settled;
    this.#claimed = claimed;
  }

  /** Whether a slot is currently held for this reservation. */
  public get claimed(): boolean {
    return this.#claimed;
  }

  /** Whether CodemodeSandbox actually invoked acquireWorker() for this reservation. */
  public get workerAcquired(): boolean {
    return this.#workerAcquired;
  }

  /** Whether it is still waiting in the pool queue. */
  public get queued(): boolean {
    return !this.#settled && !this.#claimed && this.#waiter !== undefined;
  }

  /** Attaches the queueing reservation's timeout and abort listener, so either can settle it. */
  public setWait(
    timeout: ReturnType<typeof setTimeout>,
    abortListener: (() => void) | undefined,
  ): void {
    this.#timeout = timeout;
    this.#abortListener = abortListener;
  }

  public forgetWait(): void {
    if (this.#timeout !== undefined) {
      clearTimeout(this.#timeout);
      this.#timeout = undefined;
    }
    if (this.#abortListener !== undefined) {
      this.#signal?.removeEventListener("abort", this.#abortListener);
      this.#abortListener = undefined;
    }
  }

  /** Marks the waiter rejected by its abort signal or timeout, so a later drain skips it. */
  public markSettled(): void {
    this.#settled = true;
  }

  /** Grants the slot to a transferred waiter; the worker claims it right before it starts. */
  public grant(): void {
    this.#settled = true;
    this.#claimed = true;
    this.#clearQueueState();
  }

  /** Claims the slot for the sandbox creating its worker, returning the release callback. */
  public claim(): () => void {
    this.#workerAcquired = true;
    if (this.#settled) {
      return this.release.bind(this);
    }
    this.#claimed = true;
    this.#clearQueueState();
    return this.release.bind(this);
  }

  /** Idempotent: runs once, however many holders release the slot. */
  public release(): void {
    if (this.#released) {
      return;
    }
    this.#released = true;
    this.#clearQueueState();
    const pool = this.#pool;
    if (pool === undefined) {
      return;
    }
    this.#pool = undefined;
    pool.releaseOne(this);
  }

  #clearQueueState(): void {
    if (this.#timeout !== undefined) {
      clearTimeout(this.#timeout);
      this.#timeout = undefined;
    }
    if (this.#waiter !== undefined && this.#abortListener !== undefined) {
      this.#signal?.removeEventListener("abort", this.#abortListener);
      this.#waiter = undefined;
      this.#abortListener = undefined;
    }
  }
}

interface PoolWaiter {
  reservation: WorkerReservation | undefined;
  readonly signal: AbortSignal | undefined;
  /** Fulfils the queued caller's promise when a slot is transferred to it. */
  wake: ((reservation: WorkerReservation) => void) | undefined;
}

export class WorkerPool {
  readonly #maxWorkers: number;
  readonly #maxQueueLength: number;
  readonly #waitTimeoutMs: number;
  #active = 0;
  readonly #queue: PoolWaiter[] = [];
  constructor(maxWorkers: number = MAX_GLOBAL_WORKERS, options: WorkerPoolOptions = {}) {
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1) {
      throw new Error("WorkerPool size must be a positive integer");
    }
    const maxQueueLength = options.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH;
    const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    if (!Number.isInteger(maxQueueLength) || maxQueueLength < 0) {
      throw new Error("WorkerPool maxQueueLength must be a non-negative integer");
    }
    if (!Number.isFinite(waitTimeoutMs) || waitTimeoutMs < 0) {
      throw new Error("WorkerPool waitTimeoutMs must be a finite non-negative number");
    }
    this.#maxWorkers = maxWorkers;
    this.#maxQueueLength = maxQueueLength;
    this.#waitTimeoutMs = waitTimeoutMs;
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
      this.#drainQueue();
    };
  }

  reserve(options: WorkerReservationOptions = {}): Promise<WorkerReservation> {
    const { signal } = options;
    const waitTimeoutMs = options.waitTimeoutMs ?? this.#waitTimeoutMs;
    if (!Number.isFinite(waitTimeoutMs) || waitTimeoutMs < 0) {
      return Promise.reject(
        new Error("Worker reservation waitTimeoutMs must be a finite non-negative number"),
      );
    }
    if (signal?.aborted === true) {
      return Promise.reject(new Error("Worker reservation aborted before queueing"));
    }
    if (this.#active < this.#maxWorkers) {
      return Promise.resolve(this.#reserveImmediate());
    }
    if (this.#queue.length >= this.#maxQueueLength) {
      return Promise.reject(
        new Error(
          `Worker pool queue full: ${this.#queue.length} of ${this.#maxQueueLength} reservations are queued`,
        ),
      );
    }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    let settled = false;
    let reservation!: WorkerReservation;
    const waiter: PoolWaiter = { reservation: undefined, signal, wake: undefined };
    let rejectWait!: (error: Error) => void;
    const deferred = new Promise<WorkerReservation>((resolveQueue, rejectQueue) => {
      waiter.wake = resolveQueue;
      rejectWait = rejectQueue;
    });
    reservation = new WorkerReservation(this, waiter, undefined, undefined, signal, false, false);
    waiter.reservation = reservation;

    const clearState = (): void => {
      if (timeout !== undefined) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      if (signal !== undefined && abortListener !== undefined) {
        signal.removeEventListener("abort", abortListener);
      }
      reservation.forgetWait();
      const queueIndex = this.#queue.indexOf(waiter);
      if (queueIndex >= 0) {
        this.#queue.splice(queueIndex, 1);
      }
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reservation.markSettled();
      clearState();
      rejectWait(error);
    };

    abortListener = () => fail(new Error("Worker reservation aborted while queued"));
    if (signal !== undefined) {
      signal.addEventListener("abort", abortListener, { once: true });
    }
    timeout = setTimeout(() => {
      fail(new Error("Worker reservation wait timed out"));
    }, waitTimeoutMs);
    timeout.unref?.();
    reservation.setWait(timeout, abortListener);
    this.#queue.push(waiter);
    return deferred;
  }

  get activeCount(): number {
    return this.#active;
  }

  get queuedCount(): number {
    return this.#queue.length;
  }

  get maxWorkers(): number {
    return this.#maxWorkers;
  }

  get maxQueueLength(): number {
    return this.#maxQueueLength;
  }

  get waitTimeoutMs(): number {
    return this.#waitTimeoutMs;
  }

  #reserveImmediate(): WorkerReservation {
    this.#active += 1;
    return new WorkerReservation(this, undefined, undefined, undefined, undefined, true, true);
  }

  releaseOne(reservation: WorkerReservation): void {
    if (reservation.claimed) {
      this.#active = Math.max(0, this.#active - 1);
    }
    this.#drainQueue();
  }

  #drainQueue(): void {
    while (this.#queue.length > 0 && this.#active < this.#maxWorkers) {
      const waiter = this.#queue[0];
      if (waiter === undefined) {
        break;
      }
      const reservation = requireWaiterReservation(waiter);
      if (waiter.signal?.aborted === true) {
        this.#queue.shift();
        reservation.markSettled();
        continue;
      }
      this.#queue.shift();
      this.#active += 1;
      reservation.grant();
      waiter.wake?.(reservation);
    }
  }
}

const globalWorkerPool = new WorkerPool(MAX_GLOBAL_WORKERS);

interface ExecuteRequestResponse {
  readonly data: unknown;
  readonly rawBytes?: number;
  readonly wireBytes?: number;
  readonly httpAttempts?: number;
}

export interface RunSearchSandboxOptions {
  readonly instanceName: string;
  readonly schemaDocument?: SanitizedSchemaDocument;
  readonly code: string;
  readonly catalog?: (filter?: ApiCatalogFilter) => ApiCatalog;
  readonly operation?: (method: string, path: string) => ApiOperation | null;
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
    onResponseBytes?: (deltaBytes: number) => void,
    onHttpAttempt?: (attempt: number) => void,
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
  httpAttempts: number;
}

export async function runSearchSandbox(options: RunSearchSandboxOptions): Promise<FormattedOutput> {
  assertCodeSize(options.code);

  const pool = options.workerPool ?? globalWorkerPool;
  const executionController = new AbortController();
  let reservation: WorkerReservation | undefined;
  let sandbox: CodemodeSandbox | undefined;

  try {
    reservation = await pool.reserve(
      options.signal === undefined ? {} : { signal: options.signal },
    );
    sandbox = createSandbox(reservation, options.timeoutMs, createSearchGlobals(options));

    const result = await sandbox.execute(
      options.code,
      executeOptions(
        options.signal === undefined
          ? executionController.signal
          : AbortSignal.any([executionController.signal, options.signal]),
      ),
    );
    executionController.abort();
    return formatResult("search", options.instanceName, result, {
      ...(options.truncate === undefined ? {} : { truncate: options.truncate }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    });
  } catch (error) {
    executionController.abort();
    return formatUnexpectedError("search", options.instanceName, error, options);
  } finally {
    executionController.abort();
    if (sandbox !== undefined) {
      await closeSandbox(sandbox);
    }
    if (reservation !== undefined && !reservation.workerAcquired) {
      reservation.release();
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
    httpAttempts: 0,
  };
  const budgetController = new AbortController();
  const executionController = new AbortController();
  const effectiveSignal =
    options.signal === undefined
      ? AbortSignal.any([executionController.signal, budgetController.signal])
      : AbortSignal.any([options.signal, executionController.signal, budgetController.signal]);

  let reservation: WorkerReservation | undefined;
  let sandbox: CodemodeSandbox | undefined;

  try {
    reservation = await pool.reserve(
      options.signal === undefined ? {} : { signal: options.signal },
    );
    sandbox = createSandbox(reservation, options.timeoutMs, []);
    const executeGlobal = createExecuteGlobal(
      options.executeRequest,
      state,
      executionController,
      maxRequests,
      maxConcurrency,
      maxCumulativeBytes,
      budgetController,
    );
    const result = await executeStructuredSandbox(sandbox, options.code, {
      signal: effectiveSignal,
      timeoutMs: options.timeoutMs ?? SANDBOX_TIMEOUT_MS,
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      globals: [
        {
          name: EXECUTE_GLOBAL_NAME,
          execute: (request, context) =>
            executeGlobal.execute(request, context) as Promise<unknown>,
        },
      ],
    });
    state.finished = true;
    executionController.abort();

    return formatResult("execute", options.instanceName, result, {
      requestCount: state.count,
      httpAttempts: state.httpAttempts,
      ...(options.truncate === undefined ? {} : { truncate: options.truncate }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    });
  } catch (error) {
    state.finished = true;
    executionController.abort();
    return formatUnexpectedError("execute", options.instanceName, error, options, {
      requestCount: state.count,
      httpAttempts: state.httpAttempts,
    });
  } finally {
    state.finished = true;
    executionController.abort();
    if (sandbox !== undefined) {
      await closeSandbox(sandbox);
    }
    if (reservation !== undefined && !reservation.workerAcquired) {
      reservation.release();
    }
  }
}

export function getSearchDeclarations(): string {
  return renderDeclarations({
    tools: [],
    globals: [
      declarationTool(
        SEARCH_CATALOG_GLOBAL_NAME,
        "Return a lightweight, paginated catalog of authorized SafeLine operations. Filter by query text, path, category, tag, method, or permission tier; reads no network data.",
        CATALOG_SIGNATURE,
      ),
      declarationTool(
        SEARCH_OPERATION_GLOBAL_NAME,
        "Return one authorized operation's full parameters, request schema, content type, and response schema, or null when it is not authorized.",
        OPERATION_SIGNATURE,
      ),
      declarationTool(
        SEARCH_SCHEMA_GLOBAL_NAME,
        "Return the complete sanitized SafeLine schema document for the current instance. Reads no network data.",
        SCHEMA_SIGNATURE,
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
        "Send one authorized SafeLine API request through the host client. Use a method/path from safeline.catalog(), optionally with query, body, and headers.",
        EXECUTE_SIGNATURE,
      ),
    ],
  });
}

function createSandbox(
  reservation: WorkerReservation,
  timeoutMs: number | undefined,
  globals: CodemodeTool[],
): CodemodeSandbox {
  return new CodemodeSandbox({
    tools: [],
    globals,
    timeoutMs: timeoutMs ?? SANDBOX_TIMEOUT_MS,
    memoryLimitBytes: SANDBOX_MEMORY_LIMIT_BYTES,
    acquireWorker: () => reservation.claim(),
    onWorkerStarted: (exited) => {
      void exited.finally(() => reservation.release());
    },
  });
}

function requireWaiterReservation(waiter: PoolWaiter): WorkerReservation {
  const reservation = waiter.reservation;
  if (reservation === undefined) {
    throw new Error("Worker pool waiter has no reservation");
  }
  return reservation;
}

function createSearchGlobals(options: RunSearchSandboxOptions): CodemodeTool[] {
  const document = options.schemaDocument ?? emptySchemaDocument(options.instanceName);
  const catalog = options.catalog ?? ((filter) => buildCatalog(document, filter));
  const operation = options.operation ?? ((method, path) => findOperation(document, method, path));

  return [
    {
      name: SEARCH_CATALOG_GLOBAL_NAME,
      description:
        "Return a lightweight, paginated catalog of authorized SafeLine operations. Filter by query text, path, category, tag, method, or permission tier; reads no network data.",
      signature: CATALOG_SIGNATURE,
      execute: (args) => catalog(assertApiCatalogFilter(args)),
    },
    {
      name: SEARCH_OPERATION_GLOBAL_NAME,
      description:
        "Return one authorized operation's full parameters, request schema, content type, and response schema, or null when it is not authorized.",
      signature: OPERATION_SIGNATURE,
      spread: true,
      execute: (args) => {
        const [method, path] = args as [unknown, unknown];
        if (typeof method !== "string" || typeof path !== "string") {
          throw new Error("safeline.operation(method, path) requires two string arguments");
        }
        return operation(method, path);
      },
    },
    {
      name: SEARCH_SCHEMA_GLOBAL_NAME,
      description:
        "Return the complete sanitized SafeLine schema document for the current instance. Reads no network data.",
      signature: SCHEMA_SIGNATURE,
      execute: () => document,
    },
  ];
}

function createExecuteGlobal(
  executeRequest: RunExecuteSandboxOptions["executeRequest"],
  state: RequestState,
  executionController: AbortController,
  maxRequests: number,
  maxConcurrency: number,
  maxCumulativeBytes: number,
  budgetController: AbortController,
): CodemodeTool {
  return {
    name: EXECUTE_GLOBAL_NAME,
    description:
      "Send one authorized SafeLine API request through the host client. Use a method/path from safeline.catalog(), optionally with query, body, and headers.",
    signature: EXECUTE_SIGNATURE,
    execute: async (request, context) => {
      if (state.budgetExceeded) {
        throw localExecutionError(
          "response_budget_exceeded",
          `Cumulative response size limit exceeded: maximum ${maxCumulativeBytes} bytes`,
          { source: "budget", stage: "budget", dispatch: "unknown", outcome: "unknown" },
        );
      }
      if (state.finished || context.signal.aborted || budgetController.signal.aborted) {
        throw localExecutionError(
          "execution_finished",
          "Execution has already finished; request rejected",
        );
      }
      if (state.count >= maxRequests) {
        throw localExecutionError(
          "request_limit_exceeded",
          `Request limit exceeded: maximum ${maxRequests} requests per execution`,
          { source: "budget", stage: "budget" },
        );
      }
      if (state.inFlight >= maxConcurrency) {
        throw localExecutionError(
          "concurrency_limit_exceeded",
          `Concurrent request limit exceeded: maximum ${maxConcurrency} in-flight requests`,
          { source: "budget", stage: "budget" },
        );
      }

      state.count += 1;
      state.inFlight += 1;

      const requestSignal = AbortSignal.any([
        context.signal,
        executionController.signal,
        budgetController.signal,
      ]);

      let streamedBytes = 0;
      let observedAttempts = 0;
      const onHttpAttempt = (_attempt: number): void => {
        observedAttempts += 1;
        state.httpAttempts += 1;
      };
      const onResponseBytes = (deltaBytes: number): void => {
        if (deltaBytes <= 0 || !Number.isFinite(deltaBytes)) {
          return;
        }
        streamedBytes += deltaBytes;
        if (state.finished || state.budgetExceeded) {
          return;
        }
        state.cumulativeBytes += deltaBytes;
        if (state.cumulativeBytes > maxCumulativeBytes) {
          state.budgetExceeded = true;
          const budgetError = localExecutionError(
            "response_budget_exceeded",
            `Cumulative response size limit exceeded: maximum ${maxCumulativeBytes} bytes`,
            { source: "budget", stage: "budget", dispatch: "unknown", outcome: "unknown" },
          );
          budgetController.abort(budgetError);
          throw budgetError;
        }
      };

      try {
        const response = await executeRequest(
          request,
          requestSignal,
          onResponseBytes,
          onHttpAttempt,
        );
        if (observedAttempts === 0) {
          state.httpAttempts += response.httpAttempts ?? 0;
        }
        if (!state.finished) {
          const totalResponseBytes = responseBytes(response);
          const unchargedBytes = Math.max(0, totalResponseBytes - streamedBytes);
          state.cumulativeBytes += unchargedBytes;

          if (state.cumulativeBytes > maxCumulativeBytes) {
            state.budgetExceeded = true;
            const budgetError = localExecutionError(
              "response_budget_exceeded",
              `Cumulative response size limit exceeded: maximum ${maxCumulativeBytes} bytes`,
              { source: "budget", stage: "budget", dispatch: "unknown", outcome: "unknown" },
            );
            budgetController.abort(budgetError);
            throw budgetError;
          }
        }
        if (requestSignal.aborted) {
          throw localExecutionError(
            "cancelled",
            "Execution aborted; completed request data is unavailable to this script",
            {
              source: "cancellation",
              stage: "request",
              dispatch: "unknown",
              outcome: "unknown",
            },
          );
        }

        return { data: response.data };
      } finally {
        state.inFlight = Math.max(0, state.inFlight - 1);
      }
    },
  };
}

interface StructuredGlobal {
  readonly name: string;
  readonly execute: CodemodeTool["execute"];
}

type StructuredSandboxResult = CodemodeResult & { readonly hostFailure?: ApiExecutionFailure };

async function executeStructuredSandbox(
  sandbox: CodemodeSandbox,
  code: string,
  options: {
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly secrets?: readonly string[];
    readonly globals: readonly StructuredGlobal[];
  },
): Promise<StructuredSandboxResult> {
  const globals = new Map(options.globals.map((global) => [global.name, global]));
  const pending = new Map<number, { readonly controller: AbortController }>();
  const delivered = new Map<
    number,
    {
      readonly id: number;
      readonly outcome: CodemodeOutcome;
      readonly detail?: ApiExecutionFailure;
    }
  >();
  const hostFailures = new Map<number, ApiExecutionFailure>();
  const deliveryOrder: number[] = [];
  let run: CodemodeRun;
  let deliveredSequence = 0;
  let issuedSequence = 0;

  const deliverNext = (): void => {
    const first = deliveryOrder[0];
    if (first === undefined || first !== deliveredSequence + 1) return;
    const outcome = delivered.get(first);
    if (outcome === undefined) return;
    deliveryOrder.shift();
    delivered.delete(first);
    if (outcome.detail !== undefined) hostFailures.set(first, outcome.detail);
    deliveredSequence = first;
    run.deliver(first, Date.now(), outcome.id, outcome.outcome);
  };

  const fail = (
    error: unknown,
    controller: AbortController,
  ): { readonly outcome: CodemodeOutcome; readonly detail?: ApiExecutionFailure } => {
    if (controller.signal.aborted) {
      return {
        outcome: { ok: false, message: "Execution aborted; request result is unavailable" },
      };
    }
    const failure = executionFailurePayload(error, options.secrets);
    return {
      outcome: {
        ok: false,
        message: failure.message,
        properties: { detail: failure.detail },
      },
      detail: failure.detail,
    };
  };

  run = sandbox.start(code, {
    startedAt: Date.now(),
    seed: 0,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    globals: options.globals.map(({ name }) => ({ name })),
    onCall: (call) => {
      const controller = new AbortController();
      pending.set(call.id, { controller });
      const currentSequence = ++issuedSequence;
      deliveryOrder.push(currentSequence);
      const onAbort = (): void => controller.abort(options.signal.reason);
      options.signal.addEventListener("abort", onAbort, { once: true });
      const global = globals.get(call.name);
      if (global === undefined) {
        delivered.set(currentSequence, {
          id: call.id,
          outcome: { ok: false, message: `Unknown host global "${call.name}"` },
        });
        deliverNext();
        return;
      }
      void Promise.resolve()
        .then(() => global.execute(call.args, { signal: controller.signal }))
        .then(
          (value) => {
            if (pending.delete(call.id) === undefined) return;
            options.signal.removeEventListener("abort", onAbort);
            delivered.set(currentSequence, { id: call.id, outcome: { ok: true, value } });
            deliverNext();
          },
          (error: unknown) => {
            if (pending.delete(call.id) === undefined) return;
            options.signal.removeEventListener("abort", onAbort);
            const { outcome, detail } = fail(error, controller);
            if (detail !== undefined) {
              delivered.set(currentSequence, { id: call.id, outcome, detail });
            } else {
              delivered.set(currentSequence, { id: call.id, outcome });
            }
            deliverNext();
          },
        );
    },
    onIdle: (seq) => {
      deliveredSequence = seq;
      deliverNext();
    },
  });
  const result = await run.result;
  if (!result.ok && result.error.kind === "script") {
    const detail = result.during === undefined ? undefined : hostFailures.get(result.during.seq);
    if (
      detail !== undefined &&
      result.error.name === "Error" &&
      result.error.message === detail.message
    ) {
      return {
        ...result,
        error: { kind: "script", message: detail.message },
        hostFailure: detail,
      };
    }
  }
  return result;
}

function scriptErrorPayload(result: Extract<StructuredSandboxResult, { ok: false }>): {
  readonly kind: string;
  readonly message: string;
  readonly detail?: ApiExecutionFailure;
} {
  const detail = result.hostFailure;
  if (detail !== undefined) {
    return { kind: detail.kind, message: detail.message, detail };
  }
  return {
    kind: result.error.kind,
    message:
      result.error.kind === "script"
        ? sanitizeScriptError(result.error.message)
        : result.error.message,
  };
}

function sanitizeScriptError(message: string): string {
  const firstLine = message.split(/[\r\n]/, 1)[0] ?? "Script failed";
  if (
    !/^(?:[A-Za-z_$][\w$]* is not defined|.*out of memory.*)$/i.test(firstLine) &&
    !/^Script failed: (?:[A-Za-z_$][\w$]* is not defined|.*out of memory.*)$/i.test(firstLine)
  ) {
    return "Script failed: untrusted script output omitted.";
  }
  return `Script failed: ${firstLine.slice(0, 500)}`;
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
    readonly httpAttempts?: number;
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
    ...(result.ok ? {} : { error: scriptErrorPayload(result) }),
    ...(extras.requestCount === undefined ? {} : { requestCount: extras.requestCount }),
    ...(extras.httpAttempts === undefined ? {} : { httpAttempts: extras.httpAttempts }),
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
  counts?: { readonly requestCount: number; readonly httpAttempts: number },
): FormattedOutput {
  return formatAndTruncateOutput({
    instance: instanceName,
    mode,
    ok: false,
    logs: [],
    error: { kind: "sandbox", message: safeErrorMessage(error) },
    ...(counts === undefined ? {} : counts),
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

function buildCatalog(
  document: SanitizedSchemaDocument,
  filter: ApiCatalogFilter = {},
): ApiCatalog {
  const method = filter.method === undefined ? undefined : filter.method.toUpperCase();
  const query = filter.query?.toLocaleLowerCase();
  const path = filter.path?.toLocaleLowerCase();
  const category = filter.category?.toLocaleLowerCase();
  const tag = filter.tag?.toLocaleLowerCase();
  const offset = normalizePaginationNumber(filter.offset, "offset") ?? 0;
  const limit = normalizePaginationNumber(filter.limit, "limit");

  const matched = document.operations.filter((operation) => {
    if (method !== undefined && operation.method !== method) {
      return false;
    }
    if (filter.tier !== undefined && operation.tier !== filter.tier) {
      return false;
    }
    if (category !== undefined && operation.category.toLocaleLowerCase() !== category) {
      return false;
    }
    if (tag !== undefined && !operation.tags.some((value) => value.toLocaleLowerCase() === tag)) {
      return false;
    }
    if (path !== undefined && !operation.path.toLocaleLowerCase().includes(path)) {
      return false;
    }
    if (query === undefined) {
      return true;
    }
    return [
      operation.summary ?? "",
      operation.description ?? "",
      operation.path,
      operation.category,
      ...operation.tags,
    ].some((value) => value.toLocaleLowerCase().includes(query));
  });

  const limitValue = limit ?? matched.length;
  const operations = matched.slice(offset, offset + limitValue).map((operation) => ({
    method: operation.method,
    path: operation.path,
    ...(operation.summary !== undefined ? { summary: operation.summary } : {}),
    category: operation.category,
    tags: operation.tags,
    tier: operation.tier,
    ...(operation.deprecated !== undefined ? { deprecated: operation.deprecated } : {}),
  }));

  return {
    instance: document.instance,
    permission: document.permission,
    totalOperations: document.totalOperations,
    matchedOperations: matched.length,
    offset,
    limit: limitValue,
    hasMore: offset + limitValue < matched.length,
    operations,
  };
}

function findOperation(
  document: SanitizedSchemaDocument,
  method: string,
  path: string,
): ApiOperation | null {
  const methodKey = method.trim().toUpperCase();
  const pathKey = path.trim();
  return (
    document.operations.find(
      (operation) => operation.method === methodKey && operation.path === pathKey,
    ) ?? null
  );
}

function assertApiCatalogFilter(filter: unknown): ApiCatalogFilter {
  if (filter === undefined) {
    return {};
  }
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    throw new Error("safeline.catalog(filter) requires an object");
  }

  const record = filter as Record<string, unknown>;
  const allowed = new Set([
    "query",
    "path",
    "category",
    "tag",
    "method",
    "tier",
    "offset",
    "limit",
  ]);
  const unknown = Object.keys(record).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown safeline.catalog filter key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}; allowed keys are ${[...allowed].join(", ")}`,
    );
  }

  const result: Record<string, unknown> = {};
  for (const key of ["query", "path", "category", "tag", "method"] as const) {
    const value = record[key];
    if (value !== undefined) {
      if (typeof value !== "string") {
        throw new Error(`safeline.catalog filter "${key}" must be a string`);
      }
      result[key] = value;
    }
  }
  if (record["tier"] !== undefined) {
    if (record["tier"] !== "readonly" && record["tier"] !== "full") {
      throw new Error('safeline.catalog filter "tier" must be "readonly" or "full"');
    }
    result["tier"] = record["tier"];
  }
  for (const key of ["offset", "limit"] as const) {
    const value = record[key];
    if (value !== undefined) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`safeline.catalog filter "${key}" must be a finite number`);
      }
      result[key] = value;
    }
  }
  return result as ApiCatalogFilter;
}

function normalizePaginationNumber(value: number | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`safeline.catalog filter "${name}" must be a finite non-negative number`);
  }
  return Math.floor(value);
}

function emptySchemaDocument(instanceName: string): SanitizedSchemaDocument {
  return {
    instance: instanceName,
    permission: "readonly",
    totalOperations: 0,
    operations: [],
  };
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
