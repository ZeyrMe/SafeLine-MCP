import { Buffer } from "node:buffer";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  type CallToolResult,
  type InputRequiredResult,
  inputRequired,
  type Server,
  type ServerContext,
} from "@modelcontextprotocol/server";

import type { ApprovalChannel, ApprovalForm } from "../approval/contracts.js";
import {
  ApiExecutionError,
  isApiExecutionError,
  localExecutionError,
} from "../execution/results.js";
import { ToolCallTracker } from "./tool-call-tracker.js";

class AbandonedApproval extends ApiExecutionError {}

export function isAbandonedApproval(error: unknown): boolean {
  return error instanceof AbandonedApproval;
}

export interface ApprovalWork {
  readonly result: CallToolResult;
  deliver(): void;
  abandon(): void;
}

export interface ApprovalConnectionOptions {
  readonly callTracker?: ToolCallTracker;
  /** Test-only logical-call lifetime. Production uses the fixed 60 s default. */
  readonly testLogicalTimeoutMs?: number;
  /** Maximum retained jobs, including held executions awaiting another round. */
  readonly maxJobs?: number;
}

const DEFAULT_LOGICAL_TIMEOUT_MS = 60_000;
const ABORT_CLEANUP_MS = 250;
const DEFAULT_MAX_JOBS = 36;
const MAX_PENDING_PER_CALL = 4;
const MAX_ARGUMENT_BYTES = 4 * 1024 * 1024;
const MAX_ARGUMENT_NODES = MAX_ARGUMENT_BYTES + 1;
const MAX_ARGUMENT_DEPTH = 128;
const MAX_APPROVAL_ID_CHARS = 200;
const DEFAULT_APPROVAL_WAIT_MS = 30_000;
const LEGACY_FORM_REVISION = "2025-06-18";
const MODERN_REVISION = "2026-07-28";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const OPAQUE_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const INVALID_STATE_MESSAGE = "Invalid or expired approval state";

interface PendingPrompt {
  readonly approvalId: string;
  readonly form: ApprovalForm;
  readonly signal: AbortSignal;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: ApiExecutionError) => void;
  readonly onAbort: () => void;
  settled: boolean;
}

interface Round {
  readonly token: string;
  readonly job: Job;
  readonly prompt: PendingPrompt;
  readonly expiresAt: number;
  claimed: boolean;
}

interface Job {
  readonly id: string;
  readonly controller: AbortController;
  readonly toolName: string;
  readonly argumentsFingerprint: string;
  readonly sessionBinding: string;
  readonly expiresAt: number;
  readonly queue: PendingPrompt[];
  readonly timer: ReturnType<typeof setTimeout>;
  work: ApprovalWork | undefined;
  wake: (() => void) | undefined;
  presented: PendingPrompt | undefined;
  roundToken: string | undefined;
  terminalError: ApiExecutionError | undefined;
  settled: boolean;
  delivered: boolean;
  abandoned: boolean;
  abandonOnSettle: boolean;
  closed: boolean;
  formAvailable: boolean;
  activeRuns: number;
  currentContext: ServerContext | undefined;
}

interface ApprovalFormResult {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: { readonly confirm: true };
}

/**
 * One approval adapter per MCP connection. It owns only the jobs created on that
 * connection and never reaches into the instance manager, transport, or another
 * connection's resources.
 */
export class ApprovalConnection {
  readonly #callTracker: ToolCallTracker;
  readonly #logicalTimeoutMs: number;
  readonly #maxJobs: number;
  readonly #connectionId = randomUUID();
  readonly #jobs = new Map<string, Job>();
  readonly #rounds = new Map<string, Round>();
  #closed = false;

  constructor(options: ApprovalConnectionOptions = {}) {
    this.#callTracker = options.callTracker ?? new ToolCallTracker();
    const timeout = options.testLogicalTimeoutMs ?? DEFAULT_LOGICAL_TIMEOUT_MS;
    if (!Number.isInteger(timeout) || timeout < 1) {
      throw new RangeError("Approval logical timeout must be a positive integer");
    }
    const maxJobs = options.maxJobs ?? DEFAULT_MAX_JOBS;
    if (!Number.isInteger(maxJobs) || maxJobs < 1) {
      throw new RangeError("Approval job limit must be a positive integer");
    }
    this.#logicalTimeoutMs = timeout;
    this.#maxJobs = maxJobs;
  }

