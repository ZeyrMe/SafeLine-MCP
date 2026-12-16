/**
 * Independent RuntimeEvent v1 fixtures for operation-chain reconstruction.
 *
 * These builders intentionally do not import the production reconstructor. They
 * encode the event envelope, correlation fields and explicit parent edges that
 * the production reader accepts, so a test failure points at reconstruction
 * semantics rather than at a copied oracle.
 */

export type RawEvent = Record<string, unknown>;

export const BASE_MS = Date.parse("2026-12-12T00:00:00.000Z");

interface Link {
  readonly parentSeq?: number;
  readonly parentId?: string;
}

export interface EmitOptions extends Link {
  readonly seq?: number;
  readonly timestamp?: string;
  readonly monotonicUs?: number;
  readonly level?: "info" | "warn" | "error";
}

function linkFields(trace: Trace, link: Link): { parentId?: string } {
  if (link.parentId !== undefined) return { parentId: link.parentId };
  if (link.parentSeq !== undefined) return { parentId: trace.id(link.parentSeq) };
  return {};
}

export class Trace {
  readonly processId: string;
  readonly baseMs: number;
  readonly events: RawEvent[] = [];
  #nextSeq = 0;

  constructor(processId = "proc15a", baseMs = BASE_MS) {
    this.processId = processId;
    this.baseMs = baseMs;
  }

  id(seq: number): string {
    return `${this.processId}:${seq}`;
  }

  emit(
    eventName: string,
    fields: Record<string, unknown> = {},
    options: EmitOptions = {},
  ): RawEvent {
    const seq = options.seq ?? this.#nextSeq;
    this.#nextSeq =
      options.seq === undefined ? this.#nextSeq + 1 : Math.max(this.#nextSeq, seq + 1);
    const event: RawEvent = {
      schemaVersion: 1,
      policyVersion: 1,
      eventId: this.id(seq),
      processId: this.processId,
      seq,
      timestamp: options.timestamp ?? new Date(this.baseMs + seq * 1_000).toISOString(),
      monotonicUs: options.monotonicUs ?? seq * 1_000,
      eventName,
      level: options.level ?? "info",
      ...linkFields(this, options),
      ...fields,
    };
    this.events.push(event);
    return event;
  }

  clone(event: RawEvent, overrides: Record<string, unknown> = {}): RawEvent {
    return structuredClone({ ...event, ...overrides });
  }
}

export function processStart(trace: Trace, seq = 0): RawEvent {
  return trace.emit(
    "process.start",
    {
      appVersion: "1.1.1",
      nodeMajor: 24,
      platform: "test",
      arch: "test",
      toolMode: "codemode",
      instanceCount: 1,
      sdkVersion: "2.5.0",
    },
    { seq },
  );
}

export function processEnd(
  trace: Trace,
  seq: number,
  reason = "eof",
  sinkState = "memory",
): RawEvent {
  return trace.emit("process.end", { reason, sinkState }, { seq });
}

export function session(trace: Trace, seq: number, sessionId = "s1", parentSeq = 0): RawEvent {
  return trace.emit("session.negotiated", { sessionId, toolMode: "codemode" }, { seq, parentSeq });
}

interface CallLink extends Link {
  readonly callId: string;
  readonly sessionId?: string;
}

export function callStart(
  trace: Trace,
  seq: number,
  fields: CallLink & { readonly tool?: string },
): RawEvent {
  return trace.emit(
    "call.start",
    {
      callId: fields.callId,
      ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
      tool: fields.tool ?? "execute",
    },
    { seq, ...linkFields(trace, fields) },
  );
}

export function callEnd(
  trace: Trace,
  seq: number,
  fields: CallLink & {
    readonly tool?: string;
    readonly outcome?: "success" | "failure" | "cancelled";
    readonly isError?: boolean;
    readonly durationUs?: number;
  },
): RawEvent {
  return trace.emit(
    "call.end",
    {
      callId: fields.callId,
      ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
      tool: fields.tool ?? "execute",
      outcome: fields.outcome ?? "success",
      isError: fields.isError ?? false,
      durationUs: fields.durationUs ?? 1_000,
    },
    { seq, ...linkFields(trace, fields) },
  );
}

interface OperationLink extends CallLink {
  readonly instanceId?: string;
  readonly operationId: string;
}

function operationFields(fields: OperationLink): Record<string, unknown> {
  return {
    callId: fields.callId,
    ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
    ...(fields.instanceId === undefined ? {} : { instanceId: fields.instanceId }),
    operationId: fields.operationId,
  };
}

export function operationStart(
  trace: Trace,
  seq: number,
  fields: OperationLink & {
    readonly method?: string;
    readonly operationKeyHash?: string;
  },
): RawEvent {
  return trace.emit(
    "operation.start",
    {
      ...operationFields(fields),
      method: fields.method ?? "POST",
      ...(fields.operationKeyHash === undefined
        ? {}
        : { operationKeyHash: fields.operationKeyHash }),
    },
    { seq, ...linkFields(trace, fields) },
  );
}

