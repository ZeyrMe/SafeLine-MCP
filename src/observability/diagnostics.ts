import { types } from "node:util";
import { z } from "zod";
import type { DiagnosticAuthority, InstanceManager } from "../instances/manager.js";
import { redactValueDetailed } from "../security/redaction-policy.js";
import { PACKAGE_VERSION, SDK_VERSION } from "../version.js";
import type { SessionScope } from "./context.js";
import { eventCallKey, type LocalEventReader, type LocalEventSnapshot } from "./event-reader.js";
import type {
  CallStartEvent,
  OperationEndEvent,
  OperationStartEvent,
  RuntimeEvent,
} from "./events.js";

export const DIAGNOSTIC_AREAS = [
  "startup",
  "discovery",
  "transport",
  "validation",
  "permissions",
  "execution",
] as const;
type Area = (typeof DIAGNOSTIC_AREAS)[number];
const MAX_FACTS = 20;
const MAX_REPORT_BYTES = 12 * 1024;
const instant = z
  .string()
  .length(24)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
export const diagnosticSelector = z
  .strictObject({
    area: z.enum(DIAGNOSTIC_AREAS).optional(),
    since: instant.optional(),
    until: instant.optional(),
    callId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
      .optional(),
  })
  .refine(({ since, until }) => since === undefined || until === undefined || since <= until);
export type DiagnosticSelector = z.infer<typeof diagnosticSelector>;

export function isDataObject(input: unknown): input is Record<string, unknown> {
  return (
    typeof input === "object" &&
    input !== null &&
    !types.isProxy(input) &&
    Object.getPrototypeOf(input) === Object.prototype &&
    Object.getOwnPropertySymbols(input).length === 0 &&
    Object.values(Object.getOwnPropertyDescriptors(input)).every(
      (field) => field.enumerable && "value" in field,
    )
  );
}

interface Fact {
  readonly event: RuntimeEvent["eventName"];
  readonly observedAt: string;
  readonly area: Area;
  readonly outcome?: "success" | "failure" | "cancelled" | "unknown";
  readonly source?: OperationEndEvent["source"];
  readonly stage?: OperationEndEvent["stage"];
  readonly status?: number;
  readonly dispatch?: OperationEndEvent["dispatch"];
  readonly httpAttempts?: number;
  readonly durationMs?: number;
  readonly warnings?: number;
  readonly diagnostic?: string;
}

export interface DiagnosticReport {
  readonly version: 1;
  readonly status: LocalEventSnapshot["status"];
  readonly source: LocalEventSnapshot["source"] | "unavailable";
  readonly runtime: {
    readonly appVersion: string;
    readonly sdkVersion: string;
    readonly nodeMajor: number;
    readonly platform: string;
    readonly arch: string;
    readonly toolMode: SessionScope["toolMode"];
    readonly transport: DiagnosticAuthority["transport"];
    readonly instanceStatus: DiagnosticAuthority["status"];
    readonly approval: InstanceManager["approvalMode"];
  } | null;
  readonly evidence: readonly Fact[];
  readonly missing: readonly string[];
  readonly hints: readonly string[];
}

function unavailable(): DiagnosticReport {
  return {
    version: 1,
    status: "unavailable",
    source: "unavailable",
    runtime: null,
    evidence: [],
    missing: ["evidence_unavailable"],
    hints: [],
  };
}

function operationArea(event: OperationEndEvent): Area {
  if (
    event.stage === "authorization" ||
    event.errorKind === "permission_denied" ||
    event.errorKind === "operation_not_allowed"
  )
    return "permissions";
  if (event.stage === "validation") return "validation";
  if (event.stage === "selection") return "discovery";
  if (event.source === "transport" || event.source === "upstream" || event.source === "response")
    return "transport";
  return "execution";
}

interface CallEvidence {
  readonly start: CallStartEvent;
  readonly pending: Map<string, OperationStartEvent>;
  readonly operations: Set<string>;
  unattributed: boolean;
  ended: boolean;
}