  /** SDK `requestState.verify` hook. Synchronous lookup; the handler claims later. */
  verifyState(state: string, ctx: ServerContext): string {
    if (
      !isOpaqueState(state) ||
      ctx.mcpReq.method !== "tools/call" ||
      ctx.mcpReq.envelope === undefined
    ) {
      throw invalidStateHookError();
    }
    const round = this.#rounds.get(state);
    if (
      round === undefined ||
      round.claimed ||
      round.expiresAt <= Date.now() ||
      round.job.expiresAt <= Date.now() ||
      round.job.closed ||
      round.job.settled ||
      round.job.sessionBinding !== this.#sessionBinding(ctx)
    ) {
      throw invalidStateHookError();
    }
    return state;
  }

  /** Reject any approval round-trip material on tools that never approve. */
  rejectUnexpectedInput(ctx: ServerContext): void {
    if (
      ctx.mcpReq.requestState() !== undefined ||
      ctx.mcpReq.inputResponses !== undefined ||
      ctx.mcpReq.droppedInputResponseKeys !== undefined
    ) {
      throw approvalError(
        "approval_invalid_state",
        "Approval state and input responses are not valid for this tool",
      );
    }
  }

  async run(
    server: Server,
    ctx: ServerContext,
    identity: { readonly name: string; readonly arguments: unknown },
    start: (channel: ApprovalChannel, signal: AbortSignal) => Promise<ApprovalWork>,
  ): Promise<CallToolResult | InputRequiredResult> {
    if (this.#closed) {
      throw approvalError("approval_cancelled", "Approval connection is closed");
    }
    if (ctx.mcpReq.method !== "tools/call") {
      throw approvalError("approval_invalid_state", "Approval state requires tools/call");
    }

    const argumentsFingerprint = fingerprintArguments(identity.arguments);
    const token = ctx.mcpReq.requestState<string>();
    if (token !== undefined) {
      return await this.#resume(server, ctx, identity, argumentsFingerprint, token);
    }
    return await this.#start(server, ctx, identity, argumentsFingerprint, start);
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const job of [...this.#jobs.values()]) {
      this.#terminateJob(job, cancelledExecution(), "abandon");
    }
  }

