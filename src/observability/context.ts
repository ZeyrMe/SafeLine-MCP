import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ApprovalDecision, ApprovalMode } from "../approval/policy-types.js";
import type { ResourceFact } from "../resources/contracts.js";
import type { HttpMethod } from "../types/contracts.js";
import type {
  CallOutcome,
  DiscoveryEndEvent,
  EventLevel,
  EventTermination,
  HostDiagnosticEvent,
  HttpAttemptEndEvent,
  OperationDelivery,
  OperationEndEvent,
  OperationOutcome,
  OutputEndEvent,
  RuntimeEventInput,
} from "./events.js";
import { isTool } from "./events.js";
import type { EventRecorder } from "./record.js";

/**
 * Host-owned correlation context.
 *
 * Scopes are created by host code and passed explicitly; model-supplied values never become
 * identifiers, parents or instance references. A scope records nothing by itself: callers
 * emit only the facts they actually observed.
 */

export interface CallScope {
  readonly instanceId?: string;
  readonly recorder: EventRecorder;
  readonly callId: string;
  readonly sessionId: string | undefined;
  readonly sessionEventId: string | undefined;
  readonly callStartEventId: string | undefined;
}

export interface OperationScope {
  readonly call: CallScope;
  readonly operationId: string;
  readonly instanceId: string | undefined;
  readonly method: HttpMethod;
  readonly operationStartEventId: string | undefined;
  readonly startedAtMonotonicMs: number;
}

export interface AttemptScope {
  readonly operation: OperationScope;
  readonly attemptNo: number;
  readonly attemptStartEventId: string | undefined;
  readonly startedAtMonotonicMs: number;
}

export interface SessionScope {
  readonly recorder: EventRecorder;
  readonly sessionId: string;
  readonly sessionEventId: string | undefined;
  readonly toolMode: "codemode" | "conventional";
}

const ERROR_KIND_PATTERN = /^[a-z0-9][a-z0-9_]{0,63}$/;
const FALLBACK_ERROR_KIND = "unclassified";
const TERMINATION_FALLBACK_KIND = "unclassified";

/** Scopes that already produced their single terminal event. */
const ENDED_OPERATIONS = new WeakSet<OperationScope>();
const ENDED_ATTEMPTS = new WeakSet<AttemptScope>();

interface ApprovalScope {
  readonly operation: OperationScope;
  readonly approvalId: string;
  readonly startEventId: string | undefined;
  readonly startedAtMs: number;
}

const ENDED_APPROVALS = new WeakSet<ApprovalScope>();

export function startApproval(
  operation: OperationScope,
  approvalId: string,
  policy: ApprovalMode,
  capability: "form" | "unavailable",
): ApprovalScope {
  const { call } = operation;
  const startEventId = call.recorder.record({
    eventName: "approval.start",
    approvalId,
    operationId: operation.operationId,
    policy,
    capability,
    callId: call.callId,
    ...(call.sessionId === undefined ? {} : { sessionId: call.sessionId }),
    ...(operation.instanceId === undefined ? {} : { instanceId: operation.instanceId }),
    ...(operation.operationStartEventId === undefined
      ? {}
      : { parentId: operation.operationStartEventId }),
  });
  return { operation, approvalId, startEventId, startedAtMs: performance.now() };
}

export function endApproval(
  scope: ApprovalScope,
  decision: ApprovalDecision,
  consumed: boolean,
): void {
  if (ENDED_APPROVALS.has(scope)) return;
  ENDED_APPROVALS.add(scope);
  const { operation, approvalId } = scope;
  const { call } = operation;
  call.recorder.record({
    eventName: "approval.end",
    approvalId,
    operationId: operation.operationId,
    decision,
    consumed,
    durationUs: durationUsSince(scope.startedAtMs),
    callId: call.callId,
    ...(call.sessionId === undefined ? {} : { sessionId: call.sessionId }),
    ...(operation.instanceId === undefined ? {} : { instanceId: operation.instanceId }),
    ...(scope.startEventId === undefined ? {} : { parentId: scope.startEventId }),
  });
}

function durationUsSince(startedAtMs: number): number {
  const elapsed = Math.max(0, performance.now() - startedAtMs);
  return Number.isFinite(elapsed) ? Math.round(elapsed * 1_000) : 0;
}

