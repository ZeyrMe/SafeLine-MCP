import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import {
  type ApiExecutionError,
  isApiExecutionError,
  localExecutionError,
} from "../execution/results.js";
import { endApproval, type OperationScope, startApproval } from "../observability/context.js";
import type {
  ApprovalChannel,
  ApprovalDecision,
  ApprovalForm,
  ApprovalInput,
  ApprovalLimits,
  ApprovalMode,
  ApprovedRequest,
} from "./contracts.js";
import {
  buildApprovalForm,
  buildImmutableSnapshot,
  computeSnapshotDigest,
  type ImmutableRequestSnapshot,
  type SnapshotIdentity,
  stableJson,
} from "./snapshot.js";

const DEFAULT_APPROVAL_LIMITS: ApprovalLimits = Object.freeze({
  waitTimeoutMs: 30_000,
  maxPending: 16,
  maxPendingPerSession: 8,
  maxPendingPerCall: 4,
  maxApprovalsPerCall: 16,
  maxSnapshotBytes: 4 * 1024 * 1024,
  maxPendingBytes: 16 * 1024 * 1024,
  maxMessageChars: 4_000,
});

type ApprovalErrorKind =
  | "approval_unavailable"
  | "approval_declined"
  | "approval_cancelled"
  | "approval_timeout"
  | "approval_invalid_response"
  | "approval_invalid_state"
  | "approval_capacity"
  | "approval_display_unavailable"
  | "approval_client_error";

type ApprovalEventScope = ReturnType<typeof startApproval>;

interface PendingRecord {
  readonly approvalId: string;
  readonly channel: ApprovalChannel;
  readonly identity: SnapshotIdentity;
  readonly request: ApprovedRequest;
  readonly snapshotDigest: string;
  readonly binding: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly byteLength: number;
  readonly expiresAt: number;
  readonly externalSignal: AbortSignal;
  readonly controller: AbortController;
  readonly eventScope: ApprovalEventScope | undefined;
  state: "pending" | "consumed" | "terminal";
  accounted: boolean;
  eventEnded: boolean;
  abortError: ApiExecutionError | undefined;
}

type ClassifiedDecision =
  | { readonly kind: "accept" }
  | { readonly kind: "decline" }
  | { readonly kind: "cancel" }
  | { readonly kind: "invalid" };

type ClaimResult =
  | { readonly ok: true; readonly request: ApprovedRequest }
  | {
      readonly ok: false;
      readonly decision: ApprovalDecision;
      readonly error: ApiExecutionError;
    };

interface PlainRecord {
  readonly descriptors: PropertyDescriptorMap;
  readonly keys: readonly string[];
}

const REQUESTED_SCHEMA: ApprovalForm["requestedSchema"] = Object.freeze({
  type: "object",
  properties: Object.freeze({
    confirm: Object.freeze({
      type: "boolean",
      title: "Approve this SafeLine request",
    }),
  }),
  required: Object.freeze(["confirm"] as const),
});

export class ApprovalService {
  readonly #mode: ApprovalMode;
  readonly #limits: ApprovalLimits;
  readonly #bindingKey: Buffer;
  readonly #records = new Map<string, PendingRecord>();
  readonly #pendingByCall = new WeakMap<ApprovalChannel, number>();
  readonly #issuedByCall = new WeakMap<ApprovalChannel, number>();
  readonly #pendingBySession = new Map<string, number>();
  readonly #poisoned = new WeakMap<ApprovalChannel, ApiExecutionError>();
  #pendingProcess = 0;
  #pendingBytes = 0;
  #closed = false;

  public constructor(mode: ApprovalMode, limits?: Partial<ApprovalLimits>) {
    if (mode !== "auto" && mode !== "required" && mode !== "off") {
      throw new TypeError("Approval mode must be auto, required, or off.");
    }
    this.#mode = mode;
    this.#limits = resolveLimits(limits);
    this.#bindingKey = randomBytes(32);
  }