  async #start(
    server: Server,
    ctx: ServerContext,
    identity: { readonly name: string; readonly arguments: unknown },
    argumentsFingerprint: string,
    start: (channel: ApprovalChannel, signal: AbortSignal) => Promise<ApprovalWork>,
  ): Promise<CallToolResult | InputRequiredResult> {
    if (ctx.mcpReq.signal.aborted) {
      throw approvalError("approval_cancelled", "Request was cancelled before execution");
    }
    if (
      ctx.mcpReq.inputResponses !== undefined ||
      ctx.mcpReq.droppedInputResponseKeys !== undefined
    ) {
      throw approvalError(
        "approval_invalid_state",
        "Approval input responses require a valid request state",
      );
    }
    if (this.#jobs.size >= this.#maxJobs) {
      throw approvalError("approval_capacity", "Approval job limit reached");
    }

    const expiresAt = Date.now() + this.#logicalTimeoutMs;
    const controller = new AbortController();
    let job: Job;
    const timer = setTimeout(() => {
      this.#expireJob(job);
    }, this.#logicalTimeoutMs);
    timer.unref?.();

    const channel = this.#createChannel(() => job);
    job = {
      id: randomUUID(),
      controller,
      toolName: identity.name,
      argumentsFingerprint,
      sessionBinding: this.#sessionBinding(ctx),
      expiresAt,
      queue: [],
      timer,
      work: undefined,
      wake: undefined,
      presented: undefined,
      roundToken: undefined,
      terminalError: undefined,
      settled: false,
      delivered: false,
      abandoned: false,
      abandonOnSettle: false,
      closed: false,
      formAvailable: this.#formAvailable(server, ctx),
      activeRuns: 1,
      currentContext: ctx,
    };
    this.#jobs.set(job.id, job);
    void this.#callTracker
      .run(async () => {
        const work = await start(channel, controller.signal);
        this.#onWorkResolved(job, work);
      })
      .catch((error: unknown) => this.#onWorkRejected(job, error));

    return await this.#drive(ctx, job, ctx.mcpReq.signal);
  }

  async #resume(
    server: Server,
    ctx: ServerContext,
    identity: { readonly name: string; readonly arguments: unknown },
    argumentsFingerprint: string,
    token: string,
  ): Promise<CallToolResult | InputRequiredResult> {
    if (!isOpaqueState(token) || ctx.mcpReq.envelope === undefined) {
      throw invalidStateRunError();
    }

    const round = this.#rounds.get(token);
    if (round === undefined) {
      throw invalidStateRunError();
    }
    const job = round.job;
    if (
      round.claimed ||
      job.closed ||
      job.settled ||
      job.expiresAt <= Date.now() ||
      job.sessionBinding !== this.#sessionBinding(ctx) ||
      job.toolName !== identity.name ||
      job.argumentsFingerprint !== argumentsFingerprint
    ) {
      throw invalidStateRunError();
    }
    if (job.activeRuns !== 0) {
      throw invalidStateRunError();
    }
    if (ctx.mcpReq.signal.aborted) {
      const error = cancelledExecution();
      this.#terminateJob(job, error, "abandon");
      throw new AbandonedApproval(error.detail);
    }

    const responses = ctx.mcpReq.inputResponses;
    const dropped = ctx.mcpReq.droppedInputResponseKeys;
    if (dropped !== undefined || responses === undefined || !isPlainRecord(responses)) {
      return await this.#recoverInvalidResponse(
        server,
        ctx,
        job,
        approvalError("approval_invalid_response", "Approval response is missing or malformed"),
      );
    }
    const keys = Object.keys(responses);
    if (keys.length !== 1 || keys[0] !== round.prompt.approvalId) {
      return await this.#recoverInvalidResponse(
        server,
        ctx,
        job,
        approvalError(
          "approval_invalid_response",
          "Approval response keys do not match the requested form",
        ),
      );
    }
    const decision = parseApprovalResponse(responses[round.prompt.approvalId]);
    if (decision === undefined) {
      return await this.#recoverInvalidResponse(
        server,
        ctx,
        job,
        approvalError(
          "approval_invalid_response",
          "Approval response is not an exact confirmation",
        ),
      );
    }

    round.claimed = true;
    this.#rounds.delete(token);
    job.roundToken = undefined;
    job.presented = undefined;
    job.currentContext = ctx;
    job.formAvailable = this.#formAvailable(server, ctx);
    job.activeRuns = 1;
    settlePrompt(round.prompt, decision);

    return await this.#drive(ctx, job, ctx.mcpReq.signal);
  }

  /**
   * A valid held round received a malformed answer. Poison that approval and
   * continue the original work to settlement so the caller still receives the
   * final structured summary, including operations that ran before the form.
   * The script is never restarted and the invalid answer is never consumed as
   * approval.
   */
  async #recoverInvalidResponse(
    server: Server,
    ctx: ServerContext,
    job: Job,
    error: ApiExecutionError,
  ): Promise<CallToolResult | InputRequiredResult> {
    this.#terminateJob(job, error, "deliver");
    job.currentContext = ctx;
    job.formAvailable = this.#formAvailable(server, ctx);
    job.activeRuns = 1;
    return await this.#drive(ctx, job, ctx.mcpReq.signal);
  }

  async #drive(
    ctx: ServerContext,
    job: Job,
    requestSignal: AbortSignal,
  ): Promise<CallToolResult | InputRequiredResult> {
    const modern = ctx.mcpReq.envelope !== undefined;
    const onAbort = (): void => {
      this.#terminateJob(job, cancelledExecution(), "abandon");
    };
    if (requestSignal.aborted) {
      onAbort();
    } else {
      requestSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      while (true) {
        if (job.terminalError !== undefined) {
          if (!job.abandonOnSettle) {
            await this.#waitForSettlement(job, requestSignal);
          }
          if (job.abandonOnSettle || job.work === undefined) {
            this.#abandonWhenSettled(job);
            throw new AbandonedApproval(job.terminalError.detail);
          }
          return this.#deliver(job);
        }

        if (job.settled) {
          this.#cancelQueuedPrompts(job);
          if (job.work === undefined) {
            throw approvalError("approval_client_error", "Approval execution failed");
          }
          return this.#deliver(job);
        }

        if (modern) {
          if (job.queue.length > 0) {
            if (!job.formAvailable) {
              this.#terminateJob(
                job,
                approvalError("approval_unavailable", "This client cannot display a form"),
                "deliver",
              );
              continue;
            }
            return this.#present(job);
          }
          await this.#waitForWake(job);
          continue;
        }

        if (job.queue.length > 0) {
          const prompt = job.queue[0];
          if (prompt === undefined) {
            continue;
          }
          job.queue.shift();
          job.presented = prompt;
          await this.#sendLegacy(job, prompt);
          job.presented = undefined;
          continue;
        }
        await this.#waitForWake(job);
      }
    } finally {
      requestSignal.removeEventListener("abort", onAbort);
      job.activeRuns = Math.max(0, job.activeRuns - 1);
      if (modern) {
        job.currentContext = undefined;
      }
    }
  }

  #present(job: Job): InputRequiredResult {
    const prompt = job.queue.shift();
    if (prompt === undefined) {
      throw approvalError("approval_invalid_state", "Approval queue is empty");
    }
    if (job.roundToken !== undefined) {
      const error = approvalError("approval_invalid_state", "Approval round is already active");
      this.#terminateJob(job, error, "abandon");
      throw error;
    }
    const token = randomBytes(32).toString("base64url");
    job.presented = prompt;
    job.roundToken = token;
    this.#rounds.set(token, {
      token,
      job,
      prompt,
      expiresAt: job.expiresAt,
      claimed: false,
    });
    return inputRequired({
      requestState: token,
      inputRequests: {
        [prompt.approvalId]: inputRequired.elicit({
          mode: "form",
          message: prompt.form.message,
          requestedSchema: elicitSchema(prompt.form),
        }),
      },
    });
  }

  async #sendLegacy(job: Job, prompt: PendingPrompt): Promise<void> {
    if (!job.formAvailable) {
      const error = approvalError(
        "approval_unavailable",
        "This client cannot display an approval form",
      );
      settlePromptError(prompt, error);
      this.#terminateJob(job, error, "deliver");
      return;
    }
    const ctx = job.currentContext;
    if (ctx === undefined) {
      const error = approvalError("approval_client_error", "Approval connection is unavailable");
      settlePromptError(prompt, error);
      this.#terminateJob(job, error, "deliver");
      return;
    }
    const remaining = Math.max(1, Math.min(DEFAULT_APPROVAL_WAIT_MS, job.expiresAt - Date.now()));
    try {
      const result = await ctx.mcpReq.send(
        {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: prompt.form.message,
            requestedSchema: elicitSchema(prompt.form),
          },
        },
        {
          signal: AbortSignal.any([prompt.signal, job.controller.signal]),
          timeout: remaining,
          maxTotalTimeout: remaining,
        },
      );
      if (!prompt.settled) {
        prompt.settled = true;
        prompt.signal.removeEventListener("abort", prompt.onAbort);
        prompt.resolve(result);
      }
    } catch (error) {
      const mapped = mapClientError(error, prompt.signal, job.controller.signal);
      settlePromptError(prompt, mapped);
      this.#terminateJob(job, mapped, "deliver");
    }
  }

  #createChannel(getJob: () => Job): ApprovalChannel {
    let notices: { approvalUnavailable?: true; approvalIgnored?: true } = {};
    return {
      get sessionId() {
        return getJob().sessionBinding;
      },
      get callId() {
        return getJob().id;
      },
      get available() {
        const job = getJob();
        return !job.closed && !job.settled && job.terminalError === undefined && job.formAvailable;
      },
      get failure() {
        return getJob().terminalError;
      },
      request: (approvalId, form, signal) =>
        this.#requestApproval(getJob(), approvalId, form, signal),
      abort: (error) => {
        this.#terminateJob(getJob(), error, "deliver");
      },
      notice: (kind) => {
        notices =
          kind === "unavailable"
            ? { ...notices, approvalUnavailable: true }
            : { ...notices, approvalIgnored: true };
      },
      notices: () => Object.freeze({ ...notices }),
    };
  }

  #requestApproval(
    job: Job,
    approvalId: string,
    form: ApprovalForm,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (job.closed || job.settled || job.terminalError !== undefined || this.#closed) {
      return Promise.reject(
        job.terminalError ?? approvalError("approval_cancelled", "Approval job is not active"),
      );
    }
    if (!job.formAvailable) {
      const error = approvalError(
        "approval_unavailable",
        "This client cannot display an approval form",
      );
      this.#terminateJob(job, error, "deliver");
      return Promise.reject(error);
    }
    if (
      typeof approvalId !== "string" ||
      approvalId.length === 0 ||
      approvalId.length > MAX_APPROVAL_ID_CHARS ||
      !isApprovalForm(form)
    ) {
      const error = approvalError("approval_invalid_response", "Approval form is malformed");
      this.#terminateJob(job, error, "abandon");
      return Promise.reject(error);
    }
    const pendingCount = job.queue.length + (job.presented === undefined ? 0 : 1);
    if (pendingCount >= MAX_PENDING_PER_CALL) {
      const error = approvalError("approval_capacity", "Approval queue is full");
      this.#terminateJob(job, error, "deliver");
      return Promise.reject(error);
    }
    if (
      job.presented?.approvalId === approvalId ||
      job.queue.some((entry) => entry.approvalId === approvalId)
    ) {
      const error = approvalError("approval_invalid_state", "Approval identifier was reused");
      this.#terminateJob(job, error, "abandon");
      return Promise.reject(error);
    }

    return new Promise<unknown>((resolve, reject) => {
      let prompt: PendingPrompt;
      const onAbort = (): void => {
        if (prompt.settled || job.closed) {
          return;
        }
        const error = approvalError("approval_cancelled", "Approval request was cancelled");
        settlePromptError(prompt, error);
        this.#terminateJob(job, error, "abandon");
      };
      prompt = {
        approvalId,
        form,
        signal,
        resolve,
        reject: (error) => {
          reject(error);
        },
        onAbort,
        settled: false,
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      job.queue.push(prompt);
      this.#wake(job);
    });
  }

  #formAvailable(server: Server, ctx: ServerContext): boolean {
    const revision = server.getNegotiatedProtocolVersion();
    if (ctx.mcpReq.envelope !== undefined) {
      return declaredFormCapability(readEnvelopeCapabilities(ctx.mcpReq.envelope));
    }
    if (
      typeof revision !== "string" ||
      revision < LEGACY_FORM_REVISION ||
      revision >= MODERN_REVISION
    ) {
      return false;
    }
    return declaredFormCapability(server.getClientCapabilities());
  }

  #terminateJob(job: Job, error: ApiExecutionError, delivery: "deliver" | "abandon"): void {
    if (job.closed) {
      if (delivery === "abandon") {
        this.#abandonWhenSettled(job);
        this.#wake(job);
      }
      return;
    }
    job.closed = true;
    job.terminalError ??= error;
    if (delivery === "abandon") {
      job.abandonOnSettle = true;
    }
    job.controller.abort(job.terminalError);
    this.#removeRound(job);
    for (const prompt of [...job.queue]) {
      settlePromptError(prompt, job.terminalError);
    }
    job.queue.length = 0;
    if (job.presented !== undefined) {
      settlePromptError(job.presented, job.terminalError);
      job.presented = undefined;
    }
    this.#wake(job);
    if (job.settled) {
      if (job.abandonOnSettle) {
        this.#abandon(job);
      }
      this.#deleteJob(job);
    }
  }

  #expireJob(job: Job): void {
    if (job.closed || job.settled || job.delivered || job.abandoned) {
      return;
    }
    const error = localExecutionError("timeout", "Logical execution timed out", {
      source: "sandbox",
      stage: "request",
      dispatch: "unknown",
      outcome: "unknown",
    });
    this.#terminateJob(job, error, job.activeRuns > 0 ? "deliver" : "abandon");
  }

  #onWorkResolved(job: Job, work: ApprovalWork): void {
    job.work = work;
    job.settled = true;
    clearTimeout(job.timer);
    this.#removeRound(job);
    if (job.activeRuns === 0) {
      this.#cancelQueuedPrompts(job);
    }
    if (job.closed && job.abandonOnSettle) {
      this.#abandon(job);
      this.#deleteJob(job);
    } else if (job.activeRuns === 0 && !job.delivered && !job.abandoned) {
      this.#abandon(job);
      this.#deleteJob(job);
    }
    this.#wake(job);
  }

  #onWorkRejected(job: Job, error: unknown): void {
    job.settled = true;
    clearTimeout(job.timer);
    this.#removeRound(job);
    if (job.activeRuns === 0) {
      this.#cancelQueuedPrompts(job);
    }
    if (job.terminalError === undefined) {
      job.terminalError = isApiExecutionError(error)
        ? error
        : approvalError("approval_client_error", "Approval execution failed");
    }
    if (job.activeRuns === 0) {
      this.#abandon(job);
      this.#deleteJob(job);
    }
    this.#wake(job);
  }

  #deliver(job: Job): CallToolResult {
    const work = job.work;
    if (work === undefined) {
      this.#abandon(job);
      this.#deleteJob(job);
      throw approvalError("approval_client_error", "Approval execution failed");
    }
    if (job.abandoned) {
      this.#deleteJob(job);
      throw new AbandonedApproval(cancelledExecution().detail);
    }
    if (job.delivered) {
      throw approvalError("approval_invalid_state", "Approval result was already delivered");
    }
    job.delivered = true;
    this.#removeRound(job);
    clearTimeout(job.timer);
    this.#deleteJob(job);
    work.deliver();
    return work.result;
  }

  #abandonWhenSettled(job: Job): void {
    if (job.settled) {
      this.#abandon(job);
      this.#deleteJob(job);
    } else {
      job.abandonOnSettle = true;
    }
  }

  #abandon(job: Job): void {
    if (job.abandoned || job.delivered) {
      return;
    }
    job.abandoned = true;
    clearTimeout(job.timer);
    this.#removeRound(job);
    if (job.work !== undefined) {
      job.work.abandon();
    }
  }

  #cancelQueuedPrompts(job: Job): void {
    const error = approvalError("approval_cancelled", "Approval job completed");
    for (const prompt of [...job.queue]) {
      settlePromptError(prompt, error);
    }
    job.queue.length = 0;
    if (job.presented !== undefined) {
      settlePromptError(job.presented, error);
      job.presented = undefined;
    }
    this.#removeRound(job);
  }

  #removeRound(job: Job): void {
    if (job.roundToken !== undefined) {
      this.#rounds.delete(job.roundToken);
      job.roundToken = undefined;
    }
  }

  #deleteJob(job: Job): void {
    this.#jobs.delete(job.id);
    job.presented = undefined;
    job.currentContext = undefined;
  }

  #wake(job: Job): void {
    const wake = job.wake;
    job.wake = undefined;
    wake?.();
  }

  async #waitForWake(job: Job): Promise<void> {
    await new Promise<void>((resolve) => {
      job.wake = resolve;
      if (job.queue.length > 0 || job.settled) {
        this.#wake(job);
      }
    });
  }

  async #waitForSettlement(job: Job, requestSignal: AbortSignal): Promise<void> {
    if (job.settled) {
      return;
    }
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        job.wake = undefined;
        requestSignal.removeEventListener("abort", finish);
        resolve();
      };
      job.wake = finish;
      requestSignal.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, Math.max(ABORT_CLEANUP_MS, job.expiresAt - Date.now()));
      timer.unref?.();
      if (job.settled || requestSignal.aborted) {
        finish();
      }
    });
  }

  #sessionBinding(ctx: ServerContext): string {
    return ctx.sessionId ?? `connection:${this.#connectionId}`;
  }
}