/** Returns a tool name the event validator accepts, or `null` for anything else. */
export function safeToolName(name: string): string | null {
  return isTool(name) ? name : null;
}

/** Normalizes a #22 `kind` into the bounded token the event contract accepts. */
export function safeErrorKind(kind: string | undefined): string {
  const normalized = kind
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return normalized !== undefined && ERROR_KIND_PATTERN.test(normalized)
    ? normalized
    : FALLBACK_ERROR_KIND;
}

/** Projects a #23 termination onto the fixed `{ kind, source, stage }` shape. */
export function toEventTermination(termination: {
  readonly kind: string;
  readonly source: EventTermination["source"];
  readonly stage: EventTermination["stage"];
}): EventTermination {
  return {
    kind: ERROR_KIND_PATTERN.test(termination.kind) ? termination.kind : TERMINATION_FALLBACK_KIND,
    source: termination.source,
    stage: termination.stage,
  };
}

/** Opaque short digest of an operation key; the raw template never reaches events. */
export function operationKeyHash(operationKey: string): string {
  return createHash("sha256").update(operationKey).digest("hex").slice(0, 16);
}

interface SessionFields {
  readonly toolMode: SessionScope["toolMode"];
  readonly processStartEventId?: string;
}

export function prepareSession(
  recorder: EventRecorder,
  fields: SessionFields,
): { readonly scope: SessionScope; readonly negotiate: (protocolRevision?: string) => void } {
  const sessionId = recorder.newId();
  let sessionEventId: string | undefined;
  let negotiated = false;
  return {
    scope: {
      recorder,
      sessionId,
      toolMode: fields.toolMode,
      get sessionEventId() {
        return sessionEventId;
      },
    },
    negotiate(protocolRevision) {
      if (negotiated) return;
      negotiated = true;
      sessionEventId = recorder.record({
        eventName: "session.negotiated",
        sessionId,
        toolMode: fields.toolMode,
        ...(fields.processStartEventId === undefined
          ? {}
          : { parentId: fields.processStartEventId }),
        ...(protocolRevision === undefined ? {} : { protocolRevision }),
      });
    },
  };
}

export function startSession(
  recorder: EventRecorder,
  fields: SessionFields & { readonly protocolRevision?: string },
): SessionScope {
  const session = prepareSession(recorder, fields);
  session.negotiate(fields.protocolRevision);
  return session.scope;
}

export function startCall(
  session: SessionScope,
  toolName: string,
  instanceId?: string,
): { readonly scope: CallScope; readonly tool: string } {
  const tool = safeToolName(toolName) ?? "unknown";
  const callId = session.recorder.newId();
  const callStartEventId = session.recorder.record({
    eventName: "call.start",
    callId,
    sessionId: session.sessionId,
    ...(session.sessionEventId === undefined ? {} : { parentId: session.sessionEventId }),
    tool,
    ...(instanceId === undefined ? {} : { instanceId }),
  });
  return {
    tool,
    scope: {
      ...(instanceId === undefined ? {} : { instanceId }),
      recorder: session.recorder,
      callId,
      sessionId: session.sessionId,
      sessionEventId: session.sessionEventId,
      callStartEventId,
    },
  };
}

export function endCall(
  scope: CallScope,
  fields: {
    readonly tool: string;
    readonly outcome: CallOutcome;
    readonly isError: boolean;
    readonly startedAtMs: number;
    readonly termination?: EventTermination;
  },
): void {
  scope.recorder.record({
    eventName: "call.end",
    callId: scope.callId,
    ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
    ...(scope.callStartEventId === undefined ? {} : { parentId: scope.callStartEventId }),
    tool: safeToolName(fields.tool) ?? "unknown",
    outcome: fields.outcome,
    isError: fields.isError,
    durationUs: durationUsSince(fields.startedAtMs),
    ...(fields.termination === undefined ? {} : { termination: fields.termination }),
  } satisfies RuntimeEventInput);
}