  public async authorize(input: ApprovalInput): Promise<ApprovedRequest | undefined> {
    const channel = input.channel;
    const poisoned = channel === undefined ? undefined : this.#poisoned.get(channel);
    if (poisoned !== undefined) throw poisoned;
    if (channel?.failure !== undefined) throw channel.failure;
    if (this.#closed) {
      const error = approvalError(
        "approval_unavailable",
        "The approval service is closed; no SafeLine request was dispatched.",
      );
      if (channel !== undefined) this.#poison(channel, error);
      throw error;
    }

    const requiresApproval =
      this.#mode === "required"
        ? input.prepared.operation.tier === "full"
        : this.#mode === "auto"
          ? input.requested
          : false;
    if (!requiresApproval) {
      if (this.#mode === "off" && input.requested) channel?.notice("off");
      return undefined;
    }

    if (channel === undefined || !channel.available) {
      const approvalId = newApprovalId(this.#records);
      this.#emitUnavailable(input.operation, approvalId);
      channel?.notice("unavailable");
      if (this.#mode === "required") {
        const error = approvalError(
          "approval_unavailable",
          "Approval is required for this operation but no approval form is available; no SafeLine request was dispatched.",
        );
        if (channel !== undefined) this.#poison(channel, error);
        throw error;
      }
      return undefined;
    }

    const approvalId = newApprovalId(this.#records);
    const eventScope =
      input.operation === undefined
        ? undefined
        : startApproval(input.operation, approvalId, this.#mode, "form");

    if (input.signal.aborted) {
      throw this.#failGate(channel, eventScope, "cancelled");
    }

    let snapshot: ImmutableRequestSnapshot;
    try {
      snapshot = buildImmutableSnapshot({
        prepared: input.prepared,
        instanceName: input.instanceName,
        instanceId: input.instanceId,
        operationId: input.operation?.operationId ?? null,
        maxBytes: this.#limits.maxSnapshotBytes,
      });
    } catch {
      throw this.#failGate(channel, eventScope, "display_unavailable");
    }

    let rendered: ReturnType<typeof buildApprovalForm>;
    try {
      rendered = buildApprovalForm({
        snapshot,
        ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
        maxMessageChars: this.#limits.maxMessageChars,
      });
    } catch {
      throw this.#failGate(channel, eventScope, "display_unavailable");
    }
    if (!rendered.ok) {
      throw this.#failGate(channel, eventScope, "display_unavailable");
    }

    if (this.#capacityExhausted(channel, snapshot.byteLength)) {
      throw this.#failGate(channel, eventScope, "capacity");
    }

    const record = this.#createRecord({
      approvalId,
      channel,
      snapshot,
      eventScope,
      externalSignal: input.signal,
    });
    this.#records.set(record.approvalId, record);
    this.#pendingProcess += 1;
    this.#pendingBytes += record.byteLength;
    this.#pendingBySession.set(
      record.sessionId,
      (this.#pendingBySession.get(record.sessionId) ?? 0) + 1,
    );
    this.#pendingByCall.set(channel, (this.#pendingByCall.get(channel) ?? 0) + 1);
    this.#issuedByCall.set(channel, (this.#issuedByCall.get(channel) ?? 0) + 1);

    let response: unknown;
    try {
      response = await this.#waitForDecision(record, rendered.message, input.signal);
    } catch (error) {
      if (isApiExecutionError(error)) {
        throw this.#fail(record, decisionForError(error), error);
      }
      throw this.#fail(
        record,
        "client_error",
        approvalError(
          "approval_client_error",
          "The approval request failed; no SafeLine request was dispatched.",
        ),
      );
    }

    const classified = classifyDecision(response);
    if (classified.kind === "decline") {
      throw this.#fail(
        record,
        "declined",
        approvalError(
          "approval_declined",
          "The request was declined; no SafeLine request was dispatched.",
        ),
      );
    }
    if (classified.kind === "cancel") {
      throw this.#fail(
        record,
        "cancelled",
        approvalError(
          "approval_cancelled",
          "The request was cancelled before approval; no SafeLine request was dispatched.",
        ),
      );
    }
    if (classified.kind === "invalid") {
      throw this.#fail(
        record,
        "invalid_response",
        approvalError(
          "approval_invalid_response",
          "The approval response was invalid; no SafeLine request was dispatched.",
        ),
      );
    }

    const claimed = this.#claim(record);
    if (!claimed.ok) {
      throw this.#fail(record, claimed.decision, claimed.error);
    }
    return claimed.request;
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const record of [...this.#records.values()]) {
      if (record.state !== "pending") continue;
      const error = approvalError(
        "approval_cancelled",
        "The approval service closed before approval; no SafeLine request was dispatched.",
      );
      record.abortError = error;
      record.state = "terminal";
      this.#release(record);
      this.#finishEvent(record, "cancelled", false);
      this.#poison(record.channel, error);
      record.controller.abort(error);
    }
    this.#records.clear();
    this.#pendingBySession.clear();
    this.#pendingProcess = 0;
    this.#pendingBytes = 0;
  }

  #createRecord(input: {
    readonly approvalId: string;
    readonly channel: ApprovalChannel;
    readonly snapshot: ImmutableRequestSnapshot;
    readonly eventScope: ApprovalEventScope | undefined;
    readonly externalSignal: AbortSignal;
  }): PendingRecord {
    const { approvalId, channel, snapshot, eventScope, externalSignal } = input;
    const sessionId = channel.sessionId;
    const callId = channel.callId;
    const expiresAt = Date.now() + this.#limits.waitTimeoutMs;
    const binding = createHmac("sha256", this.#bindingKey)
      .update(
        stableJson({
          bindingVersion: 1,
          approvalId,
          sessionId,
          callId,
          instanceId: snapshot.identity.instanceId,
          instanceName: snapshot.identity.instanceName,
          operationId: snapshot.identity.operationId,
          operationKey: snapshot.identity.operationKey,
          snapshotDigest: snapshot.digest,
          byteLength: snapshot.byteLength,
          expiresAt,
        }),
        "utf8",
      )
      .digest("hex");
    return {
      approvalId,
      channel,
      identity: snapshot.identity,
      request: snapshot.request,
      snapshotDigest: snapshot.digest,
      binding,
      sessionId,
      callId,
      byteLength: snapshot.byteLength,
      expiresAt,
      externalSignal,
      controller: new AbortController(),
      eventScope,
      state: "pending",
      accounted: true,
      eventEnded: false,
      abortError: undefined,
    };
  }

  #capacityExhausted(channel: ApprovalChannel, snapshotBytes: number): boolean {
    const pendingCall = this.#pendingByCall.get(channel) ?? 0;
    const pendingSession = this.#pendingBySession.get(channel.sessionId) ?? 0;
    const issued = this.#issuedByCall.get(channel) ?? 0;
    return (
      this.#pendingProcess >= this.#limits.maxPending ||
      pendingCall >= this.#limits.maxPendingPerCall ||
      pendingSession >= this.#limits.maxPendingPerSession ||
      issued >= this.#limits.maxApprovalsPerCall ||
      this.#pendingBytes + snapshotBytes > this.#limits.maxPendingBytes
    );
  }

  async #waitForDecision(
    record: PendingRecord,
    message: string,
    externalSignal: AbortSignal,
  ): Promise<unknown> {
    const form: ApprovalForm = Object.freeze({
      mode: "form",
      message,
      requestedSchema: REQUESTED_SCHEMA,
    });
    return await new Promise<unknown>((resolve, reject) => {
      if (externalSignal.aborted) {
        const error = cancellationFailure(externalSignal);
        record.abortError = error;
        reject(error);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        externalSignal.removeEventListener("abort", onExternalAbort);
        record.controller.signal.removeEventListener("abort", onInternalAbort);
        callback();
      };
      const onExternalAbort = (): void => {
        finish(() => {
          const error = cancellationFailure(externalSignal);
          record.abortError = error;
          reject(error);
        });
      };
      const onInternalAbort = (): void => {
        finish(() => {
          reject(
            record.abortError ??
              approvalError(
                "approval_cancelled",
                "The request was cancelled before approval; no SafeLine request was dispatched.",
              ),
          );
        });
      };
      timer = setTimeout(() => {
        finish(() => {
          const error = approvalError(
            "approval_timeout",
            "The approval request timed out; no SafeLine request was dispatched.",
          );
          record.abortError = error;
          reject(error);
        });
      }, this.#limits.waitTimeoutMs);
      timer.unref?.();
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      record.controller.signal.addEventListener("abort", onInternalAbort, { once: true });
      Promise.resolve()
        .then(() => {
          if (settled) return;
          if (record.controller.signal.aborted) {
            finish(() =>
              reject(
                record.abortError ??
                  approvalError(
                    "approval_cancelled",
                    "The request was cancelled before approval; no SafeLine request was dispatched.",
                  ),
              ),
            );
            return;
          }
          return record.channel.request(record.approvalId, form, record.controller.signal);
        })
        .then(
          (value) => {
            finish(() => resolve(value));
          },
          (error: unknown) => {
            finish(() => reject(channelFailure(error)));
          },
        );
    });
  }

  #claim(record: PendingRecord): ClaimResult {
    if (record.state !== "pending") {
      return {
        ok: false,
        decision: "invalid_response",
        error: approvalError(
          "approval_invalid_response",
          "The approval response was already consumed; no SafeLine request was dispatched.",
        ),
      };
    }
    const failure =
      record.abortError ?? this.#poisoned.get(record.channel) ?? record.channel.failure;
    if (failure !== undefined) {
      return {
        ok: false,
        decision: decisionForError(failure),
        error: failure,
      };
    }
    if (record.controller.signal.aborted) {
      return {
        ok: false,
        decision: "cancelled",
        error: approvalError(
          "approval_cancelled",
          "The request was cancelled before approval; no SafeLine request was dispatched.",
        ),
      };
    }
    if (record.externalSignal.aborted) {
      const error = cancellationFailure(record.externalSignal);
      return {
        ok: false,
        decision: decisionForError(error),
        error,
      };
    }
    if (Date.now() >= record.expiresAt) {
      return {
        ok: false,
        decision: "expired",
        error: approvalError(
          "approval_timeout",
          "The approval request timed out; no SafeLine request was dispatched.",
        ),
      };
    }
    const expectedBinding = createHmac("sha256", this.#bindingKey)
      .update(
        stableJson({
          bindingVersion: 1,
          approvalId: record.approvalId,
          sessionId: record.sessionId,
          callId: record.callId,
          instanceId: record.identity.instanceId,
          instanceName: record.identity.instanceName,
          operationId: record.identity.operationId,
          operationKey: record.identity.operationKey,
          snapshotDigest: record.snapshotDigest,
          byteLength: record.byteLength,
          expiresAt: record.expiresAt,
        }),
        "utf8",
      )
      .digest("hex");
    if (!constantTimeHexEqual(expectedBinding, record.binding)) {
      return {
        ok: false,
        decision: "invalid_response",
        error: approvalError(
          "approval_invalid_response",
          "The approval binding was invalid; no SafeLine request was dispatched.",
        ),
      };
    }
    if (computeSnapshotDigest(record.request, record.identity) !== record.snapshotDigest) {
      return {
        ok: false,
        decision: "invalid_response",
        error: approvalError(
          "approval_invalid_response",
          "The approval snapshot was invalid; no SafeLine request was dispatched.",
        ),
      };
    }
    record.state = "consumed";
    this.#release(record);
    this.#finishEvent(record, "accepted", true);
    return { ok: true, request: record.request };
  }

  #release(record: PendingRecord): void {
    if (!record.accounted) return;
    record.accounted = false;
    this.#pendingProcess = Math.max(0, this.#pendingProcess - 1);
    this.#pendingBytes = Math.max(0, this.#pendingBytes - record.byteLength);
    const sessionCount = this.#pendingBySession.get(record.sessionId) ?? 0;
    if (sessionCount <= 1) {
      this.#pendingBySession.delete(record.sessionId);
    } else {
      this.#pendingBySession.set(record.sessionId, sessionCount - 1);
    }
    const callCount = this.#pendingByCall.get(record.channel) ?? 0;
    if (callCount <= 1) {
      this.#pendingByCall.delete(record.channel);
    } else {
      this.#pendingByCall.set(record.channel, callCount - 1);
    }
    this.#records.delete(record.approvalId);
  }

  #failGate(
    channel: ApprovalChannel,
    eventScope: ApprovalEventScope | undefined,
    kind: "cancelled" | "display_unavailable" | "capacity",
  ): ApiExecutionError {
    const error = gateError(kind);
    if (eventScope !== undefined) {
      endApproval(eventScope, decisionForGate(kind), false);
    }
    this.#poison(channel, error);
    return error;
  }

  #fail(
    record: PendingRecord,
    decision: ApprovalDecision,
    error: ApiExecutionError,
  ): ApiExecutionError {
    if (record.state === "pending") {
      record.state = "terminal";
      this.#release(record);
    }
    this.#finishEvent(record, decision, false);
    this.#poison(record.channel, error);
    record.controller.abort(error);
    return error;
  }

  #poison(channel: ApprovalChannel, error: ApiExecutionError): void {
    if (this.#poisoned.has(channel)) return;
    this.#poisoned.set(channel, error);
    try {
      channel.abort(error);
    } catch {
      // A misbehaving host adapter must not replace the fixed approval error.
    }
  }

  #emitUnavailable(operation: OperationScope | undefined, approvalId: string): void {
    if (operation === undefined) return;
    const scope = startApproval(operation, approvalId, this.#mode, "unavailable");
    endApproval(scope, "unavailable", false);
  }

  #finishEvent(record: PendingRecord, decision: ApprovalDecision, consumed: boolean): void {
    if (record.eventEnded) return;
    record.eventEnded = true;
    if (record.eventScope !== undefined) {
      endApproval(record.eventScope, decision, consumed);
    }
  }
}