function cancelledExecution(): ApiExecutionError {
  return localExecutionError("approval_cancelled", "Logical execution was cancelled", {
    source: "cancellation",
    stage: "request",
    dispatch: "unknown",
    outcome: "unknown",
  });
}

function approvalError(kind: string, message: string): ApiExecutionError {
  return localExecutionError(kind, message, {
    source: "local",
    stage: "authorization",
    dispatch: "not-dispatched",
    outcome: "failure",
  });
}

function invalidStateHookError(): Error {
  return new Error(INVALID_STATE_MESSAGE);
}

function invalidStateRunError(): ApiExecutionError {
  return approvalError("approval_invalid_state", INVALID_STATE_MESSAGE);
}

function isOpaqueState(state: unknown): state is string {
  if (typeof state !== "string" || !OPAQUE_STATE_PATTERN.test(state)) {
    return false;
  }
  const decoded = Buffer.from(state, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === state;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApprovalForm(form: ApprovalForm): boolean {
  if (!isPlainRecord(form) || form.mode !== "form" || typeof form.message !== "string") {
    return false;
  }
  if (form.message.length === 0 || form.message.length > 4_000) {
    return false;
  }
  const schema = form.requestedSchema;
  if (
    !isPlainRecord(schema) ||
    schema.type !== "object" ||
    !isPlainRecord(schema.properties) ||
    !Array.isArray(schema.required)
  ) {
    return false;
  }
  const properties = Object.keys(schema.properties);
  if (properties.length !== 1 || properties[0] !== "confirm") {
    return false;
  }
  const confirm = schema.properties["confirm"];
  if (!isPlainRecord(confirm) || confirm.type !== "boolean" || typeof confirm.title !== "string") {
    return false;
  }
  return schema.required.length === 1 && schema.required[0] === "confirm";
}

function elicitSchema(form: ApprovalForm): {
  type: "object";
  properties: {
    confirm: { type: "boolean"; title: string };
  };
  required: string[];
} {
  return {
    type: "object",
    properties: {
      confirm: {
        type: "boolean",
        title: form.requestedSchema.properties.confirm.title,
      },
    },
    required: ["confirm"],
  };
}

function parseApprovalResponse(value: unknown): ApprovalFormResult | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const keys = Object.keys(value);
  const action = value["action"];
  if (action === "decline" || action === "cancel") {
    return keys.length === 1 ? { action } : undefined;
  }
  if (action !== "accept" || keys.length !== 2) {
    return undefined;
  }
  const content = value["content"];
  if (!isPlainRecord(content)) {
    return undefined;
  }
  const contentKeys = Object.keys(content);
  if (contentKeys.length !== 1 || contentKeys[0] !== "confirm" || content["confirm"] !== true) {
    return undefined;
  }
  return { action: "accept", content: { confirm: true } };
}

function settlePrompt(prompt: PendingPrompt, value: unknown): void {
  if (prompt.settled) {
    return;
  }
  prompt.settled = true;
  prompt.signal.removeEventListener("abort", prompt.onAbort);
  prompt.resolve(value);
}

function settlePromptError(prompt: PendingPrompt, error: ApiExecutionError): void {
  if (prompt.settled) {
    return;
  }
  prompt.settled = true;
  prompt.signal.removeEventListener("abort", prompt.onAbort);
  prompt.reject(error);
}

function declaredFormCapability(capabilities: unknown): boolean {
  if (!isPlainRecord(capabilities)) {
    return false;
  }
  const elicitation = capabilities["elicitation"];
  if (!isPlainRecord(elicitation)) {
    return false;
  }
  if (elicitation["form"] !== undefined) {
    return isPlainRecord(elicitation["form"]);
  }
  if (elicitation["url"] !== undefined) {
    return false;
  }
  return true;
}

function readEnvelopeCapabilities(envelope: unknown): unknown {
  return isPlainRecord(envelope) ? envelope[CLIENT_CAPABILITIES_META_KEY] : undefined;
}

function mapClientError(
  error: unknown,
  requestSignal: AbortSignal,
  jobSignal: AbortSignal,
): ApiExecutionError {
  if (requestSignal.aborted || jobSignal.aborted || isAbortError(error)) {
    return approvalError("approval_cancelled", "Approval request was cancelled");
  }
  if (isTimeoutError(error)) {
    return approvalError("approval_timeout", "Approval request timed out");
  }
  return approvalError("approval_client_error", "Approval client request failed");
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name: unknown }).name === "AbortError"
  );
}

