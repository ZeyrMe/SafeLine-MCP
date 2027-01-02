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
import type { ApprovalNotices } from "../approval/contracts.js";
import {
  type ApiExecutionFailure,
  executionFailurePayload,
  isApiExecutionError,
  localExecutionError,
} from "../execution/results.js";
import { type DeliveryObserver, notifyDelivery } from "../observability/context.js";
import type { ResourceChunk, ResourceObserver } from "../resources/contracts.js";
import type { ResourceSession } from "../resources/store.js";
import {
  type RedactionBudget,
  redactTextDetailed,
  redactValue,
  type SecretRef,
} from "../security/redaction-policy.js";
import type {
  ApiCatalog,
  ApiCatalogFilter,
  ApiOperation,
  SanitizedSchemaDocument,
} from "../types/contracts.js";
import { exampleFor, findOperations } from "./discovery.js";
import { type FormattedOutput, formatAndTruncateOutput } from "./output.js";
import { READ_BOOTSTRAP } from "./read-helpers.js";
import { capabilities, normalizeRead, type OperationLookup, prepareRead } from "./reads.js";
import {
  EXECUTION_TIMEOUT_MS,
  ExecutionRuntime,
  type ExecutionSummary,
  type ExecutionTermination,
  MAX_CUMULATIVE_RESPONSE_BYTES,
  MAX_EXECUTE_CONCURRENCY,
  MAX_EXECUTE_REQUESTS,
  MAX_WAIT_MS,
} from "./runtime.js";

const SANDBOX_TIMEOUT_MS = EXECUTION_TIMEOUT_MS;
const SANDBOX_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
export const MAX_CODE_BYTES = 64 * 1024;
// Matches the transport response cap; the output formatter owns final sizing.
const BRIDGE_TEXT_BUDGET_CHARS = 4 * 1024 * 1024;
const MAX_GLOBAL_WORKERS = 4;
const DEFAULT_MAX_QUEUE_LENGTH = 32;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

const SEARCH_SCHEMA_GLOBAL_NAME = "safeline.schema";
const SEARCH_CATALOG_GLOBAL_NAME = "safeline.catalog";
const SEARCH_OPERATION_GLOBAL_NAME = "safeline.operation";
const EXECUTE_GLOBAL_NAME = "safeline.request";
const ARTIFACT_READ_GLOBAL_NAME = "artifact.read";
const FEEDBACK_DRAFT_GLOBAL_NAME = "feedback.draft";
const SLEEP_GLOBAL_NAME = "runtime.sleep";
const BUDGET_GLOBAL_NAME = "runtime.budget";
const CATALOG_SIGNATURE =
  '(filter?: { query?: string; path?: string; category?: string; tag?: string; method?: string; tier?: "readonly" | "full"; offset?: number; limit?: number }): Promise<ApiCatalog>';
const OPERATION_SIGNATURE = "(method: string, path: string): Promise<ApiOperation | null>";
const FIND_SIGNATURE =
  "(filter: { query: string; method?: string; category?: string; path?: string; tag?: string; tier?: 'readonly' | 'full'; limit?: number; offset?: number }): Promise<ApiCatalog>";
const EXAMPLE_SIGNATURE =
  "(method: string, path: string): Promise<{request: object; missing: string[]; validated: boolean} | null>";
const CAPABILITIES_SIGNATURE =
  "(): Promise<Record<string, {available: false} | {available: true; method: 'GET'; path: string; pagination: boolean; defaultPageSize?: number; required: string[]}>>";
const READ_DECLARATIONS = `type ReadResult =
  | {kind:'collection'; items:unknown[]; total?:number; field?:string; nested?:boolean; metadata?:object; envelope?:object}
  | {kind:'scalar'|'unrecognized'; value:unknown};
type NamedRead = (query?: Record<string, unknown>) => Promise<ReadResult>;
`;
const SCHEMA_SIGNATURE = "(): Promise<SanitizedSchemaDocument>";
const EXECUTE_DESCRIPTION =
  "Use a search-verified method and concrete path. Pass declared query and header values as typed JS (scalars, arrays, objects); the host encodes them. Do not JSON.stringify JSON parameters or supply credentials/override headers. Omit body for GET.";
const EXECUTE_SIGNATURE =
  "(request: { method: string; path: string; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, unknown>; requestApproval?: boolean }): Promise<{ data: unknown }>; // requestApproval asks the user; it never proves approval. Stop on refusal/error, never remove intent and retry. Calls above four wait in a bounded FIFO queue. Rejected requests throw Error with a sanitized `detail` object: kind/source/stage/dispatch/outcome/retry, plus HTTP/upstream facts when observed.";