export function startOperation(
  scope: CallScope,
  fields: {
    readonly method: HttpMethod;
    readonly operationKey?: string;
    readonly instanceId?: string;
  },
): OperationScope {
  const operationId = scope.recorder.newId();
  const operationStartEventId = scope.recorder.record({
    eventName: "operation.start",
    callId: scope.callId,
    ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
    ...(scope.callStartEventId === undefined ? {} : { parentId: scope.callStartEventId }),
    ...(fields.instanceId === undefined ? {} : { instanceId: fields.instanceId }),
    operationId,
    method: fields.method,
    ...(fields.operationKey === undefined
      ? {}
      : { operationKeyHash: operationKeyHash(fields.operationKey) }),
  });
  return {
    call: scope,
    operationId,
    instanceId: fields.instanceId,
    method: fields.method,
    operationStartEventId,
    startedAtMonotonicMs: performance.now(),
  };
}

export function endOperation(
  scope: OperationScope,
  fields: {
    readonly operationKey?: string;
    readonly source?: OperationEndEvent["source"];
    readonly stage?: OperationEndEvent["stage"];
    readonly dispatch: OperationEndEvent["dispatch"];
    readonly outcome?: OperationOutcome;
    readonly status?: number;
    readonly errorKind?: string;
    readonly httpAttempts: number;
    readonly responseBytes?: number;
    readonly termination?: EventTermination;
  },
): void {
  if (ENDED_OPERATIONS.has(scope)) return;
  ENDED_OPERATIONS.add(scope);
  scope.call.recorder.record({
    eventName: "operation.end",
    callId: scope.call.callId,
    ...(scope.call.sessionId === undefined ? {} : { sessionId: scope.call.sessionId }),
    ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    ...(scope.operationStartEventId === undefined ? {} : { parentId: scope.operationStartEventId }),
    operationId: scope.operationId,
    method: scope.method,
    dispatch: fields.dispatch,
    ...(fields.operationKey === undefined
      ? {}
      : { operationKeyHash: operationKeyHash(fields.operationKey) }),
    ...(fields.source === undefined ? {} : { source: fields.source }),
    ...(fields.stage === undefined ? {} : { stage: fields.stage }),
    durationUs: durationUsSince(scope.startedAtMonotonicMs),
    httpAttempts: Math.max(0, Math.min(1_000, Math.trunc(fields.httpAttempts))),
    ...(fields.outcome === undefined ? {} : { outcome: fields.outcome }),
    ...(fields.status === undefined ? {} : { status: fields.status }),
    ...(fields.errorKind === undefined ? {} : { errorKind: safeErrorKind(fields.errorKind) }),
    ...(fields.responseBytes === undefined ? {} : { responseBytes: fields.responseBytes }),
    ...(fields.termination === undefined ? {} : { termination: fields.termination }),
  } satisfies RuntimeEventInput);
}

export function startAttempt(scope: OperationScope, attemptNo: number): AttemptScope {
  const attemptStartEventId = scope.call.recorder.record({
    eventName: "http.attempt.start",
    callId: scope.call.callId,
    ...(scope.call.sessionId === undefined ? {} : { sessionId: scope.call.sessionId }),
    ...(scope.operationStartEventId === undefined ? {} : { parentId: scope.operationStartEventId }),
    ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    operationId: scope.operationId,
    attemptNo,
  });
  return {
    operation: scope,
    attemptNo,
    attemptStartEventId,
    startedAtMonotonicMs: performance.now(),
  };
}

export function endAttempt(
  scope: AttemptScope,
  fields: {
    readonly dispatch: HttpAttemptEndEvent["dispatch"];
    readonly status?: number;
    readonly responseBytes?: number;
    readonly wireBytes?: number;
    readonly errorKind?: string;
  },
): void {
  if (ENDED_ATTEMPTS.has(scope)) return;
  ENDED_ATTEMPTS.add(scope);
  scope.operation.call.recorder.record({
    eventName: "http.attempt.end",
    callId: scope.operation.call.callId,
    ...(scope.operation.call.sessionId === undefined
      ? {}
      : { sessionId: scope.operation.call.sessionId }),
    ...(scope.operation.instanceId === undefined ? {} : { instanceId: scope.operation.instanceId }),
    ...(scope.attemptStartEventId === undefined ? {} : { parentId: scope.attemptStartEventId }),
    operationId: scope.operation.operationId,
    attemptNo: scope.attemptNo,
    dispatch: fields.dispatch,
    durationUs: durationUsSince(scope.startedAtMonotonicMs),
    ...(fields.status === undefined ? {} : { status: fields.status }),
    ...(fields.responseBytes === undefined ? {} : { responseBytes: fields.responseBytes }),
    ...(fields.wireBytes === undefined ? {} : { wireBytes: fields.wireBytes }),
    ...(fields.errorKind === undefined ? {} : { errorKind: safeErrorKind(fields.errorKind) }),
  } satisfies RuntimeEventInput);
}