function isTimeoutError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as { readonly code?: unknown; readonly name?: unknown };
  return (
    candidate.code === "REQUEST_TIMEOUT" ||
    candidate.name === "AbortError" ||
    (typeof candidate.code === "string" && candidate.code.includes("TIMEOUT"))
  );
}

/**
 * Hash the canonical JSON-safe argument shape without materializing the whole
 * encoding first. The byte budget is enforced as nodes are written so a wide or
 * oversized argument tree cannot consume unbounded memory before the 4 MiB gate.
 */
function fingerprintArguments(value: unknown): string {
  const encoder = new CanonicalEncoder();
  encoder.add(value, 0);
  return encoder.digest();
}

class CanonicalEncoder {
  readonly #hash = createHash("sha256");
  readonly #ancestors = new Set<object>();
  #bytes = 0;
  #nodes = 0;

  add(value: unknown, depth: number): void {
    this.#nodes += 1;
    if (this.#nodes > MAX_ARGUMENT_NODES) {
      throw approvalError(
        "approval_capacity",
        "Approval arguments exceed the canonical size limit",
      );
    }
    if (depth > MAX_ARGUMENT_DEPTH) {
      throw approvalError("approval_invalid_state", "Approval arguments are too deeply nested");
    }
    if (value === null) {
      this.#write("null");
      return;
    }
    if (typeof value === "string") {
      this.#writeString(value);
      return;
    }
    if (typeof value === "boolean") {
      this.#write(value ? "true" : "false");
      return;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw approvalError(
          "approval_invalid_state",
          "Approval arguments contain a non-finite number",
        );
      }
      this.#write(JSON.stringify(value));
      return;
    }
    if (typeof value !== "object") {
      throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
    }
    if (this.#ancestors.has(value)) {
      throw approvalError("approval_invalid_state", "Approval arguments contain a cycle");
    }
    this.#ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        this.#addArray(value, depth);
      } else {
        this.#addObject(value, depth);
      }
    } finally {
      this.#ancestors.delete(value);
    }
  }

  digest(): string {
    return this.#hash.digest("hex");
  }

  #addArray(value: readonly unknown[], depth: number): void {
    if (safePrototype(value) !== Array.prototype) {
      throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
    }
    const lengthDescriptor = safeDescriptor(value, "length");
    if (
      lengthDescriptor === undefined ||
      !("value" in lengthDescriptor) ||
      typeof lengthDescriptor.value !== "number" ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0
    ) {
      throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
    }
    const length = lengthDescriptor.value;
    if (safeSymbols(value).length > 0) {
      throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
    }
    const keys = safeKeys(value);
    if (keys.length !== length) {
      throw approvalError("approval_invalid_state", "Approval arguments contain holes");
    }
    this.#write("[");
    for (let index = 0; index < length; index += 1) {
      if (index > 0) {
        this.#write(",");
      }
      const descriptor = safeDescriptor(value, String(index));
      if (descriptor === undefined || !("value" in descriptor)) {
        throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
      }
      this.add(descriptor.value, depth + 1);
    }
    this.#write("]");
  }

  #addObject(value: object, depth: number): void {
    const prototype = safePrototype(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw approvalError("approval_invalid_state", "Approval arguments are not a plain object");
    }
    if (safeSymbols(value).length > 0) {
      throw approvalError("approval_invalid_state", "Approval arguments contain symbol keys");
    }
    const keys = safeKeys(value).sort();
    this.#write("{");
    let first = true;
    for (const key of keys) {
      const descriptor = safeDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) {
        throw approvalError("approval_invalid_state", "Approval arguments contain accessors");
      }
      if (!first) {
        this.#write(",");
      }
      first = false;
      this.#writeString(key);
      this.#write(":");
      this.add(descriptor.value, depth + 1);
    }
    this.#write("}");
  }

  #writeString(value: string): void {
    const rawBytes = Buffer.byteLength(value, "utf8");
    if (this.#bytes + rawBytes > MAX_ARGUMENT_BYTES) {
      throw approvalError(
        "approval_capacity",
        "Approval arguments exceed the canonical size limit",
      );
    }
    this.#write(JSON.stringify(value));
  }

  #write(text: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    if (this.#bytes + bytes > MAX_ARGUMENT_BYTES) {
      throw approvalError(
        "approval_capacity",
        "Approval arguments exceed the canonical size limit",
      );
    }
    this.#bytes += bytes;
    this.#hash.update(text);
  }
}

function safePrototype(value: object): object | null {
  try {
    return Object.getPrototypeOf(value);
  } catch {
    throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
  }
}

function safeSymbols(value: object): symbol[] {
  try {
    return Object.getOwnPropertySymbols(value);
  } catch {
    throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
  }
}

function safeKeys(value: object): string[] {
  try {
    return Object.keys(value);
  } catch {
    throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
  }
}

function safeDescriptor(value: object, key: string): PropertyDescriptor | undefined {
  try {
    return Object.getOwnPropertyDescriptor(value, key);
  } catch {
    throw approvalError("approval_invalid_state", "Approval arguments are not JSON-safe");
  }
}