const SLEEP_SIGNATURE = `(ms: number): Promise<void>; // Non-negative integer, 0-${MAX_WAIT_MS} ms. Bounded, cancellable host wait; not a background task.`;
const BUDGET_SIGNATURE =
  "(): Promise<{ remainingTimeMs: number; remainingRequests: number; remainingResponseBytes: number; remainingWaitMs: number; remainingWaitCalls: number; maxConcurrentRequests: number; availableRequestSlots: number; remainingHostCalls: number }>; // Read-only snapshot, not a reservation or guarantee of upstream success.";
const ARTIFACT_READ_SIGNATURE =
  "(input: { uri: string; offset?: number; length?: number }): Promise<{ uri: string; kind: 'text' | 'json' | 'binary'; mimeType: string; encoding: 'base64'; data: string; offset: number; nextOffset: number; total: number; eof: boolean }>; // Reads one independently decodable Base64 chunk (maximum 1024 stored bytes) from an output resource. Not an API request and not counted as one.";
const FEEDBACK_DRAFT_SIGNATURE =
  "(input: { kind: 'bug' | 'compatibility' | 'enhancement'; diagnostics?: { area?: 'startup' | 'discovery' | 'transport' | 'validation' | 'permissions' | 'execution'; callId?: string; since?: string; until?: string } }): Promise<{ kind: 'bug' | 'compatibility' | 'enhancement'; draft: { title: string; body: string }; guidance: string; issueUrl: 'https://github.com/ZeyrMe/SafeLine-MCP/issues/new'; diagnostics: { status: 'not_requested' | 'available' | 'partial' | 'unavailable' } }>";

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
    if (this.#released || !this.#claimed || this.#workerAcquired) {
      throw new Error("Worker reservation is unavailable");
    }
    if (this.#signal?.aborted === true) {
      throw new Error("Worker reservation aborted before launch");
    }
    this.#workerAcquired = true;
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
    this.#claimed = false;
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
      return Promise.resolve(this.#reserveImmediate(signal));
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

  #reserveImmediate(signal: AbortSignal | undefined): WorkerReservation {
    this.#active += 1;
    return new WorkerReservation(this, undefined, undefined, undefined, signal, true, true);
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
  readonly observeDelivery?: DeliveryObserver;
  readonly data: unknown;
  readonly rawBytes?: number;
  readonly wireBytes?: number;
  readonly httpAttempts?: number;
}

type LocalQuery = (input: unknown, signal: AbortSignal) => Promise<Record<string, unknown>>;

export interface RunSearchSandboxOptions {
  readonly validateExample?: (request: unknown) => boolean;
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
  readonly readContext?: (signal: AbortSignal) => Promise<{ readonly operation: OperationLookup }>;
  readonly instanceName: string;
  readonly code: string;
  readonly executeRequest: (
    request: unknown,
    signal: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
    onHttpAttempt?: (attempt: number) => void,
    expectedReadKey?: string,
  ) => Promise<ExecuteRequestResponse>;
  readonly truncate?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly workerPool?: WorkerPool;
  readonly maxRequests?: number;
  readonly maxConcurrency?: number;
  readonly maxCumulativeBytes?: number;
  readonly waitBudgetMs?: number;
  readonly secrets?: readonly string[];
  readonly chainQuery?: LocalQuery;
  readonly feedbackDraft?: LocalQuery;
  readonly approvalNotices?: () => ApprovalNotices;
  /** Host-global resource reader; never a fourth MCP tool. */
  readonly resourceRead?: ResourceReadOptions;
  /** Only the final projected response may publish resource references. */
  readonly outputResources?: ResourceReadOptions;
}