export function operationEnd(
  trace: Trace,
  seq: number,
  fields: OperationLink & {
    readonly method?: string;
    readonly dispatch: "not-dispatched" | "dispatched" | "unknown";
    readonly outcome?: "success" | "failure" | "unknown";
    readonly status?: number;
    readonly errorKind?: string;
    readonly source?: string;
    readonly stage?: string;
    readonly operationKeyHash?: string;
    readonly httpAttempts?: number;
    readonly responseBytes?: number;
  },
): RawEvent {
  return trace.emit(
    "operation.end",
    {
      ...operationFields(fields),
      method: fields.method ?? "POST",
      dispatch: fields.dispatch,
      ...(fields.outcome === undefined ? {} : { outcome: fields.outcome }),
      ...(fields.status === undefined ? {} : { status: fields.status }),
      ...(fields.errorKind === undefined ? {} : { errorKind: fields.errorKind }),
      ...(fields.source === undefined ? {} : { source: fields.source }),
      ...(fields.stage === undefined ? {} : { stage: fields.stage }),
      ...(fields.operationKeyHash === undefined
        ? {}
        : { operationKeyHash: fields.operationKeyHash }),
      httpAttempts: fields.httpAttempts ?? 0,
      ...(fields.responseBytes === undefined ? {} : { responseBytes: fields.responseBytes }),
      durationUs: 900,
    },
    { seq, ...linkFields(trace, fields) },
  );
}

interface AttemptLink extends OperationLink {
  readonly attemptNo: number;
}

export function attemptStart(trace: Trace, seq: number, fields: AttemptLink): RawEvent {
  return trace.emit(
    "http.attempt.start",
    { ...operationFields(fields), attemptNo: fields.attemptNo },
    { seq, ...linkFields(trace, fields) },
  );
}

export function attemptEnd(
  trace: Trace,
  seq: number,
  fields: AttemptLink & {
    readonly dispatch: "not-dispatched" | "dispatched" | "unknown";
    readonly status?: number;
    readonly errorKind?: string;
    readonly responseBytes?: number;
  },
): RawEvent {
  return trace.emit(
    "http.attempt.end",
    {
      ...operationFields(fields),
      attemptNo: fields.attemptNo,
      dispatch: fields.dispatch,
      durationUs: 800,
      ...(fields.status === undefined ? {} : { status: fields.status }),
      ...(fields.errorKind === undefined ? {} : { errorKind: fields.errorKind }),
      ...(fields.responseBytes === undefined ? {} : { responseBytes: fields.responseBytes }),
    },
    { seq, ...linkFields(trace, fields) },
  );
}

export function approvalStart(
  trace: Trace,
  seq: number,
  fields: OperationLink & {
    readonly approvalId: string;
    readonly policy?: "auto" | "required" | "off";
    readonly capability?: "form" | "unavailable";
  },
): RawEvent {
  return trace.emit(
    "approval.start",
    {
      ...operationFields(fields),
      approvalId: fields.approvalId,
      policy: fields.policy ?? "required",
      capability: fields.capability ?? "form",
    },
    { seq, ...linkFields(trace, fields) },
  );
}

export function approvalEnd(
  trace: Trace,
  seq: number,
  fields: OperationLink & {
    readonly approvalId: string;
    readonly decision:
      | "accepted"
      | "declined"
      | "cancelled"
      | "expired"
      | "invalid_response"
      | "client_error"
      | "unavailable"
      | "capacity"
      | "display_unavailable";
    readonly consumed: boolean;
  },
): RawEvent {
  return trace.emit(
    "approval.end",
    {
      ...operationFields(fields),
      approvalId: fields.approvalId,
      decision: fields.decision,
      consumed: fields.consumed,
      durationUs: 500,
    },
    { seq, ...linkFields(trace, fields) },
  );
}

export function operationDelivery(
  trace: Trace,
  seq: number,
  fields: OperationLink & {
    readonly delivery: "bridge_submitted" | "output_submitted" | "response_discarded";
  },
): RawEvent {
  return trace.emit(
    "operation.delivery",
    { ...operationFields(fields), delivery: fields.delivery },
    { seq, ...linkFields(trace, fields) },
  );
}

export function outputEnd(
  trace: Trace,
  seq: number,
  fields: CallLink & {
    readonly truncated?: boolean;
    readonly dropped?: boolean;
    readonly outputBytes?: number;
    readonly outputChars?: number;
  },
): RawEvent {
  return trace.emit(
    "output.end",
    {
      callId: fields.callId,
      ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
      truncated: fields.truncated ?? false,
      dropped: fields.dropped ?? false,
      outputBytes: fields.outputBytes ?? 10,
      ...(fields.outputChars === undefined ? {} : { outputChars: fields.outputChars }),
    },
    { seq, ...linkFields(trace, fields) },
  );
}

export function resourceActivity(
  trace: Trace,
  seq: number,
  fields: CallLink & {
    readonly action: "admission" | "read" | "release";
    readonly outcome: "accepted" | "refused" | "success" | "unavailable" | "expired" | "closed";
    readonly bytes?: number;
    readonly count?: number;
    readonly kind?: "text" | "json" | "binary";
  },
): RawEvent {
  return trace.emit(
    "resource.activity",
    {
      callId: fields.callId,
      ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
      action: fields.action,
      outcome: fields.outcome,
      bytes: fields.bytes ?? 0,
      count: fields.count ?? 1,
      ...(fields.kind === undefined ? {} : { kind: fields.kind }),
    },
    { seq, ...linkFields(trace, fields) },
  );
}

/** Deterministic permutation helper; the seed only controls input array order. */
export function shuffle<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0 || 1;
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const other = (state >>> 0) % (index + 1);
    const left = result[index];
    const right = result[other];
    if (left === undefined || right === undefined) continue;
    result[index] = right;
    result[other] = left;
  }
  return result;
}