function scopedCalls(
  snapshot: LocalEventSnapshot,
  authority: DiagnosticAuthority,
): Map<string, CallEvidence> {
  const calls = new Map<string, CallEvidence>();
  const excluded = new Set(snapshot.conflictedCalls);
  for (const event of snapshot.events) {
    if (event.callId === undefined) continue;
    const key = eventCallKey(event);
    if (excluded.has(key)) continue;
    const call = calls.get(key);
    if (event.instanceId !== undefined && event.instanceId !== authority.instanceId) {
      excluded.add(key);
    } else if (event.eventName === "call.start") {
      if (call || event.instanceId !== authority.instanceId) excluded.add(key);
      else
        calls.set(key, {
          start: event,
          pending: new Map(),
          operations: new Set(),
          unattributed: false,
          ended: false,
        });
    } else if (!call) {
      excluded.add(key);
    } else if (event.eventName === "call.end") {
      if (call.ended || event.parentId !== call.start.eventId || event.tool !== call.start.tool)
        excluded.add(key);
      call.ended = true;
    } else if (event.eventName === "operation.start") {
      if (
        event.instanceId !== authority.instanceId ||
        event.parentId !== call.start.eventId ||
        call.operations.has(event.operationId)
      )
        excluded.add(key);
      else {
        call.operations.add(event.operationId);
        call.pending.set(event.operationId, event);
      }
    } else if (event.eventName === "operation.end") {
      const start = call.pending.get(event.operationId);
      if (
        !start ||
        event.instanceId !== authority.instanceId ||
        event.parentId !== start.eventId ||
        start.method !== event.method ||
        (event.operationKeyHash === undefined
          ? event.dispatch !== "not-dispatched" ||
            event.httpAttempts !== 0 ||
            event.outcome !== "failure"
          : authority.operations.get(event.operationKeyHash)?.method !== event.method)
      )
        excluded.add(key);
      call.pending.delete(event.operationId);
    }
  }
  for (const key of excluded) calls.delete(key);
  for (const call of calls.values()) {
    for (const operation of call.pending.values()) {
      if (
        !operation.operationKeyHash ||
        authority.operations.get(operation.operationKeyHash)?.method !== operation.method
      ) {
        call.pending.delete(operation.operationId);
        call.unattributed = true;
      }
    }
  }
  return calls;
}

const DIAGNOSTIC_KINDS = new Set([
  "connection",
  "timeout",
  "rate_limit",
  "response_parse",
  "aborted",
  "response_too_large",
  "unsupported_encoding",
]);

function project(
  event: RuntimeEvent,
  authority: DiagnosticAuthority,
  calls: ReadonlyMap<string, CallEvidence>,
): Fact | undefined {
  const provenance = { event: event.eventName, observedAt: event.timestamp };
  if (event.instanceId === undefined && event.callId === undefined) {
    switch (event.eventName) {
      case "process.start":
      case "session.negotiated":
        return { ...provenance, area: "startup" };
      case "process.end":
        return event.reason === "error"
          ? { ...provenance, area: "startup", outcome: "failure" }
          : undefined;
      case "host.diagnostic":
        return {
          ...provenance,
          area: "startup",
          diagnostic: event.diagnostic === "transport.warning" ? "stdio.warning" : event.diagnostic,
        };
    }
  }
  if (event.instanceId !== authority.instanceId) return;
  if (event.eventName === "discovery.end" && event.callId === undefined) {
    return {
      ...provenance,
      area: "discovery",
      outcome: event.outcome,
      durationMs: Math.round(event.durationUs / 1000),
      ...(event.warningCount === undefined ? {} : { warnings: event.warningCount }),
    };
  }
  if (event.callId === undefined) return;
  const call = calls.get(eventCallKey(event));
  if (!call) return;
  if (event.eventName === "operation.start" && call.pending.get(event.operationId) === event) {
    return { ...provenance, area: "execution", dispatch: "unknown", outcome: "unknown" };
  }
  if (event.eventName === "call.end" && call.unattributed) return;
  if (
    event.eventName === "call.end" &&
    event.outcome === "failure" &&
    call.operations.size === 0 &&
    event.tool.startsWith("safeline_") &&
    event.termination?.kind === "invalid_tool_arguments" &&
    event.termination.source === "local" &&
    event.termination.stage === "validation"
  ) {
    return {
      ...provenance,
      area: "validation",
      source: "local",
      stage: "validation",
      dispatch: "not-dispatched",
      outcome: "failure",
    };
  }
  if (
    event.eventName === "call.end" &&
    event.outcome !== "success" &&
    (event.tool === "execute" || event.tool === "search")
  ) {
    return {
      ...provenance,
      area: "execution",
      outcome: event.outcome,
      durationMs: Math.round(event.durationUs / 1000),
      ...(event.termination === undefined
        ? {}
        : { source: event.termination.source, stage: event.termination.stage }),
    };
  }
  if (event.eventName !== "operation.end" || event.outcome === "success") return;
  const area = operationArea(event);
  if (event.operationKeyHash === undefined) {
    return {
      ...provenance,
      area,
      dispatch: event.dispatch,
      outcome: "failure",
      stage: event.stage,
    };
  }
  return {
    ...provenance,
    area,
    source: event.source,
    stage: event.stage,
    dispatch: event.dispatch,
    outcome: event.outcome ?? "unknown",
    httpAttempts: event.httpAttempts,
    durationMs: Math.round(event.durationUs / 1000),
    ...(event.errorKind !== undefined && DIAGNOSTIC_KINDS.has(event.errorKind)
      ? { diagnostic: event.errorKind }
      : {}),
    ...(event.status === undefined ? {} : { status: event.status }),
  };
}