interface ResourceReadOptions {
  readonly session: ResourceSession;
  readonly instance: string;
  readonly signal?: AbortSignal;
  readonly observe?: ResourceObserver;
  readonly secrets?: readonly string[];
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
    const termination = resultTermination(result);
    return formatResult("search", options.instanceName, options.code, result, {
      ...(termination === undefined ? {} : { termination }),
      ...(options.truncate === undefined ? {} : { truncate: options.truncate }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    });
  } catch (error) {
    executionController.abort();
    return formatUnexpectedError(
      "search",
      options.instanceName,
      error,
      options,
      options.signal?.aborted
        ? {
            termination: {
              kind: "aborted",
              source: "cancellation",
              stage: "request",
              message: "Search cancelled",
            },
          }
        : undefined,
    );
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
  let httpAttempts = 0;
  let artifactReadSucceeded = false;
  let localQueryInvoked = false;
  const deliveryObservers = new WeakMap<object, DeliveryObserver>();
  const executionController = new AbortController();

  let reservation: WorkerReservation | undefined;
  let sandbox: CodemodeSandbox | undefined;
  const runtime = new ExecutionRuntime({
    signal: options.signal ?? executionController.signal,
    timeoutMs: options.timeoutMs ?? SANDBOX_TIMEOUT_MS,
    maxRequests,
    maxConcurrency,
    maxCumulativeBytes,
    ...(options.waitBudgetMs === undefined ? {} : { waitBudgetMs: options.waitBudgetMs }),
  });
  let summary: ExecutionSummary | undefined;
  let termination: ExecutionTermination | undefined;

  try {
    reservation = await pool.reserve({ signal: runtime.signal });
    sandbox = createSandbox(reservation, options.timeoutMs, []);
    const runRequest = createRequestRunner(
      options.executeRequest,
      runtime,
      maxConcurrency,
      (attempt) => {
        httpAttempts += attempt;
      },
      deliveryObservers,
    );
    const globals: StructuredGlobal[] = [
      {
        name: options.readContext ? "safelineBridge.request" : EXECUTE_GLOBAL_NAME,
        execute: (request, context) => runRequest(request, context.signal),
      },
      {
        name: SLEEP_GLOBAL_NAME,
        execute: (milliseconds) => runtime.sleep(milliseconds),
      },
      {
        name: BUDGET_GLOBAL_NAME,
        execute: () => runtime.budget(),
      },
    ];
    const readContext = options.readContext;
    if (readContext) {
      globals.push(
        {
          name: "safelineBridge.query",
          execute: (input, context) => runRequest(input, context.signal, readContext),
        },
        {
          name: "safelineBridge.capabilities",
          execute: async (_, context) =>
            capabilities((await readContext(context.signal)).operation),
        },
      );
    }
    const onLocalQuery = () => {
      localQueryInvoked = true;
    };
    if (options.chainQuery !== undefined)
      globals.push(...createChainGlobals(options.chainQuery, runtime, onLocalQuery));
    if (options.feedbackDraft !== undefined)
      globals.push(createFeedbackDraftGlobal(options.feedbackDraft, runtime, onLocalQuery));
    if (options.resourceRead !== undefined) {
      const artifactRead = createArtifactReadGlobal(options.resourceRead, runtime, () => {
        artifactReadSucceeded = true;
      });
      globals.push({
        name: ARTIFACT_READ_GLOBAL_NAME,
        execute: artifactRead.execute,
      });
    }
    const result = await executeStructuredSandbox(sandbox, options.code, {
      readHelpers: readContext !== undefined,
      signal: runtime.signal,
      timeoutMs: options.timeoutMs ?? SANDBOX_TIMEOUT_MS,
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      globals,
      deliveryObservers,
      runtime,
    });
    termination ??= runtime.termination;
    termination ??= resultTermination(result);
    summary = runtime.finish(termination);

    // A script that used artifact.read is recovering already-retained bytes.
    // Never snapshot that projection: a second resource would recurse and a
    // truncated chunk array would expose inconsistent payload/cursor pairs.
    const outputResources = localQueryInvoked
      ? undefined
      : artifactReadSucceeded
        ? options.resourceRead
        : options.outputResources;
    return formatResult("execute", options.instanceName, options.code, result, {
      ...options.approvalNotices?.(),
      requestCount: summary.requested,
      httpAttempts,
      executionSummary: summary,
      ...(termination === undefined ? {} : { termination }),
      ...(options.truncate === undefined ? {} : { truncate: options.truncate }),
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      ...(outputResources === undefined ? {} : { resources: outputResources }),
      readOccurred: artifactReadSucceeded,
    });
  } catch (error) {
    termination ??= runtime.termination;
    summary = runtime.finish(termination);
    return formatUnexpectedError("execute", options.instanceName, error, options, {
      requestCount: summary.requested,
      httpAttempts,
      executionSummary: summary,
      ...(termination === undefined ? {} : { termination }),
      ...(isApiExecutionError(runtime.signal.reason)
        ? { failure: executionFailurePayload(runtime.signal.reason, options.secrets).detail }
        : {}),
    });
  } finally {
    runtime.finish();
    runtime.close();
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
        "safeline.find",
        "Rank authorized catalog entries by English or Chinese terms, e.g. 攻击记录. Default limit 10.",
        FIND_SIGNATURE,
      ),
      declarationTool(
        "safeline.example",
        "Build a request template with missing inputs and local validation status. Never sends it.",
        EXAMPLE_SIGNATURE,
      ),
      declarationTool(
        "safeline.capabilities",
        "Check named read helpers and verified pagination on this instance.",
        CAPABILITIES_SIGNATURE,
      ),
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
  return (
    READ_DECLARATIONS +
    renderDeclarations({
      tools: [],
      globals: [
        declarationTool(
          "safeline.capabilities",
          "Keys include 'sites.list' and 'events.list'. Check available and required.",
          CAPABILITIES_SIGNATURE,
        ),
        declarationTool(
          "safeline.sites",
          "",
          ": { list: NamedRead; get(input: {id:number}): Promise<ReadResult> }",
        ),
        declarationTool("safeline.events", "", ": { list: NamedRead }"),
        declarationTool("safeline.rules", "", ": { list: NamedRead }"),
        declarationTool("safeline.system", "", ": { arch: NamedRead }"),
        declarationTool(
          "safeline.statistics",
          "",
          ": { attackBasic: NamedRead; attackAdvanced: NamedRead }",
        ),
        declarationTool(
          "safeline.query",
          "Read a search-verified readonly GET.",
          "(request: {method:'GET'; path:string; query?:object; headers?:object; requestApproval?:boolean}): Promise<ReadResult>",
        ),
        declarationTool(EXECUTE_GLOBAL_NAME, EXECUTE_DESCRIPTION, EXECUTE_SIGNATURE),
        declarationTool(
          SLEEP_GLOBAL_NAME,
          "Wait between bounded samples without Node timers. Reservations count against the execution and wait budgets; parallel waits share that budget.",
          SLEEP_SIGNATURE,
        ),
        declarationTool(
          BUDGET_GLOBAL_NAME,
          "Read this execution's current time, request, response-byte, wait and host-call budget. No network request or reservation.",
          BUDGET_SIGNATURE,
        ),
        declarationTool(
          ARTIFACT_READ_GLOBAL_NAME,
          "Read one bounded chunk of an output resource retained by the host. Each Base64 chunk decodes independently; offsets count stored bytes, not Base64 characters.",
          ARTIFACT_READ_SIGNATURE,
        ),
        declarationTool(
          FEEDBACK_DRAFT_GLOBAL_NAME,
          "Use feedback.draft to prepare a local issue draft for the selected instance. Omit diagnostics to skip local evidence. The user reviews, edits and submits manually. Nothing is sent automatically. Limit 4 calls per execution, 2 pending and 256 KiB total.",
          FEEDBACK_DRAFT_SIGNATURE,
        ),
      ],
    }) +
    "\nsafeline.paginate({method:'GET',path:'/api/open/events',query?,pageSize?,maxPages?}) returns a promise for {items,pagesFetched,complete,stopReason}. Check complete. Iterate safeline.pages(options) with for await for streaming. Requires pagination capability." +
    "\nchain.list(input: { instance?: string; since?: string; until?: string; outcome?: string; limit?: number; cursor?: string }): Promise<unknown>;\nchain.read(input: { callId: string; instance?: string; limit?: number; cursor?: string }): Promise<unknown>; // Local evidence only, max 8 queries / 256 KiB per execute. Use after multi-step work; never replays or approves. Missing evidence is unknown."
  );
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
      name: "safeline.find",
      description: "Rank visible operations",
      signature: FIND_SIGNATURE,
      execute: (args) => findOperations(catalog, assertApiCatalogFilter(args)),
    },
    {
      name: "safeline.example",
      description: "Build a local template",
      signature: EXAMPLE_SIGNATURE,
      spread: true,
      execute: (args) => {
        const [method, path] = args as [unknown, unknown];
        if (typeof method !== "string" || typeof path !== "string")
          throw new Error("Expected method and path");
        const op = operation(method, path);
        return op ? exampleFor(op, options.validateExample) : null;
      },
    },
    {
      name: "safeline.capabilities",
      description: "Inspect read support",
      signature: CAPABILITIES_SIGNATURE,
      execute: () => capabilities(operation),
    },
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

function createRequestRunner(
  executeRequest: RunExecuteSandboxOptions["executeRequest"],
  runtime: ExecutionRuntime,
  maxConcurrency: number,
  recordHttpAttempts: (attempt: number) => void,
  deliveryObservers: WeakMap<object, DeliveryObserver>,
) {
  const queue = new RequestQueue(maxConcurrency, runtime);
  return async (
    input: unknown,
    signal: AbortSignal,
    readContext?: RunExecuteSandboxOptions["readContext"],
  ) => {
    const facts = runtime.admitRequest();
    const requestSignal = AbortSignal.any([signal, runtime.signal]);
    let observedAttempts = 0;
    let lease: (() => void) | undefined;

    let responseObserver: DeliveryObserver | undefined;
    let streamedBytes = 0;
    const onHttpAttempt = (_attempt: number): void => {
      observedAttempts += 1;
      runtime.markUnknownDispatch(facts);
      recordHttpAttempts(1);
    };
    const onResponseBytes = (deltaBytes: number): void => {
      if (deltaBytes <= 0 || !Number.isFinite(deltaBytes)) {
        return;
      }
      streamedBytes += deltaBytes;
      runtime.markDispatched(facts);
      runtime.chargeResponse(deltaBytes);
    };

    try {
      lease = await queue.acquire(signal);
      const read = readContext
        ? prepareRead(input, (await readContext(requestSignal)).operation)
        : undefined;
      const response = await executeRequest(
        read ? read.request : input,
        requestSignal,
        onResponseBytes,
        onHttpAttempt,
        read ? `GET ${read.op.path}` : undefined,
      );
      responseObserver = response.observeDelivery;
      if (observedAttempts === 0) {
        recordHttpAttempts(response.httpAttempts ?? 0);
        if ((response.httpAttempts ?? 0) > 0) runtime.markDispatched(facts);
      }
      runtime.chargeResponse(Math.max(0, responseBytes(response) - streamedBytes));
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
      runtime.markDispatched(facts);
      const value = read ? normalizeRead(read.op, response.data) : { data: response.data };
      runtime.settleRequest({ success: true, dispatch: "dispatched" }, facts);
      if (responseObserver !== undefined) deliveryObservers.set(value, responseObserver);
      return value;
    } catch (error) {
      notifyDelivery(responseObserver, "response_discarded");
      const failure = executionFailurePayload(error);
      const original =
        typeof error === "object" && error !== null && "detail" in error ? error.detail : undefined;
      const observedDispatch = original === undefined ? undefined : failure.detail.dispatch;
      runtime.settleRequest(
        {
          success: false,
          dispatch:
            runtime.signal.aborted || observedDispatch === undefined
              ? facts.dispatch
              : observedDispatch,
          outcome:
            runtime.signal.aborted && facts.dispatch !== "not-dispatched"
              ? "unknown"
              : failure.detail.outcome,
        },
        facts,
      );
      throw error;
    } finally {
      lease?.();
    }
  };
}

function isRecordArgument(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resourceReadExecutionError(error: unknown): Error {
  if (error instanceof Error && error.name === "AbortError") return error;
  const code =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code.toLowerCase()
      : "";
  if (code.includes("range")) {
    return localExecutionError("invalid_resource_range", "Invalid resource range", {
      source: "local",
      stage: "validation",
    });
  }
  if (code.includes("chunk")) {
    return localExecutionError(
      "resource_requires_chunked_read",
      "Resource requires a chunked read",
      { source: "local", stage: "validation" },
    );
  }
  return localExecutionError("resource_unavailable", "Resource unavailable", {
    source: "local",
    stage: "validation",
  });
}

function createArtifactReadGlobal(
  options: ResourceReadOptions,
  runtime: ExecutionRuntime,
  onRead: () => void,
): CodemodeTool {
  return {
    name: ARTIFACT_READ_GLOBAL_NAME,
    description:
      "Read one bounded chunk of an output resource retained by the host. Each Base64 chunk decodes independently; offsets count stored bytes, not Base64 characters.",
    signature: ARTIFACT_READ_SIGNATURE,
    execute: async (args, context) => {
      if (!isRecordArgument(args) || typeof args["uri"] !== "string") {
        throw localExecutionError(
          "invalid_resource_range",
          "artifact.read requires { uri, offset?, length? }",
          { source: "local", stage: "validation" },
        );
      }
      let chunk: ResourceChunk;
      try {
        chunk = options.session.read(
          options.instance,
          args["uri"],
          args["offset"],
          args["length"],
          context.signal,
          options.observe,
        );
      } catch (error) {
        throw resourceReadExecutionError(error);
      }
      const checked = redactTextDetailed(chunk.data, "business", {
        secrets: bridgeSecretRefs(options.secrets),
        budget: BRIDGE_REDACTION_BUDGET,
      });
      if (checked.text !== chunk.data || checked.truncated) {
        throw localExecutionError("resource_unavailable", "Resource unavailable", {
          source: "local",
          stage: "validation",
        });
      }
      // Resource bytes consume the same per-execution response budget as API
      // bytes, but never the request count or HTTP-attempt count.
      runtime.chargeResponse(Buffer.byteLength(JSON.stringify(chunk), "utf8"));
      onRead();
      return chunk;
    },
  };
}

interface QueuedRequest {
  readonly signal: AbortSignal;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: unknown) => void;
  onAbort?: () => void;
}

class RequestQueue {
  readonly #runtime: ExecutionRuntime;
  readonly #queue: QueuedRequest[] = [];
  #inFlight = 0;

