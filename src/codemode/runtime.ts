import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
  ApiExecutionError,
  type ExecutionSource,
  type ExecutionStage,
  isApiExecutionError,
  localExecutionError,
} from "../execution/results.js";

export const EXECUTION_TIMEOUT_MS = 60_000;
export const MAX_EXECUTE_REQUESTS = 50;
export const MAX_EXECUTE_CONCURRENCY = 4;
export const MAX_CUMULATIVE_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_GLOBAL_CALLS = 256;
const MAX_PENDING_GLOBAL_CALLS = 64;
const MAX_WAIT_CALLS = 100;
export const MAX_WAIT_MS = 30_000;
export const DEFAULT_WAIT_BUDGET_MS = 15_000;

export interface RuntimeBudgetSnapshot {
  readonly remainingTimeMs: number;
  readonly remainingRequests: number;
  readonly remainingResponseBytes: number;
  readonly remainingWaitMs: number;
  readonly remainingWaitCalls: number;
  readonly maxConcurrentRequests: number;
  readonly availableRequestSlots: number;
  readonly remainingHostCalls: number;
}

export interface ExecutionTermination {
  readonly kind: string;
  readonly source: ExecutionSource;
  readonly stage: ExecutionStage;
  readonly message: string;
}

export interface ExecutionRuntimeOptions {
  readonly timeoutMs?: number;
  readonly maxRequests?: number;
  readonly maxConcurrency?: number;
  readonly maxCumulativeBytes?: number;
  readonly maxGlobalCalls?: number;
  readonly maxPendingCalls?: number;
  readonly maxWaitCalls?: number;
  readonly waitBudgetMs?: number;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

interface RequestFacts {
  dispatch: "not-dispatched" | "dispatched" | "unknown";
  settled: boolean;
}

interface MutableSummary {
  requested: number;
  dispatched: number;
  unknownDispatch: number;
  succeeded: number;
  failed: number;
  unknown: number;
  unsettled: number;
  waits: number;
  waitMsReserved: number;
  waitMsCompleted: number;
}

export interface ExecutionSummary extends MutableSummary {
  readonly notDispatched: number;
  readonly waitBudgetMs: number;
}

export interface ApiResultFacts {
  readonly success: boolean;
  readonly dispatch?: "not-dispatched" | "dispatched" | "unknown";
  readonly outcome?: "failure" | "unknown";
}

/** Per-execution accounting. The summary freezes before late host promises can settle. */
export class ExecutionRuntime {
  readonly #timeoutMs: number;
  readonly #maxRequests: number;
  readonly #maxConcurrency: number;
  readonly #maxCumulativeBytes: number;
  readonly #maxGlobalCalls: number;
  readonly #maxPendingCalls: number;
  readonly #maxWaitCalls: number;
  readonly #waitBudgetMs: number;
  readonly #now: () => number;
  readonly #wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #externalSignal: AbortSignal;
  readonly #controller = new AbortController();
  readonly #pendingRequests = new Set<RequestFacts>();
  readonly #requestConcurrency = { inFlight: 0 };
  readonly #summary: MutableSummary = {
    requested: 0,
    dispatched: 0,
    unknownDispatch: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    unsettled: 0,
    waits: 0,
    waitMsReserved: 0,
    waitMsCompleted: 0,
  };
  readonly #onExternalAbort: () => void;
  #globalCalls = 0;
  #pendingCalls = 0;
  #cumulativeBytes = 0;
  #finished = false;
  #termination: ExecutionTermination | undefined;
  #started: number;
  #lastNow = 0;

