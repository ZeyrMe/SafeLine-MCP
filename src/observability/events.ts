import type { ApprovalDecision, ApprovalMode } from "../approval/policy-types.js";
import type { DispatchState, ExecutionSource, ExecutionStage } from "../execution/results.js";
import type { ResourceFact } from "../resources/contracts.js";
import type { HttpMethod } from "../types/contracts.js";

export const EVENT_SCHEMA_VERSION = 1 as const;
export const DIAGNOSTIC_POLICY_VERSION = 1 as const;

export type EventLevel = "info" | "warn" | "error";
export type ToolMode = "codemode" | "conventional";
export type CallOutcome = "success" | "failure" | "cancelled";
export type OperationOutcome = "success" | "failure" | "unknown";
export type ProcessEndReason = "eof" | "signal" | "close" | "error" | "complete";
/**
 * State of the optional persistence layer when this process ended.
 *
 * `process.end` is recorded before the final drain, because it has to be part of
 * that drain. It therefore cannot report whether the drain succeeded: that
 * outcome is reported on stderr. `sinkState` only states what was already true
 * when the event was recorded.
 */
export type SinkState =
  /** Optional retention was disabled (`--log=off`). */
  | "off"
  /** No persistence was configured; events were only kept in memory. */
  | "memory"
  /** The JSONL sink had accepted every event handed to it so far. */
  | "file"
  /** The JSONL sink had already dropped or lost events. */
  | "degraded";