export function recordOutput(
  scope: CallScope,
  fields: Pick<OutputEndEvent, "truncated" | "dropped" | "outputBytes"> & {
    readonly outputChars?: number;
  },
): void {
  scope.recorder.record({
    eventName: "output.end",
    callId: scope.callId,
    ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
    ...(scope.callStartEventId === undefined ? {} : { parentId: scope.callStartEventId }),
    ...fields,
  } satisfies RuntimeEventInput);
}

/** Closed facts only: resource identities and contents never enter diagnostics. */
export function recordResource(scope: CallScope, fact: ResourceFact): void {
  scope.recorder.record({
    eventName: "resource.activity",
    callId: scope.callId,
    ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
    ...(scope.callStartEventId === undefined ? {} : { parentId: scope.callStartEventId }),
    action: fact.action,
    outcome: fact.outcome,
    bytes: fact.bytes,
    count: fact.count,
    ...(fact.kind === undefined ? {} : { kind: fact.kind }),
  });
}

export function startDiscovery(
  recorder: EventRecorder,
  instanceId: string,
): { readonly instanceId: string; readonly eventId: string | undefined } {
  const eventId = recorder.record({ eventName: "discovery.start", instanceId });
  return { instanceId, eventId };
}

export function endDiscovery(
  recorder: EventRecorder,
  started: { readonly instanceId: string; readonly eventId: string | undefined },
  fields: Pick<DiscoveryEndEvent, "outcome" | "durationUs"> & {
    readonly operationCount?: number;
    readonly warningCount?: number;
  },
): void {
  recorder.record({
    eventName: "discovery.end",
    instanceId: started.instanceId,
    ...(started.eventId === undefined ? {} : { parentId: started.eventId }),
    ...fields,
  } satisfies RuntimeEventInput);
}

export function recordProcessStart(
  recorder: EventRecorder,
  fields: Omit<Extract<RuntimeEventInput, { eventName: "process.start" }>, "eventName">,
): string | undefined {
  return recorder.record({ eventName: "process.start", ...fields } satisfies RuntimeEventInput);
}

export function recordProcessEnd(
  recorder: EventRecorder,
  fields: Omit<Extract<RuntimeEventInput, { eventName: "process.end" }>, "eventName">,
): void {
  recorder.record({ eventName: "process.end", ...fields } satisfies RuntimeEventInput);
}

export function recordHostDiagnostic(
  recorder: EventRecorder,
  diagnostic: HostDiagnosticEvent["diagnostic"],
  level: EventLevel,
  scope: { readonly sessionId?: string; readonly callId?: string; readonly parentId?: string } = {},
): void {
  recorder.record({
    eventName: "host.diagnostic",
    level,
    diagnostic,
    ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
    ...(scope.callId === undefined ? {} : { callId: scope.callId }),
    ...(scope.parentId === undefined ? {} : { parentId: scope.parentId }),
  } satisfies RuntimeEventInput);
}

const DELIVERED_OPERATIONS = new WeakSet<OperationScope>();

export type DeliveryObserver = (delivery: OperationDelivery) => void;

export function notifyDelivery(
  observer: DeliveryObserver | undefined,
  delivery: OperationDelivery,
): void {
  try {
    observer?.(delivery);
  } catch {}
}

/** Observes a host handoff only, never projection or consumption by the model. */
export function recordOperationDelivery(scope: OperationScope, delivery: OperationDelivery): void {
  if (DELIVERED_OPERATIONS.has(scope)) return;
  DELIVERED_OPERATIONS.add(scope);
  scope.call.recorder.record({
    eventName: "operation.delivery",
    operationId: scope.operationId,
    delivery,
    callId: scope.call.callId,
    ...(scope.call.sessionId === undefined ? {} : { sessionId: scope.call.sessionId }),
    ...(scope.instanceId === undefined ? {} : { instanceId: scope.instanceId }),
    ...(scope.operationStartEventId === undefined ? {} : { parentId: scope.operationStartEventId }),
  });
}