  constructor(
    readonly maxConcurrency: number,
    runtime: ExecutionRuntime,
  ) {
    this.#runtime = runtime;
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    if (this.#runtime.signal.aborted) {
      return Promise.reject(this.#runtime.signal.reason ?? signal.reason);
    }
    if (this.#inFlight < this.maxConcurrency && this.#queue.length === 0) {
      this.#inFlight += 1;
      this.#update();
      return Promise.resolve(() => this.release());
    }
    if (this.#queue.length >= this.#runtime.maxRequests) {
      return Promise.reject(
        localExecutionError(
          "request_queue_limit_exceeded",
          `Queued request limit exceeded: maximum ${this.#runtime.maxRequests} queued requests`,
          { source: "budget", stage: "budget" },
        ),
      );
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedRequest = { signal, resolve, reject };
      const onAbort = (): void => {
        const index = this.#queue.indexOf(waiter);
        if (index < 0) return;
        this.#queue.splice(index, 1);
        reject(this.#runtime.signal.reason ?? signal.reason);
        this.#update();
        this.#drain();
      };
      waiter.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
      this.#runtime.signal.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(waiter);
      this.#update();
    });
  }

  release(): void {
    if (this.#inFlight > 0) this.#inFlight -= 1;
    this.#drain();
    this.#update();
  }

  #drain(): void {
    while (this.#inFlight < this.maxConcurrency && !this.#runtime.signal.aborted) {
      const waiter = this.#queue.shift();
      if (waiter === undefined) return;
      this.#removeListeners(waiter);
      if (waiter.signal.aborted) {
        waiter.reject(waiter.signal.reason);
        continue;
      }
      this.#inFlight += 1;
      waiter.resolve(() => this.release());
    }
  }

  #removeListeners(waiter: QueuedRequest): void {
    if (waiter.onAbort === undefined) return;
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    this.#runtime.signal.removeEventListener("abort", waiter.onAbort);
  }