export const EVENT_NAMES = [
  "process.start",
  "process.end",
  "session.negotiated",
  "discovery.start",
  "discovery.end",
  "call.start",
  "call.end",
  "operation.start",
  "operation.end",
  "operation.delivery",
  "approval.start",
  "approval.end",
  "http.attempt.start",
  "http.attempt.end",
  "output.end",
  "resource.activity",
  "host.diagnostic",
  "sink.gap",
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export interface EventEnvelope {
  readonly schemaVersion: typeof EVENT_SCHEMA_VERSION;
  readonly policyVersion: typeof DIAGNOSTIC_POLICY_VERSION;
  readonly eventId: string;
  readonly processId: string;
  readonly seq: number;
  readonly timestamp: string;
  readonly monotonicUs: number;
  readonly eventName: EventName;
  readonly level: EventLevel;
  readonly parentId?: string;
  readonly sessionId?: string;
  readonly callId?: string;
  readonly instanceId?: string;
}

export interface EventTermination {
  readonly kind: string;
  readonly source: ExecutionSource;
  readonly stage: ExecutionStage;
}

export interface ProcessStartEvent extends EventEnvelope {
  readonly eventName: "process.start";
  readonly appVersion: string;
  readonly nodeMajor: number;
  readonly platform: string;
  readonly arch: string;
  readonly toolMode: ToolMode;
  readonly instanceCount: number;
  readonly sdkVersion: string;
}

export interface ProcessEndEvent extends EventEnvelope {
  readonly eventName: "process.end";
  readonly reason: ProcessEndReason;
  readonly exitCode?: number;
  readonly sinkState: SinkState;
}

export interface SessionNegotiatedEvent extends EventEnvelope {
  readonly eventName: "session.negotiated";
  readonly protocolRevision?: string;
  readonly toolMode?: ToolMode;
}

export interface DiscoveryStartEvent extends EventEnvelope {
  readonly eventName: "discovery.start";
  readonly instanceId: string;
}

export interface DiscoveryEndEvent extends EventEnvelope {
  readonly eventName: "discovery.end";
  readonly instanceId: string;
  readonly outcome: CallOutcome;
  readonly operationCount?: number;
  readonly durationUs: number;
  readonly warningCount?: number;
}

export interface CallStartEvent extends EventEnvelope {
  readonly eventName: "call.start";
  readonly tool: string;
}

export interface CallEndEvent extends EventEnvelope {
  readonly eventName: "call.end";
  readonly tool: string;
  readonly outcome: CallOutcome;
  readonly isError: boolean;
  readonly durationUs: number;
  readonly termination?: EventTermination;
}

export interface OperationStartEvent extends EventEnvelope {
  readonly eventName: "operation.start";
  readonly operationId: string;
  readonly method: HttpMethod;
  readonly operationKeyHash?: string;
}

export type OperationDelivery = "bridge_submitted" | "output_submitted" | "response_discarded";
export interface OperationDeliveryEvent extends EventEnvelope {
  readonly eventName: "operation.delivery";
  readonly operationId: string;
  readonly delivery: OperationDelivery;
}

export interface OperationEndEvent extends EventEnvelope {
  readonly operationKeyHash?: string;
  readonly source?: ExecutionSource;
  readonly stage?: ExecutionStage;
  readonly eventName: "operation.end";
  readonly operationId: string;
  readonly method: HttpMethod;
  readonly dispatch: DispatchState;
  readonly outcome?: OperationOutcome;
  readonly status?: number;
  readonly errorKind?: string;
  readonly httpAttempts: number;
  readonly responseBytes?: number;
  readonly durationUs: number;
  readonly termination?: EventTermination;
}

export interface HttpAttemptStartEvent extends EventEnvelope {
  readonly eventName: "http.attempt.start";
  readonly operationId: string;
  readonly attemptNo: number;
}

interface ApprovalStartEvent extends EventEnvelope {
  readonly eventName: "approval.start";
  readonly operationId: string;
  readonly approvalId: string;
  readonly policy: ApprovalMode;
  readonly capability: "form" | "unavailable";
}

interface ApprovalEndEvent extends EventEnvelope {
  readonly eventName: "approval.end";
  readonly operationId: string;
  readonly approvalId: string;
  readonly decision: ApprovalDecision;
  readonly consumed: boolean;
  readonly durationUs: number;
}

export interface HttpAttemptEndEvent extends EventEnvelope {
  readonly eventName: "http.attempt.end";
  readonly operationId: string;
  readonly attemptNo: number;
  readonly dispatch: DispatchState;
  readonly status?: number;
  readonly responseBytes?: number;
  readonly wireBytes?: number;
  readonly durationUs: number;
  readonly errorKind?: string;
}

export interface OutputEndEvent extends EventEnvelope {
  readonly eventName: "output.end";
  readonly truncated: boolean;
  readonly dropped: boolean;
  readonly outputBytes: number;
  readonly outputChars?: number;
}

export interface HostDiagnosticEvent extends EventEnvelope {
  readonly eventName: "host.diagnostic";
  readonly diagnostic:
    | "sdk.warning"
    | "sdk.error"
    | "transport.warning"
    | "log.sink"
    | "startup.warning";
}

interface ResourceActivityEvent extends EventEnvelope, ResourceFact {
  readonly eventName: "resource.activity";
}

export interface SinkGapEvent extends EventEnvelope {
  readonly eventName: "sink.gap";
  readonly gap: "memory" | "queue" | "size" | "sink" | "reader";
  readonly dropped: number;
}

export type RuntimeEvent =
  | ProcessStartEvent
  | ProcessEndEvent
  | SessionNegotiatedEvent
  | DiscoveryStartEvent
  | DiscoveryEndEvent
  | CallStartEvent
  | CallEndEvent
  | OperationStartEvent
  | OperationEndEvent
  | OperationDeliveryEvent
  | ApprovalStartEvent
  | ApprovalEndEvent
  | HttpAttemptStartEvent
  | HttpAttemptEndEvent
  | OutputEndEvent
  | ResourceActivityEvent
  | HostDiagnosticEvent
  | SinkGapEvent;

type GeneratedEventKey =
  | "schemaVersion"
  | "policyVersion"
  | "eventId"
  | "processId"
  | "seq"
  | "timestamp"
  | "monotonicUs";

type WithInputEnvelope<T> = T extends RuntimeEvent
  ? Omit<T, GeneratedEventKey | "level"> & { readonly level?: EventLevel }
  : never;

/** A caller-supplied event without the host-generated envelope fields. */
export type RuntimeEventInput = WithInputEnvelope<RuntimeEvent>;

export const CORE_EVENT_NAMES: ReadonlySet<EventName> = new Set<EventName>([
  "process.start",
  "process.end",
  "session.negotiated",
  "discovery.start",
  "discovery.end",
  "call.start",
  "call.end",
  "operation.start",
  "approval.start",
  "approval.end",
  "operation.end",
  "operation.delivery",
  "http.attempt.start",
  "http.attempt.end",
  "output.end",
  "resource.activity",
  "sink.gap",
]);

export function isCoreEventName(name: string): name is EventName {
  return CORE_EVENT_NAMES.has(name as EventName);
}

const ENVELOPE_REQUIRED_KEYS = [
  "schemaVersion",
  "policyVersion",
  "eventId",
  "processId",
  "seq",
  "timestamp",
  "monotonicUs",
  "eventName",
  "level",
] as const;

const ENVELOPE_OPTIONAL_KEYS = ["parentId", "sessionId", "callId", "instanceId"] as const;

const EVENT_NAME_SET: ReadonlySet<string> = new Set<string>(EVENT_NAMES);
const METHOD_SET: ReadonlySet<string> = new Set<string>(["GET", "POST", "PUT", "DELETE", "PATCH"]);
const TOOL_MODE_SET: ReadonlySet<string> = new Set<string>(["codemode", "conventional"]);
const CALL_OUTCOME_SET: ReadonlySet<string> = new Set<string>(["success", "failure", "cancelled"]);
const OPERATION_OUTCOME_SET: ReadonlySet<string> = new Set<string>([
  "success",
  "failure",
  "unknown",
]);
const DISPATCH_SET: ReadonlySet<string> = new Set<string>([
  "not-dispatched",
  "dispatched",
  "unknown",
]);
const DIAGNOSTIC_SET: ReadonlySet<string> = new Set<string>([
  "sdk.warning",
  "sdk.error",
  "transport.warning",
  "log.sink",
  "startup.warning",
]);
const GAP_SET: ReadonlySet<string> = new Set<string>(["memory", "queue", "size", "sink", "reader"]);
const PROCESS_END_REASON_SET: ReadonlySet<string> = new Set<string>([
  "eof",
  "signal",
  "close",
  "error",
  "complete",
]);
const SINK_STATE_SET: ReadonlySet<string> = new Set<string>(["off", "memory", "file", "degraded"]);
const SOURCE_SET: ReadonlySet<string> = new Set<string>([
  "local",
  "instance",
  "transport",
  "upstream",
  "business",
  "response",
  "budget",
  "sandbox",
  "cancellation",
]);
const STAGE_SET: ReadonlySet<string> = new Set<string>([
  "selection",
  "validation",
  "authorization",
  "dispatch",
  "request",
  "response",
  "parse",
  "budget",
  "script",
]);

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROCESS_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const EVENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,110}:\d{1,16}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/;
const TOKEN_PATTERN = /^[a-z0-9][a-z0-9_]{0,63}$/;
const OPERATION_HASH_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const PLATFORM_PATTERN = /^[a-z0-9]{1,32}$/;
const ARCH_PATTERN = /^[a-z0-9_]{1,32}$/;
const PROTOCOL_REVISION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONVENTIONAL_TOOL_PATTERN = /^safeline_[a-z0-9_]{1,54}_[a-f0-9]{12,64}$/;