function resolveLimits(partial: Partial<ApprovalLimits> | undefined): ApprovalLimits {
  const limits: ApprovalLimits = {
    waitTimeoutMs: partial?.waitTimeoutMs ?? DEFAULT_APPROVAL_LIMITS.waitTimeoutMs,
    maxPending: partial?.maxPending ?? DEFAULT_APPROVAL_LIMITS.maxPending,
    maxPendingPerSession:
      partial?.maxPendingPerSession ?? DEFAULT_APPROVAL_LIMITS.maxPendingPerSession,
    maxPendingPerCall: partial?.maxPendingPerCall ?? DEFAULT_APPROVAL_LIMITS.maxPendingPerCall,
    maxApprovalsPerCall:
      partial?.maxApprovalsPerCall ?? DEFAULT_APPROVAL_LIMITS.maxApprovalsPerCall,
    maxSnapshotBytes: partial?.maxSnapshotBytes ?? DEFAULT_APPROVAL_LIMITS.maxSnapshotBytes,
    maxPendingBytes: partial?.maxPendingBytes ?? DEFAULT_APPROVAL_LIMITS.maxPendingBytes,
    maxMessageChars: partial?.maxMessageChars ?? DEFAULT_APPROVAL_LIMITS.maxMessageChars,
  };
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("Approval limits must be non-negative safe integers.");
    }
  }
  return Object.freeze(limits);
}