function suggest(facts: readonly Fact[]): string[] {
  const hints = new Set<string>();
  for (const fact of facts) {
    if (fact.outcome === "unknown" || fact.dispatch === "unknown")
      hints.add("verify_outcome_before_retry");
    if (fact.outcome === "failure" || fact.diagnostic !== undefined || (fact.warnings ?? 0) > 0) {
      hints.add(`review_${fact.area}`);
    }
  }
  return [...hints];
}

export class LocalDiagnostics {
  readonly #closed = new AbortController();
  readonly #manager: InstanceManager;
  readonly #session: SessionScope;
  readonly #reader: LocalEventReader | undefined;

  constructor(manager: InstanceManager, session: SessionScope, reader?: LocalEventReader) {
    this.#manager = manager;
    this.#session = session;
    this.#reader = reader;
  }

  close(): void {
    this.#closed.abort();
  }

  async extract(
    instance: string,
    input: unknown = {},
    signal?: AbortSignal,
  ): Promise<DiagnosticReport> {
    if (!isDataObject(input)) throw new Error("Invalid diagnostic selector");
    const parsed = diagnosticSelector.safeParse(input);
    if (!parsed.success) throw new Error("Invalid diagnostic selector");
    const { area, callId, since, until } = parsed.data;
    const current = this.#closed.signal;
    const combined = signal === undefined ? current : AbortSignal.any([current, signal]);
    if (combined.aborted || !this.#reader || this.#session.recorder !== this.#manager.recorder)
      return unavailable();
    const before = this.#manager.getDiagnosticAuthority(instance);
    if (!before) return unavailable();
    const { sessionId, recorder } = this.#session;
    const snapshot = await this.#reader
      .readLocalEvents(
        { processId: recorder.processId, sessionId, diagnosticInstanceId: before.instanceId },
        callId === undefined ? {} : { callId },
        combined,
      )
      .catch(() => undefined);
    if (
      !snapshot ||
      combined.aborted ||
      snapshot.issues.some((issue) => issue.code === "read_unavailable")
    )
      return unavailable();
    const authority = this.#manager.getDiagnosticAuthority(instance);
    if (authority?.instanceId !== before.instanceId || authority.status !== before.status)
      return unavailable();
    const missing = new Set<string>();
    if (snapshot.source === "off") missing.add("logging_disabled");
    if (snapshot.coverage.memoryDropped > 0) missing.add("retention_gap");
    if (
      snapshot.coverage.truncated ||
      snapshot.coverage.sequenceIntervals > 0 ||
      snapshot.issues.length > 0 ||
      snapshot.coverage.sinkState === "degraded"
    )
      missing.add("incomplete_source");
    const calls = scopedCalls(snapshot, authority);
    const uncertain: Fact[] = [];
    const other: Fact[] = [];
    for (let index = snapshot.events.length - 1; index >= 0; index--) {
      const event = snapshot.events[index];
      if (
        !event ||
        (since !== undefined && event.timestamp < since) ||
        (until !== undefined && event.timestamp > until) ||
        event.processId !== recorder.processId ||
        (event.sessionId !== undefined && event.sessionId !== sessionId)
      )
        continue;
      if (event.callId !== undefined && event.sessionId !== sessionId) continue;
      const fact = project(event, authority, calls);
      if (!fact || (area !== undefined && fact.area !== area)) continue;
      if (fact.event === "operation.start") missing.add("operation_end_missing");
      if (event.callId && calls.get(eventCallKey(event))?.unattributed)
        missing.add("incomplete_call");
      if (uncertain.length + other.length >= MAX_FACTS) missing.add("selection_limit");
      const group = fact.outcome === "unknown" || fact.dispatch === "unknown" ? uncertain : other;
      if (group.length < MAX_FACTS) group.push(fact);
    }
    const evidence = [...uncertain, ...other].slice(0, MAX_FACTS);
    if (!evidence.length && !missing.size) missing.add("no_matching_events");
    const report: DiagnosticReport = {
      version: 1,
      status: !evidence.length ? "unavailable" : missing.size ? "partial" : "available",
      source: snapshot.source,
      runtime: {
        appVersion: PACKAGE_VERSION,
        sdkVersion: SDK_VERSION,
        nodeMajor: Number(process.versions.node.split(".")[0]),
        platform: process.platform,
        arch: process.arch,
        toolMode: this.#session.toolMode,
        transport: authority.transport,
        instanceStatus: authority.status,
        approval: this.#manager.approvalMode,
      },
      evidence,
      missing: [...missing],
      hints: suggest(evidence),
    };
    const checked = redactValueDetailed(report, "diagnostic", {
      secrets: this.#manager.secretRefs,
    });
    const text = JSON.stringify(report);
    if (
      checked.truncated ||
      JSON.stringify(checked.value) !== text ||
      Buffer.byteLength(text) > MAX_REPORT_BYTES
    )
      return unavailable();
    return checked.value as DiagnosticReport;
  }
}