  #update(): void {
    this.#runtime.setConcurrency(this.#inFlight);
  }
}

interface StructuredGlobal {
  readonly name: string;
  readonly execute: CodemodeTool["execute"];
}

type StructuredSandboxResult = CodemodeResult & { readonly hostFailure?: ApiExecutionFailure };

const BRIDGE_REDACTION_BUDGET: Partial<RedactionBudget> = {
  maxTextChars: BRIDGE_TEXT_BUDGET_CHARS,
};

function bridgeSecretRefs(secrets: readonly string[] | undefined): readonly SecretRef[] {
  if (secrets === undefined) return [];
  const refs: SecretRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < secrets.length; index += 1) {
    const value = secrets[index];
    if (value === undefined || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    refs.push({ value, id: `bridge-${String(index)}` });
  }
  return refs;
}

async function executeStructuredSandbox(
  sandbox: CodemodeSandbox,
  code: string,
  options: {
    readonly readHelpers: boolean;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly secrets?: readonly string[];
    readonly globals: readonly StructuredGlobal[];
    readonly deliveryObservers?: WeakMap<object, DeliveryObserver>;
    readonly runtime: ExecutionRuntime;
  },
): Promise<StructuredSandboxResult> {
  const globals = new Map(options.globals.map((global) => [global.name, global]));
  const pending = new Map<
    number,
    { readonly controller: AbortController; readonly release: () => void }
  >();
  const delivered = new Map<
    number,
    {
      readonly id: number;
      readonly outcome: CodemodeOutcome;
      readonly detail?: ApiExecutionFailure;
      readonly observer?: DeliveryObserver;
    }
  >();
  const hostFailures = new Map<number, ApiExecutionFailure>();
  const bridgeSecrets = bridgeSecretRefs(options.secrets);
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
    try {
      run.deliver(first, Date.now(), outcome.id, outcome.outcome);
      notifyDelivery(outcome.observer, "bridge_submitted");
    } catch (error) {
      notifyDelivery(outcome.observer, "response_discarded");
      throw error;
    }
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

  run = sandbox.start(options.readHelpers ? READ_BOOTSTRAP : code, {
    ...(options.readHelpers ? { store: { scriptBody: code } } : {}),
    startedAt: Date.now(),
    seed: 0,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    globals: options.globals.map(({ name }) => ({ name })),
    onCall: (call) => {
      const controller = new AbortController();
      let release: () => void;
      try {
        release = options.runtime.admitGlobal();
      } catch (error) {
        const currentSequence = ++issuedSequence;
        deliveryOrder.push(currentSequence);
        delivered.set(currentSequence, {
          id: call.id,
          outcome: {
            ok: false,
            message: error instanceof Error ? error.message : "Host call rejected",
          },
        });
        deliverNext();
        return;
      }
      pending.set(call.id, { controller, release });
      const currentSequence = ++issuedSequence;
      deliveryOrder.push(currentSequence);
      const onAbort = (): void => controller.abort(options.signal.reason);
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) controller.abort(options.signal.reason);
      const global = globals.get(call.name);
      if (global === undefined) {
        pending.delete(call.id);
        release();
        options.signal.removeEventListener("abort", onAbort);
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
            const observer =
              typeof value === "object" && value !== null
                ? options.deliveryObservers?.get(value)
                : undefined;
            const item = pending.get(call.id);
            if (item === undefined) {
              notifyDelivery(observer, "response_discarded");
              return;
            }
            pending.delete(call.id);
            item.release();
            options.signal.removeEventListener("abort", onAbort);
            delivered.set(currentSequence, {
              id: call.id,
              ...(observer === undefined ? {} : { observer }),
              outcome: {
                ok: true,
                value: redactBridgeValue(value, bridgeSecrets),
              },
            });
            deliverNext();
          },
          (error: unknown) => {
            const item = pending.get(call.id);
            if (item === undefined) return;
            pending.delete(call.id);
            item.release();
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
  try {
    let result: StructuredSandboxResult = await run.result;
    if (
      !result.ok &&
      result.error.kind === "aborted" &&
      isApiExecutionError(options.signal.reason)
    ) {
      result = {
        ...result,
        hostFailure: executionFailurePayload(options.signal.reason, options.secrets).detail,
      };
    }
    if (!result.ok && result.error.kind === "script") {
      const detail = result.during === undefined ? undefined : hostFailures.get(result.during.seq);
      if (
        detail !== undefined &&
        result.error.name === "Error" &&
        result.error.message === detail.message
      ) {
        result = { ...result, hostFailure: detail };
      }
    }
    return result;
  } finally {
    for (const outcome of delivered.values())
      notifyDelivery(outcome.observer, "response_discarded");
    delivered.clear();
    for (const pendingCall of pending.values()) pendingCall.release();
    pending.clear();
  }
}

function resultTermination(result: StructuredSandboxResult): ExecutionTermination | undefined {
  if (result.ok) return undefined;
  const failure = result.hostFailure;
  if (failure !== undefined) {
    return {
      kind: failure.kind,
      source: failure.source,
      stage: failure.stage,
      message: failure.message,
    };
  }
  if (result.error.kind === "timeout" || result.error.kind === "aborted") {
    return {
      kind: result.error.kind,
      source: result.error.kind === "timeout" ? "sandbox" : "cancellation",
      stage: result.error.kind === "timeout" ? "script" : "request",
      message: result.error.message,
    };
  }
  return undefined;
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
  code: string,
  result: CodemodeResult,
  extras: ApprovalNotices & {
    readonly requestCount?: number;
    readonly httpAttempts?: number;
    readonly executionSummary?: ExecutionSummary;
    readonly termination?: ExecutionTermination;
    readonly truncate?: boolean;
    readonly secrets?: readonly string[];
    readonly resources?: ResourceReadOptions;
    readonly readOccurred?: boolean;
  },
): FormattedOutput {
  const counts = {
    instance: instanceName,
    mode,
    ...(extras.approvalUnavailable === true ? { approvalUnavailable: true as const } : {}),
    ...(extras.approvalIgnored === true ? { approvalIgnored: true as const } : {}),
    ...(extras.requestCount === undefined ? {} : { requestCount: extras.requestCount }),
    ...(extras.httpAttempts === undefined ? {} : { httpAttempts: extras.httpAttempts }),
    ...(extras.executionSummary === undefined ? {} : { executionSummary: extras.executionSummary }),
    ...(extras.termination === undefined ? {} : { termination: extras.termination }),
    ...(extras.truncate === undefined ? {} : { truncate: extras.truncate }),
    ...(extras.secrets === undefined ? {} : { secrets: extras.secrets }),
  } as const;
  // Advisory only. Never run a returned function or infer failure from a zero request count.
  const likelyWrapper =
    result.ok &&
    result.value === undefined &&
    result.output.length === 0 &&
    !extras.requestCount &&
    !extras.termination &&
    /^\s*(?:async\s*)?\(\s*\)\s*=>\s*\{/.test(code) &&
    /\}\s*;?$/.test(code.trimEnd());
  const input = {
    ...counts,
    ok: result.ok,
    ...(likelyWrapper
      ? {
          hints: [
            {
              code: "UNINVOKED_FUNCTION",
              message:
                "The script appears to define an arrow function without calling it. Supply the body directly with a top-level return.",
              example: "return await safeline.capabilities();",
            },
          ],
        }
      : {}),
    ...(result.ok && result.value !== undefined ? { value: result.value } : {}),
    logs: collectLogs(result.output),
    ...(result.ok ? {} : { error: scriptErrorPayload(result) }),
    ...(extras.resources === undefined
      ? {}
      : { resources: { ...extras.resources, allowOffload: !extras.readOccurred } }),
  };
  const formatted = formatAndTruncateOutput(input);
  if (
    result.ok &&
    extras.readOccurred === true &&
    formatted.structuredContent["truncated"] === true
  ) {
    return formatAndTruncateOutput({
      ...counts,
      ok: false,
      logs: collectLogs(result.output),
      error: {
        kind: "resource_read_output_limit",
        message:
          "Resource read output cannot be returned intact; return a smaller projection without media",
      },
    });
  }
  return formatted;
}

function formatUnexpectedError(
  mode: "search" | "execute",
  instanceName: string,
  error: unknown,
  options: {
    readonly truncate?: boolean;
    readonly secrets?: readonly string[];
    readonly approvalNotices?: () => ApprovalNotices;
  },
  counts?: {
    readonly requestCount?: number;
    readonly httpAttempts?: number;
    readonly executionSummary?: ExecutionSummary;
    readonly termination?: ExecutionTermination;
    readonly failure?: ApiExecutionFailure;
  },
): FormattedOutput {
  return formatAndTruncateOutput({
    instance: instanceName,
    mode,
    ok: false,
    ...options.approvalNotices?.(),
    logs: [],
    error:
      counts?.termination === undefined
        ? { kind: "sandbox", message: safeErrorMessage(error) }
        : {
            kind: counts.termination.kind,
            message: counts.termination.message,
            detail:
              counts.failure ??
              localExecutionError(counts.termination.kind, counts.termination.message, {
                source: counts.termination.source,
                stage: counts.termination.stage,
                dispatch: "unknown",
                outcome: "unknown",
              }).detail,
          },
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

/**
 * Defensively redacts host-global results before they re-enter QuickJS. The
 * manager already applies field/secret redaction; this second boundary catches
 * values produced by other host globals and any future regression. It must
 * never throw into the guest: a failure yields the fixed marker.
 */
function redactBridgeValue(value: unknown, secrets: readonly SecretRef[]): unknown {
  try {
    return redactValue(value, "business", {
      secrets,
      budget: BRIDGE_REDACTION_BUDGET,
    });
  } catch {
    return "[REDACTED]";
  }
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

function createLocalQueryRunner(
  kind: "chain" | "feedback",
  runtime: ExecutionRuntime,
  onInvoke: () => void,
): (invoke: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>> {
  const maxCalls = kind === "chain" ? 8 : 4;
  const errorKind = kind === "chain" ? "chain_query_limit" : "feedback_draft_limit";
  let calls = 0;
  let bytes = 0;
  let pending = 0;
  return async (invoke) => {
    onInvoke();
    if (++calls > maxCalls || pending >= 2)
      throw localExecutionError(errorKind, `Local ${kind} query budget exceeded`, {
        source: "budget",
        stage: "budget",
      });
    pending++;
    try {
      const result = await invoke();
      const size = Buffer.byteLength(JSON.stringify(result), "utf8");
      bytes += size;
      if (bytes > 256 * 1024)
        throw localExecutionError(errorKind, `Local ${kind} byte budget exceeded`, {
          source: "budget",
          stage: "budget",
        });
      runtime.chargeResponse(size);
      return result;
    } finally {
      pending--;
    }
  };
}

function createChainGlobals(query: LocalQuery, runtime: ExecutionRuntime, onInvoke: () => void) {
  const run = createLocalQueryRunner("chain", runtime, onInvoke);
  return (["list", "read"] as const).map((action) => ({
    name: `chain.${action}`,
    execute: (args: unknown, context: { readonly signal: AbortSignal }) =>
      run(() => {
        if (!isRecordArgument(args) || Object.hasOwn(args, "action"))
          throw localExecutionError("invalid_chain_query", "Invalid chain query");
        return query({ ...args, action }, context.signal);
      }),
  }));
}

function createFeedbackDraftGlobal(
  draft: LocalQuery,
  runtime: ExecutionRuntime,
  onInvoke: () => void,
): StructuredGlobal {
  const run = createLocalQueryRunner("feedback", runtime, onInvoke);
  return {
    name: FEEDBACK_DRAFT_GLOBAL_NAME,
    execute: (args: unknown, context: { readonly signal: AbortSignal }) =>
      run(() => {
        if (!isRecordArgument(args) || Object.hasOwn(args, "instance"))
          throw localExecutionError("invalid_feedback_draft", "Invalid feedback draft input");
        return draft(args, context.signal);
      }),
  };
}