function newApprovalId(records: ReadonlyMap<string, PendingRecord>): string {
  for (;;) {
    const candidate = randomBytes(32).toString("hex");
    if (!records.has(candidate)) return candidate;
  }
}

function classifyDecision(value: unknown): ClassifiedDecision {
  const record = readPlainRecord(value);
  if (record === undefined) return { kind: "invalid" };
  const action = readDataValue(record, "action");
  if (action === "decline") return { kind: "decline" };
  if (action === "cancel") return { kind: "cancel" };
  if (action !== "accept") return { kind: "invalid" };
  if (record.keys.length !== 2) return { kind: "invalid" };
  const content = readDataValue(record, "content");
  const contentRecord = readPlainRecord(content);
  if (contentRecord === undefined) return { kind: "invalid" };
  if (contentRecord.keys.length !== 1) return { kind: "invalid" };
  if (readDataValue(contentRecord, "confirm") !== true) return { kind: "invalid" };
  return { kind: "accept" };
}

function readPlainRecord(value: unknown): PlainRecord | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (types.isProxy(value) || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys: string[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return undefined;
    const descriptor = descriptors[key];
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      return undefined;
    }
    keys.push(key);
  }
  return { descriptors, keys };
}

function readDataValue(record: PlainRecord, key: string): unknown {
  const descriptor = record.descriptors[key];
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

function decisionForError(error: ApiExecutionError): ApprovalDecision {
  switch (error.detail.kind) {
    case "approval_unavailable":
      return "unavailable";
    case "approval_declined":
      return "declined";
    case "approval_capacity":
      return "capacity";
    case "approval_display_unavailable":
      return "display_unavailable";
    case "approval_timeout":
      return "expired";
    case "approval_cancelled":
      return "cancelled";
    case "approval_invalid_response":
    case "approval_invalid_state":
      return "invalid_response";
    case "approval_client_error":
      return "client_error";
    default:
      return "invalid_response";
  }
}

function channelFailure(error: unknown): ApiExecutionError {
  if (isApiExecutionError(error) && isApprovalErrorKind(error.detail.kind)) {
    return approvalError(error.detail.kind, fixedMessage(error.detail.kind));
  }
  return approvalError(
    "approval_client_error",
    "The approval request failed; no SafeLine request was dispatched.",
  );
}

function cancellationFailure(signal: AbortSignal): ApiExecutionError {
  if (isApiExecutionError(signal.reason) && isApprovalErrorKind(signal.reason.detail.kind)) {
    return channelFailure(signal.reason);
  }
  return approvalError("approval_cancelled", fixedMessage("approval_cancelled"));
}

function isApprovalErrorKind(value: string): value is ApprovalErrorKind {
  switch (value) {
    case "approval_unavailable":
    case "approval_declined":
    case "approval_cancelled":
    case "approval_timeout":
    case "approval_invalid_response":
    case "approval_invalid_state":
    case "approval_capacity":
    case "approval_display_unavailable":
    case "approval_client_error":
      return true;
    default:
      return false;
  }
}

function fixedMessage(kind: ApprovalErrorKind): string {
  switch (kind) {
    case "approval_unavailable":
      return "Approval is required for this operation but no approval form is available; no SafeLine request was dispatched.";
    case "approval_declined":
      return "The request was declined; no SafeLine request was dispatched.";
    case "approval_cancelled":
      return "The request was cancelled before approval; no SafeLine request was dispatched.";
    case "approval_timeout":
      return "The approval request timed out; no SafeLine request was dispatched.";
    case "approval_invalid_response":
      return "The approval response was invalid; no SafeLine request was dispatched.";
    case "approval_invalid_state":
      return "The approval state was invalid; this operation was not dispatched.";
    case "approval_capacity":
      return "The approval request could not be started because approval capacity is exhausted; no SafeLine request was dispatched.";
    case "approval_display_unavailable":
      return "The request cannot be shown completely and safely for approval; no SafeLine request was dispatched.";
    case "approval_client_error":
      return "The approval request failed; no SafeLine request was dispatched.";
  }
}

function decisionForGate(kind: "cancelled" | "display_unavailable" | "capacity"): ApprovalDecision {
  return kind;
}

function gateError(kind: "cancelled" | "display_unavailable" | "capacity"): ApiExecutionError {
  if (kind === "cancelled") {
    return approvalError(
      "approval_cancelled",
      "The request was cancelled before approval; no SafeLine request was dispatched.",
    );
  }
  if (kind === "capacity") {
    return approvalError(
      "approval_capacity",
      "The approval request could not be started because approval capacity is exhausted; no SafeLine request was dispatched.",
    );
  }
  return approvalError(
    "approval_display_unavailable",
    "The request cannot be shown completely and safely for approval; no SafeLine request was dispatched.",
  );
}

function approvalError(kind: ApprovalErrorKind, message: string): ApiExecutionError {
  return localExecutionError(kind, message, {
    source: "local",
    stage: "authorization",
    dispatch: "not-dispatched",
    outcome: "failure",
  });
}

function constantTimeHexEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}