type FieldValidator = (value: unknown) => boolean;

interface EventShape {
  readonly required: Readonly<Record<string, FieldValidator>>;
  readonly optional: Readonly<Record<string, FieldValidator>>;
}

function isBoundedPattern(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

const isOpaqueId: FieldValidator = (value) => isBoundedPattern(value, OPAQUE_ID_PATTERN);
const isProcessId: FieldValidator = (value) => isBoundedPattern(value, PROCESS_ID_PATTERN);
const isEventId: FieldValidator = (value) => isBoundedPattern(value, EVENT_ID_PATTERN);
const isVersion: FieldValidator = (value) => isBoundedPattern(value, VERSION_PATTERN);
const isToken: FieldValidator = (value) => isBoundedPattern(value, TOKEN_PATTERN);
const isOperationHash: FieldValidator = (value) => isBoundedPattern(value, OPERATION_HASH_PATTERN);
const isPlatform: FieldValidator = (value) => isBoundedPattern(value, PLATFORM_PATTERN);
const isArch: FieldValidator = (value) => isBoundedPattern(value, ARCH_PATTERN);
const isProtocolRevision: FieldValidator = (value) =>
  isBoundedPattern(value, PROTOCOL_REVISION_PATTERN);
const isBoolean: FieldValidator = (value) => typeof value === "boolean";

export function isTool(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 120) return false;
  if (
    value === "operation_chain" ||
    value === "feedback" ||
    value === "instances" ||
    value === "search" ||
    value === "execute" ||
    value === "unknown" ||
    value === "artifacts_read" ||
    value === "resources_read"
  ) {
    return true;
  }
  return CONVENTIONAL_TOOL_PATTERN.test(value);
}

function isIntegerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return isIntegerInRange(value, 0, Number.MAX_SAFE_INTEGER);
}

function isPositiveAttempt(value: unknown): value is number {
  return isIntegerInRange(value, 1, 10_000);
}

function isHttpStatus(value: unknown): value is number {
  return isIntegerInRange(value, 100, 599);
}

function isDurationUs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

function isMonotonicUs(value: unknown): value is number {
  return isDurationUs(value);
}

function isSequence(value: unknown): value is number {
  return isNonNegativeInteger(value);
}

function isTimestamp(value: unknown): value is string {
  if (!isBoundedPattern(value, ISO_TIMESTAMP_PATTERN)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function isEnumOf(values: ReadonlySet<string>): FieldValidator {
  return (value): value is string => typeof value === "string" && values.has(value);
}

const isMethod = isEnumOf(METHOD_SET);
const isToolMode = isEnumOf(TOOL_MODE_SET);
const isCallOutcome = isEnumOf(CALL_OUTCOME_SET);
const isOperationOutcome = isEnumOf(OPERATION_OUTCOME_SET);
const isDispatch = isEnumOf(DISPATCH_SET);
const isDiagnostic = isEnumOf(DIAGNOSTIC_SET);
const isGap = isEnumOf(GAP_SET);
const isProcessEndReason = isEnumOf(PROCESS_END_REASON_SET);
const isSinkState = isEnumOf(SINK_STATE_SET);
const isSource = isEnumOf(SOURCE_SET);
const isStage = isEnumOf(STAGE_SET);

function isTermination(value: unknown): value is EventTermination {
  if (!isPlainRecord(value)) return false;
  if (Object.getOwnPropertySymbols(value).length !== 0) return false;
  const keys = Object.getOwnPropertyNames(value);
  if (keys.length !== 3) return false;
  for (const key of keys) {
    if (key !== "kind" && key !== "source" && key !== "stage") return false;
  }
  const kind = readDataField(value, "kind");
  const source = readDataField(value, "source");
  const stage = readDataField(value, "stage");
  return isToken(kind.value) && isSource(source.value) && isStage(stage.value);
}

const isAppVersion = isVersion;
const isSdkVersion = isVersion;

const EVENT_SHAPES: Readonly<Record<EventName, EventShape>> = {
  "process.start": {
    required: {
      appVersion: isAppVersion,
      nodeMajor: (value) => isIntegerInRange(value, 0, 1_000),
      platform: isPlatform,
      arch: isArch,
      toolMode: isToolMode,
      instanceCount: (value) => isIntegerInRange(value, 0, 100_000),
      sdkVersion: isSdkVersion,
    },
    optional: {},
  },
  "process.end": {
    required: {
      reason: isProcessEndReason,
      sinkState: isSinkState,
    },
    optional: { exitCode: (value) => isIntegerInRange(value, -255, 255) },
  },
  "session.negotiated": {
    required: {},
    optional: { protocolRevision: isProtocolRevision, toolMode: isToolMode },
  },
  "discovery.start": { required: { instanceId: isOpaqueId }, optional: {} },
  "discovery.end": {
    required: {
      instanceId: isOpaqueId,
      outcome: isCallOutcome,
      durationUs: isDurationUs,
    },
    optional: {
      operationCount: isNonNegativeInteger,
      warningCount: isNonNegativeInteger,
    },
  },
  "call.start": { required: { tool: isTool }, optional: {} },
  "call.end": {
    required: {
      tool: isTool,
      outcome: isCallOutcome,
      isError: isBoolean,
      durationUs: isDurationUs,
    },
    optional: { termination: isTermination },
  },
  "operation.start": {
    required: { operationId: isOpaqueId, method: isMethod },
    optional: { operationKeyHash: isOperationHash },
  },
  "operation.delivery": {
    required: {
      operationId: isOpaqueId,
      delivery: isEnumOf(new Set(["bridge_submitted", "output_submitted", "response_discarded"])),
    },
    optional: {},
  },
  "operation.end": {
    required: {
      operationId: isOpaqueId,
      method: isMethod,
      dispatch: isDispatch,
      httpAttempts: (value) => isIntegerInRange(value, 0, 1_000),
      durationUs: isDurationUs,
    },
    optional: {
      operationKeyHash: isOperationHash,
      source: isSource,
      stage: isStage,
      outcome: isOperationOutcome,
      status: isHttpStatus,
      errorKind: isToken,
      responseBytes: isNonNegativeInteger,
      termination: isTermination,
    },
  },
  "approval.start": {
    required: {
      operationId: isOpaqueId,
      approvalId: isOpaqueId,
      policy: isEnumOf(new Set(["auto", "required", "off"])),
      capability: isEnumOf(new Set(["form", "unavailable"])),
    },
    optional: {},
  },
  "approval.end": {
    required: {
      operationId: isOpaqueId,
      approvalId: isOpaqueId,
      decision: isEnumOf(
        new Set([
          "accepted",
          "declined",
          "cancelled",
          "expired",
          "invalid_response",
          "client_error",
          "unavailable",
          "capacity",
          "display_unavailable",
        ]),
      ),
      consumed: isBoolean,
      durationUs: isDurationUs,
    },
    optional: {},
  },
  "http.attempt.start": {
    required: { operationId: isOpaqueId, attemptNo: isPositiveAttempt },
    optional: {},
  },
  "http.attempt.end": {
    required: {
      operationId: isOpaqueId,
      attemptNo: isPositiveAttempt,
      dispatch: isDispatch,
      durationUs: isDurationUs,
    },
    optional: {
      status: isHttpStatus,
      responseBytes: isNonNegativeInteger,
      wireBytes: isNonNegativeInteger,
      errorKind: isToken,
    },
  },
  "output.end": {
    required: {
      truncated: isBoolean,
      dropped: isBoolean,
      outputBytes: isNonNegativeInteger,
    },
    optional: { outputChars: isNonNegativeInteger },
  },
  "resource.activity": {
    required: {
      action: isEnumOf(new Set(["admission", "read", "release"])),
      outcome: isEnumOf(
        new Set(["accepted", "refused", "success", "unavailable", "expired", "closed"]),
      ),
      bytes: isNonNegativeInteger,
      count: isNonNegativeInteger,
    },
    optional: { kind: isEnumOf(new Set(["text", "json", "binary"])) },
  },
  "host.diagnostic": { required: { diagnostic: isDiagnostic }, optional: {} },
  "sink.gap": {
    required: { gap: isGap, dropped: isNonNegativeInteger },
    optional: {},
  },
};

const EVENT_VALIDATORS = new Map(
  EVENT_NAMES.map((name) => {
    const shape = EVENT_SHAPES[name];
    const keys = new Set<string>([...ENVELOPE_REQUIRED_KEYS, ...ENVELOPE_OPTIONAL_KEYS]);
    for (const key of Object.keys(shape.required)) keys.add(key);
    for (const key of Object.keys(shape.optional)) keys.add(key);
    return [
      name,
      { keys, required: Object.entries(shape.required), optional: Object.entries(shape.optional) },
    ] as const;
  }),
);

const INVALID_FIELD = Symbol("invalid-field");

interface FieldRead {
  readonly found: boolean;
  readonly value: unknown;
}

function readDataField(record: object, key: string): FieldRead {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) return { found: false, value: undefined };
  if (!("value" in descriptor)) return { found: true, value: INVALID_FIELD };
  return { found: true, value: descriptor.value };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function copyTermination(value: unknown): EventTermination | null {
  if (!isTermination(value) || !isPlainRecord(value)) return null;
  const kind = readDataField(value, "kind").value;
  const source = readDataField(value, "source").value;
  const stage = readDataField(value, "stage").value;
  if (typeof kind !== "string") return null;
  if (typeof source !== "string" || !SOURCE_SET.has(source)) return null;
  if (typeof stage !== "string" || !STAGE_SET.has(stage)) return null;
  return { kind, source: source as ExecutionSource, stage: stage as ExecutionStage };
}

/**
 * Strict structural validation. Returns a fresh `RuntimeEvent` copy, or `null` for
 * anything that does not match the exact per-kind allow-list.
 */
export function validateRuntimeEvent(value: unknown): RuntimeEvent | null {
  return validateEventFields(value, readDataField);
}

function readJsonField(record: Record<string, unknown>, key: string): FieldRead {
  return Object.hasOwn(record, key)
    ? { found: true, value: record[key] }
    : { found: false, value: undefined };
}

export function parseRuntimeEvent(text: string): RuntimeEvent | null {
  return validateEventFields(JSON.parse(text), readJsonField);
}

function validateEventFields(
  value: unknown,
  readField: (record: Record<string, unknown>, key: string) => FieldRead,
): RuntimeEvent | null {
  try {
    if (!isPlainRecord(value)) return null;
    if (Object.getOwnPropertySymbols(value).length !== 0) return null;

    const nameRead = readField(value, "eventName");
    if (typeof nameRead.value !== "string" || !EVENT_NAME_SET.has(nameRead.value)) return null;
    const eventName = nameRead.value as EventName;
    const shape = EVENT_VALIDATORS.get(eventName);
    if (shape === undefined) return null;

    for (const key of Object.getOwnPropertyNames(value)) {
      if (!shape.keys.has(key)) return null;
    }

    const result: Record<string, unknown> = {};
    const copyField = (key: string, validator: FieldValidator): boolean => {
      const read = readField(value, key);
      if (!read.found) return false;
      if (!validator(read.value)) return false;
      result[key] = read.value;
      return true;
    };

    for (const key of ENVELOPE_REQUIRED_KEYS) {
      const read = readField(value, key);
      if (!read.found) return null;
      const valid =
        key === "schemaVersion"
          ? read.value === EVENT_SCHEMA_VERSION
          : key === "policyVersion"
            ? read.value === DIAGNOSTIC_POLICY_VERSION
            : key === "eventId"
              ? isEventId(read.value)
              : key === "processId"
                ? isProcessId(read.value)
                : key === "seq"
                  ? isSequence(read.value)
                  : key === "timestamp"
                    ? isTimestamp(read.value)
                    : key === "monotonicUs"
                      ? isMonotonicUs(read.value)
                      : key === "eventName"
                        ? read.value === eventName
                        : read.value === "info" || read.value === "warn" || read.value === "error";
      if (!valid) return null;
      result[key] = read.value;
    }

    const processId = result["processId"];
    const seq = result["seq"];
    if (typeof processId !== "string" || typeof seq !== "number") return null;
    if (result["eventId"] !== `${processId}:${seq}`) return null;
    if (CORE_EVENT_NAMES.has(eventName) && result["level"] !== "info") return null;

    for (const key of ENVELOPE_OPTIONAL_KEYS) {
      const read = readField(value, key);
      if (!read.found) continue;
      if (!isOpaqueId(read.value)) return null;
      result[key] = read.value;
    }

    for (const [key, validator] of shape.required) {
      if (!copyField(key, validator)) return null;
    }
    for (const [key, validator] of shape.optional) {
      const read = readField(value, key);
      if (!read.found) continue;
      if (key === "termination") {
        const termination = copyTermination(read.value);
        if (termination === null) return null;
        result[key] = termination;
        continue;
      }
      if (!validator(read.value)) return null;
      result[key] = read.value;
    }

    return result as unknown as RuntimeEvent;
  } catch {
    return null;
  }
}

export function isRuntimeEvent(value: unknown): value is RuntimeEvent {
  return validateRuntimeEvent(value) !== null;
}

/** Projects host result termination; ignores message/body and accepts only existing enums. */
export function readEventTermination(value: unknown): EventTermination | undefined {
  if (!isPlainRecord(value)) return undefined;
  return (
    copyTermination({
      kind: readDataField(value, "kind").value,
      source: readDataField(value, "source").value,
      stage: readDataField(value, "stage").value,
    }) ?? undefined
  );
}