  constructor(options: ExecutionRuntimeOptions) {
    this.#timeoutMs = options.timeoutMs ?? EXECUTION_TIMEOUT_MS;
    this.#maxRequests = options.maxRequests ?? MAX_EXECUTE_REQUESTS;
    this.#maxConcurrency = options.maxConcurrency ?? MAX_EXECUTE_CONCURRENCY;
    this.#maxCumulativeBytes = options.maxCumulativeBytes ?? MAX_CUMULATIVE_RESPONSE_BYTES;
    this.#maxGlobalCalls = options.maxGlobalCalls ?? MAX_GLOBAL_CALLS;
    this.#maxPendingCalls = options.maxPendingCalls ?? MAX_PENDING_GLOBAL_CALLS;
    this.#maxWaitCalls = options.maxWaitCalls ?? MAX_WAIT_CALLS;
    this.#waitBudgetMs = options.waitBudgetMs ?? DEFAULT_WAIT_BUDGET_MS;
    this.#now = options.now ?? (() => performance.now());
    this.#wait =
      options.wait ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
    this.#externalSignal = options.signal;
    this.#onExternalAbort = () => {
      const reason: unknown = this.#externalSignal.reason;
      const termination = isApiExecutionError(reason)
        ? {
            kind: reason.detail.kind,
            source: reason.detail.source,
            stage: reason.detail.stage,
            message: reason.detail.message,
          }
        : {
            kind: "aborted",
            source: "cancellation" as const,
            stage: "request" as const,
            message: "Execution aborted by client or host",
          };
      this.#stop(termination, reason);
    };
    this.#started = this.#monotonicNow();
    this.#timer = setTimeout(() => {
      const error = new ApiExecutionError({
        kind: "timeout",
        source: "sandbox",
        stage: "request",
        dispatch: "unknown",
        outcome: "unknown",
        message: `Execution timed out after ${this.#timeoutMs} ms`,
        retry: { later: false, replay: "unknown" },
      });
      this.#stop(
        {
          kind: "timeout",
          source: "sandbox",
          stage: "request",
          message: error.message,
        },
        error,
      );
    }, this.#timeoutMs);
    this.#timer.unref?.();
    this.#externalSignal.addEventListener("abort", this.#onExternalAbort, { once: true });
    if (this.#externalSignal.aborted) this.#onExternalAbort();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get remainingTimeMs(): number {
    return Math.max(0, Math.ceil(this.#timeoutMs - (this.#monotonicNow() - this.#started)));
  }

  get maxRequests(): number {
    return this.#maxRequests;
  }

  get termination(): ExecutionTermination | undefined {
    return this.#termination;
  }

  get remainingWaitMs(): number {
    const used = this.#summary.waitMsCompleted + this.#summary.waitMsReserved;
    return Math.max(0, this.#waitBudgetMs - Math.ceil(used));
  }

  admitGlobal(): () => void {
    this.#assertActive();
    if (this.#globalCalls >= this.#maxGlobalCalls) {
      this.#terminate({
        kind: "host_call_limit_exceeded",
        source: "budget",
        stage: "budget",
        message: `Host call limit exceeded: maximum ${this.#maxGlobalCalls} calls per execution`,
      });
    }
    if (this.#pendingCalls >= this.#maxPendingCalls) {
      this.#terminate({
        kind: "pending_call_limit_exceeded",
        source: "budget",
        stage: "budget",
        message: `Pending host call limit exceeded: maximum ${this.#maxPendingCalls} calls`,
      });
    }
    this.#globalCalls += 1;
    this.#pendingCalls += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#pendingCalls = Math.max(0, this.#pendingCalls - 1);
    };
  }

  async sleep(rawMilliseconds: unknown): Promise<void> {
    this.#assertActive();
    if (typeof rawMilliseconds !== "number" || !Number.isSafeInteger(rawMilliseconds)) {
      throw localExecutionError(
        "invalid_wait",
        "runtime.sleep(ms) requires a non-negative safe integer",
        { source: "local", stage: "validation" },
      );
    }
    if (rawMilliseconds < 0 || rawMilliseconds > MAX_WAIT_MS) {
      throw localExecutionError(
        "invalid_wait",
        `runtime.sleep(ms) must be between 0 and ${MAX_WAIT_MS} milliseconds`,
        { source: "local", stage: "validation" },
      );
    }
    if (this.#summary.waits >= this.#maxWaitCalls) {
      this.#terminate({
        kind: "wait_call_limit_exceeded",
        source: "budget",
        stage: "budget",
        message: `Wait call limit exceeded: maximum ${this.#maxWaitCalls} waits per execution`,
      });
    }
    if (rawMilliseconds > this.remainingWaitMs || rawMilliseconds > this.remainingTimeMs) {
      this.#terminate({
        kind: "wait_budget_exceeded",
        source: "budget",
        stage: "budget",
        message: `Wait of ${rawMilliseconds} ms exceeds the remaining ${this.remainingWaitMs} ms wait budget or ${this.remainingTimeMs} ms execution budget`,
      });
    }

    this.#summary.waits += 1;
    this.#summary.waitMsReserved += rawMilliseconds;
    const started = this.#monotonicNow();
    let reserved = true;
    try {
      await this.#wait(rawMilliseconds, this.signal);
      const elapsed = this.#monotonicNow() - started;
      this.#summary.waitMsReserved = Math.max(0, this.#summary.waitMsReserved - rawMilliseconds);
      reserved = false;
      this.#summary.waitMsCompleted += elapsed;
    } finally {
      if (reserved) {
        this.#summary.waitMsReserved = Math.max(0, this.#summary.waitMsReserved - rawMilliseconds);
      }
    }
  }

  budget(): RuntimeBudgetSnapshot {
    this.#assertActive();
    return {
      remainingTimeMs: this.remainingTimeMs,
      remainingRequests: Math.max(0, this.#maxRequests - this.#summary.requested),
      remainingResponseBytes: Math.max(0, this.#maxCumulativeBytes - this.#cumulativeBytes),
      remainingWaitMs: this.remainingWaitMs,
      remainingWaitCalls: Math.max(0, this.#maxWaitCalls - this.#summary.waits),
      maxConcurrentRequests: this.#maxConcurrency,
      availableRequestSlots: Math.max(0, this.#maxConcurrency - this.#requestConcurrency.inFlight),
      remainingHostCalls: Math.max(0, this.#maxGlobalCalls - this.#globalCalls),
    };
  }

  admitRequest(): RequestFacts {
    this.#assertActive();
    if (this.#summary.requested >= this.#maxRequests) {
      throw localExecutionError(
        "request_limit_exceeded",
        `Request limit exceeded: maximum ${this.#maxRequests} requests per execution`,
        { source: "budget", stage: "budget" },
      );
    }
    this.#summary.requested += 1;
    this.#summary.unsettled += 1;
    const facts: RequestFacts = { dispatch: "not-dispatched", settled: false };
    this.#pendingRequests.add(facts);
    return facts;
  }

  markDispatched(facts: RequestFacts): void {
    if (this.#finished || facts.dispatch === "dispatched") return;
    if (facts.dispatch === "unknown") this.#summary.unknownDispatch -= 1;
    facts.dispatch = "dispatched";
    this.#summary.dispatched += 1;
  }

  markUnknownDispatch(facts: RequestFacts): void {
    if (this.#finished || facts.dispatch !== "not-dispatched") return;
    facts.dispatch = "unknown";
    this.#summary.unknownDispatch += 1;
  }

  settleRequest(result: ApiResultFacts, facts: RequestFacts): void {
    if (this.#finished || facts.settled) return;
    if (result.dispatch === "not-dispatched") {
      if (facts.dispatch === "dispatched") this.#summary.dispatched -= 1;
      if (facts.dispatch === "unknown") this.#summary.unknownDispatch -= 1;
      facts.dispatch = "not-dispatched";
    } else if (result.dispatch === "dispatched") {
      this.markDispatched(facts);
    } else if (result.dispatch === "unknown") {
      this.markUnknownDispatch(facts);
    }
    facts.settled = true;
    this.#pendingRequests.delete(facts);
    this.#summary.unsettled -= 1;
    if (result.success) {
      if (result.dispatch !== "dispatched") {
        throw new Error("A request cannot succeed without dispatch");
      }
      this.#summary.succeeded += 1;
    } else if (result.outcome === "unknown") {
      this.#summary.unknown += 1;
    } else {
      this.#summary.failed += 1;
    }
  }

  chargeResponse(deltaBytes: number): void {
    if (this.#finished || deltaBytes <= 0 || !Number.isFinite(deltaBytes)) return;
    this.#cumulativeBytes += deltaBytes;
    if (this.#cumulativeBytes <= this.#maxCumulativeBytes) return;
    this.#terminate({
      kind: "response_budget_exceeded",
      source: "budget",
      stage: "budget",
      message: `Cumulative response size limit exceeded: maximum ${this.#maxCumulativeBytes} bytes`,
    });
  }

  setConcurrency(inFlight: number): void {
    this.#requestConcurrency.inFlight = inFlight;
  }

  finish(termination?: ExecutionTermination): ExecutionSummary {
    if (this.#finished) return this.#snapshot();
    this.#termination ??= termination;
    if (termination !== undefined) this.#settlePending();
    this.#finished = true;
    return this.#snapshot();
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#externalSignal.removeEventListener("abort", this.#onExternalAbort);
    if (!this.#controller.signal.aborted) this.#controller.abort();
  }

  #settlePending(): void {
    for (const facts of this.#pendingRequests) {
      this.settleRequest(
        {
          success: false,
          dispatch: facts.dispatch,
          outcome: facts.dispatch === "not-dispatched" ? "failure" : "unknown",
        },
        facts,
      );
    }
  }

  #snapshot(): ExecutionSummary {
    return {
      ...this.#summary,
      notDispatched:
        this.#summary.requested - this.#summary.dispatched - this.#summary.unknownDispatch,
      waitBudgetMs: this.#waitBudgetMs,
    };
  }

  #assertActive(): void {
    if (this.#finished || this.signal.aborted) {
      throw (
        this.signal.reason ?? localExecutionError("execution_finished", "Execution has finished")
      );
    }
  }

  #terminate(termination: ExecutionTermination): never {
    const error = new ApiExecutionError({
      kind: termination.kind,
      source: termination.source,
      stage: termination.stage,
      dispatch: "unknown",
      outcome: "unknown",
      message: termination.message,
      retry: { later: false, replay: "unknown" },
    });
    this.#stop(termination, error);
    throw error;
  }

  #stop(termination: ExecutionTermination, reason: unknown): void {
    if (this.#finished) return;
    this.#termination ??= termination;
    if (!this.#controller.signal.aborted) this.#controller.abort(reason);
  }

  #monotonicNow(): number {
    this.#lastNow = Math.max(this.#lastNow, this.#now());
    return this.#lastNow;
  }
}
