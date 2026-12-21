import {
  eventCallKey,
  LOCAL_EVENT_LIMITS,
  normalizeLocalEvents,
  type EventIssue,
  type LocalEventSnapshot,
} from "../observability/event-reader.js";
import type { RuntimeEvent } from "../observability/events.js";
import type { DispatchState } from "../execution/results.js";

type Start = Extract<RuntimeEvent, { eventName: "operation.start" }>;
type End = Extract<RuntimeEvent, { eventName: "operation.end" }>;
export type ChainOutcome = "observed_success" | "failed" | "partial" | "unknown";
export type ChainCompleteness = "observed-complete" | "partial" | "conflicted";
export interface ChainAttempt {
  readonly ordinal: number;
  readonly dispatch: DispatchState;
  readonly status?: number;
  readonly errorKind?: string;
  readonly completeness: ChainCompleteness;
  readonly evidence: readonly RuntimeEvent[];
}
export interface ChainApproval {
  readonly approvalId: string;
  readonly policy: string;
  readonly capability: string;
  readonly decision: string;
  readonly consumed: boolean | "unknown";
  readonly completeness: ChainCompleteness;
  readonly evidence: readonly RuntimeEvent[];
}
export interface ChainOperation {
  readonly operationId: string;
  readonly instanceId: string | undefined;
  readonly method: string;
  readonly start: Start | undefined;
  readonly end: End | undefined;
  readonly dispatch: DispatchState;
  readonly serviceOutcome: "success" | "failure" | "business_error" | "unknown";
  readonly delivery: "bridge_submitted" | "output_submitted" | "response_discarded" | "unknown";
  readonly completeness: ChainCompleteness;
  readonly issues: readonly string[];
  readonly attempts: readonly ChainAttempt[];
  readonly approvals: readonly ChainApproval[];
  readonly evidence: readonly RuntimeEvent[];
}
export interface ReconstructedChain {
  readonly callId: string;
  readonly processId: string;
  readonly sessionId: string;
  readonly start: Extract<RuntimeEvent, { eventName: "call.start" }> | undefined;
  readonly end: Extract<RuntimeEvent, { eventName: "call.end" }> | undefined;
  readonly output: Extract<RuntimeEvent, { eventName: "output.end" }> | undefined;
  readonly operations: readonly ChainOperation[];
  readonly outcome: ChainOutcome;
  readonly completeness: ChainCompleteness;
  readonly issues: readonly string[];
  readonly evidence: readonly RuntimeEvent[];
}
const PARENTS: Readonly<Record<string, string>> = {
  "session.negotiated": "process.start",
  "call.start": "session.negotiated",
  "call.end": "call.start",
  "operation.start": "call.start",
  "operation.end": "operation.start",
  "operation.delivery": "operation.start",
  "http.attempt.start": "operation.start",
  "http.attempt.end": "http.attempt.start",
  "approval.start": "operation.start",
  "approval.end": "approval.start",
  "output.end": "call.start",
  "resource.activity": "call.start",
  "discovery.end": "discovery.start",
};
function group<T>(items: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const list = result.get(id);
    if (list === undefined) result.set(id, [item]);
    else list.push(item);
  }
  return result;
}
export function summarizeOperations(operations: readonly ChainOperation[]): ChainOutcome {
  if (operations.length === 0) return "unknown";
  const success = operations.filter(
    (op) => op.serviceOutcome === "success" && op.completeness !== "conflicted",
  ).length;
  const failures = operations.filter(
    (op) =>
      (op.serviceOutcome === "failure" || op.serviceOutcome === "business_error") &&
      op.dispatch !== "unknown" &&
      op.completeness !== "conflicted",
  ).length;
  if (
    success === operations.length &&
    operations.every((op) => op.completeness === "observed-complete")
  )
    return "observed_success";
  if (success > 0) return "partial";
  if (failures === operations.length) return "failed";
  return "unknown";
}
/** Deterministic, bounded, I/O-free. Input order and wall-clock order never establish parentage. */
export function reconstructChains(
  values: readonly unknown[],
  conflictedCalls: readonly string[] = [],
  conflictedOperations: readonly string[] = [],
): { chains: readonly ReconstructedChain[]; issues: readonly EventIssue[] } {
  const normalized = normalizeLocalEvents(values);
  return reconstructSnapshot({
    ...normalized,
    conflictedCalls: [...normalized.conflictedCalls, ...conflictedCalls],
    conflictedOperations: [...normalized.conflictedOperations, ...conflictedOperations],
  });
}

export function reconstructSnapshot(
  normalized: Pick<
    LocalEventSnapshot,
    "events" | "issues" | "conflictedCalls" | "conflictedOperations"
  >,
  selectOperation?: (event: RuntimeEvent) => boolean,
): { chains: readonly ReconstructedChain[]; issues: readonly EventIssue[] } {
  const { events, conflictedCalls, conflictedOperations } = normalized;
  const byId = new Map<string, RuntimeEvent>();
  const invalid = new Set<string>();
  const missing = new Set<string>();
  const badCalls = new Set(conflictedCalls);
  const specificallyConflictedCalls = new Set(
    conflictedOperations.map((key) => key.slice(0, key.lastIndexOf("\0"))),
  );
  const ambiguousCalls = new Set(
    conflictedCalls.filter((key) => !specificallyConflictedCalls.has(key)),
  );
  const badOperations = new Set(conflictedOperations);
  const badOperationOwners = new Set<string>();
  const issues: EventIssue[] = [...normalized.issues];
  const note = (code: string, event: RuntimeEvent): void => {
    if (issues.length < LOCAL_EVENT_LIMITS.issues) issues.push({ code, eventId: event.eventId });
  };
  const operationOwners = new Map<string, string>();
  const approvalOwners = new Map<string, { operation: string; call: string }>();
  const badApprovalOwners = new Set<string>();
  const selected = new Set<string>();
  for (const event of events) {
    byId.set(event.eventId, event);
    if ("operationId" in event) {
      const key = `${event.processId}\0${event.sessionId ?? ""}\0${event.operationId}`;
      const call = eventCallKey(event);
      if (event.callId !== undefined && selectOperation?.(event)) selected.add(event.callId);
      const owner = operationOwners.get(key);
      if (owner !== undefined && owner !== call) {
        badOperationOwners.add(key);
        badCalls.add(owner);
        badCalls.add(call);
        invalid.add(event.eventId);
        note("conflicting_owner", event);
      } else operationOwners.set(key, call);
    }
    if ("approvalId" in event) {
      const key = `${event.processId}\0${event.sessionId ?? ""}\0${event.approvalId}`;
      const owner = approvalOwners.get(key);
      const call = eventCallKey(event);
      if (owner !== undefined && (owner.operation !== event.operationId || owner.call !== call)) {
        badApprovalOwners.add(key);
        badCalls.add(owner.call);
        badCalls.add(call);
        invalid.add(event.eventId);
        note("conflicting_approval_owner", event);
      } else approvalOwners.set(key, { operation: event.operationId, call });
    }
  }
  const candidates =
    selectOperation === undefined
      ? events
      : events.filter((event) => event.callId === undefined || selected.has(event.callId));
  const visited: string[] = [];
  for (const event of candidates) {
    if (event.parentId === undefined) {
      if (PARENTS[event.eventName] !== undefined) missing.add(event.eventId);
      continue;
    }
    const parent = byId.get(event.parentId);
    if (parent === undefined) {
      missing.add(event.eventId);
      note("missing_parent", event);
      continue;
    }
    if (
      parent.eventName !== PARENTS[event.eventName] ||
      parent.processId !== event.processId ||
      parent.seq >= event.seq ||
      (parent.sessionId !== undefined && parent.sessionId !== event.sessionId) ||
      (parent.callId !== undefined && parent.callId !== event.callId) ||
      (parent.instanceId !== undefined && parent.instanceId !== event.instanceId) ||
      ("operationId" in parent &&
        (!("operationId" in event) || parent.operationId !== event.operationId)) ||
      ("approvalId" in parent &&
        (!("approvalId" in event) || parent.approvalId !== event.approvalId)) ||
      ("attemptNo" in parent && (!("attemptNo" in event) || parent.attemptNo !== event.attemptNo))
    ) {
      invalid.add(event.eventId);
      badCalls.add(eventCallKey(event));
      note("invalid_parent", event);
    }
    visited.length = 0;
    let cursor: RuntimeEvent | undefined = event;
    for (let depth = 0; cursor !== undefined; depth++) {
      if (visited.includes(cursor.eventId) || depth > 8) {
        invalid.add(event.eventId);
        badCalls.add(eventCallKey(event));
        note(depth > 8 ? "depth_limit" : "cycle", event);
        break;
      }
      visited.push(cursor.eventId);
      cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId);
    }
  }
  // Invalid ancestors never lend authority to descendants.
  for (const event of candidates) {
    if (invalid.size === 0) break;
    let cursor: RuntimeEvent | undefined = event;
    for (let depth = 0; cursor !== undefined && depth <= 8; depth++) {
      if (invalid.has(cursor.eventId)) {
        invalid.add(event.eventId);
        break;
      }
      cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId);
    }
  }
  const calls = group(
    candidates.filter((event) => event.callId !== undefined && event.sessionId !== undefined),
    eventCallKey,
  );
  const chains: ReconstructedChain[] = [];
  for (const [key, own] of calls) {
    const first = own[0];
    if (first?.callId === undefined || first.sessionId === undefined) continue;
    const starts = own.filter((event) => event.eventName === "call.start");
    const ends = own.filter((event) => event.eventName === "call.end");
    const outputs = own.filter((event) => event.eventName === "output.end");
    const operationEvents = own.filter(
      (event): event is RuntimeEvent & { operationId: string } => "operationId" in event,
    );
    const operations: ChainOperation[] = [];
    for (const [operationId, opEvents] of group(operationEvents, (event) => event.operationId)) {
      const opStarts = opEvents.filter((event) => event.eventName === "operation.start");
      const opEnds = opEvents.filter((event) => event.eventName === "operation.end");
      const deliveries = opEvents.filter((event) => event.eventName === "operation.delivery");
      const opIssues: string[] = [];
      let conflict =
        ambiguousCalls.has(key) ||
        badOperations.has(`${key}\0${operationId}`) ||
        badOperationOwners.has(`${first.processId}\0${first.sessionId}\0${operationId}`) ||
        opEvents.some((event) => invalid.has(event.eventId)) ||
        opStarts.length > 1 ||
        opEnds.length > 1 ||
        deliveries.length > 1 ||
        new Set(opEvents.map((event) => event.instanceId)).size > 1 ||
        new Set([...opStarts, ...opEnds].map((event) => event.method)).size > 1 ||
        opEnds.some((event) => event.outcome === "success" && event.dispatch !== "dispatched");
      if (opStarts.length !== 1) opIssues.push("start_missing_or_conflicted");
      if (opEnds.length !== 1) opIssues.push("terminal_missing_or_conflicted");
      if (opEvents.some((event) => missing.has(event.eventId))) opIssues.push("missing_parent");
      const attempts: ChainAttempt[] = [];
      const attemptEvents = opEvents.filter(
        (event) =>
          event.eventName === "http.attempt.start" || event.eventName === "http.attempt.end",
      );
      for (const [ordinal, attempt] of group(attemptEvents, (event) => String(event.attemptNo))) {
        const start = attempt.filter((event) => event.eventName === "http.attempt.start");
        const end = attempt.filter((event) => event.eventName === "http.attempt.end");
        const conflicted =
          start.length > 1 || end.length > 1 || attempt.some((event) => invalid.has(event.eventId));
        const complete =
          start.length === 1 &&
          end.length === 1 &&
          !attempt.some((event) => missing.has(event.eventId));
        conflict ||= conflicted;
        attempts.push({
          ordinal: Number(ordinal),
          dispatch: conflicted ? "unknown" : (end[0]?.dispatch ?? "unknown"),
          ...(end[0]?.status === undefined ? {} : { status: end[0].status }),
          ...(end[0]?.errorKind === undefined ? {} : { errorKind: end[0].errorKind }),
          completeness: conflicted ? "conflicted" : complete ? "observed-complete" : "partial",
          evidence: attempt,
        });
      }
      attempts.sort((a, b) => a.ordinal - b.ordinal);
      const approvals: ChainApproval[] = [];
      const approvalEvents = opEvents.filter(
        (event) => event.eventName === "approval.start" || event.eventName === "approval.end",
      );
      for (const [approvalId, approval] of group(approvalEvents, (event) => event.approvalId)) {
        const start = approval.filter((event) => event.eventName === "approval.start");
        const end = approval.filter((event) => event.eventName === "approval.end");
        const conflicted =
          badApprovalOwners.has(`${first.processId}\0${first.sessionId}\0${approvalId}`) ||
          start.length > 1 ||
          end.length > 1 ||
          approval.some((event) => invalid.has(event.eventId));
        conflict ||= conflicted;
        approvals.push({
          approvalId,
          policy: start[0]?.policy ?? "unknown",
          capability: start[0]?.capability ?? "unknown",
          decision: conflicted ? "unknown" : (end[0]?.decision ?? "unknown"),
          consumed: conflicted ? "unknown" : (end[0]?.consumed ?? "unknown"),
          completeness: conflicted
            ? "conflicted"
            : start.length === 1 &&
                end.length === 1 &&
                !approval.some((event) => missing.has(event.eventId))
              ? "observed-complete"
              : "partial",
          evidence: approval,
        });
      }
      const terminal = opEnds.length === 1 ? opEnds[0] : undefined;
      const finalAttempt = attempts.at(-1);
      const contradictoryChildren =
        terminal !== undefined &&
        ((terminal.dispatch === "not-dispatched" &&
          attempts.some((attempt) => attempt.dispatch === "dispatched")) ||
          (terminal.status !== undefined &&
            finalAttempt?.status !== undefined &&
            terminal.status !== finalAttempt.status) ||
          (terminal.outcome === "success" &&
            finalAttempt?.status !== undefined &&
            (finalAttempt.status < 200 || finalAttempt.status >= 300)) ||
          (approvals.some((approval) => !["accepted", "unavailable"].includes(approval.decision)) &&
            (terminal.dispatch === "dispatched" ||
              attempts.some((attempt) => attempt.dispatch === "dispatched"))));
      if (contradictoryChildren) {
        conflict = true;
        opIssues.push("contradictory_child_evidence");
      }
      const inconsistentResponse = opEnds.some(
        (event) =>
          event.outcome === "success" &&
          event.status !== undefined &&
          (event.status < 200 || event.status >= 300),
      );
      if (inconsistentResponse) opIssues.push("inconsistent_response_status");
      const start = opStarts.length === 1 ? opStarts[0] : undefined;
      const end = !conflict && opEnds.length === 1 ? opEnds[0] : undefined;
      if (
        end !== undefined &&
        (end.httpAttempts !== attempts.length ||
          attempts.some((attempt, index) => attempt.ordinal !== index + 1))
      )
        opIssues.push("attempt_evidence_missing");
      if (
        attempts.some((attempt) => attempt.completeness !== "observed-complete") ||
        approvals.some((approval) => approval.completeness !== "observed-complete")
      )
        opIssues.push("child_evidence_incomplete");
      if (conflict) opIssues.push("conflicted_evidence");
      const delivery =
        !conflict && deliveries.length === 1 ? (deliveries[0]?.delivery ?? "unknown") : "unknown";
      operations.push({
        operationId,
        instanceId: start?.instanceId ?? end?.instanceId ?? opEvents[0]?.instanceId,
        method: start?.method ?? end?.method ?? "unknown",
        start,
        end,
        dispatch: conflict
          ? "unknown"
          : (end?.dispatch ??
            (attempts.some((attempt) => attempt.dispatch === "dispatched")
              ? "dispatched"
              : "unknown")),
        serviceOutcome:
          conflict || inconsistentResponse
            ? "unknown"
            : end?.source === "business" || end?.errorKind === "business_error"
              ? "business_error"
              : (end?.outcome ?? "unknown"),
        delivery,
        completeness: conflict
          ? "conflicted"
          : opIssues.length > 0
            ? "partial"
            : "observed-complete",
        issues: opIssues,
        attempts,
        approvals,
        evidence: opEvents,
      });
    }
    operations.sort(
      (a, b) =>
        (a.evidence[0]?.seq ?? 0) - (b.evidence[0]?.seq ?? 0) ||
        a.operationId.localeCompare(b.operationId, "en"),
    );
    const callIssues: string[] = [];
    if (normalized.issues.length > 0) callIssues.push("source_evidence_incomplete");
    if (
      starts.length !== 1 ||
      ends.length !== 1 ||
      outputs.length !== 1 ||
      own.some((event) => missing.has(event.eventId))
    )
      callIssues.push("call_evidence_incomplete");
    const conflict =
      badCalls.has(key) || starts.length > 1 || ends.length > 1 || outputs.length > 1;
    if (conflict) callIssues.push("conflicted_evidence");
    const completeness = conflict
      ? "conflicted"
      : callIssues.length > 0 || operations.some((op) => op.completeness !== "observed-complete")
        ? "partial"
        : "observed-complete";
    const outcome = summarizeOperations(operations);
    chains.push({
      callId: first.callId,
      processId: first.processId,
      sessionId: first.sessionId,
      start: starts.length === 1 ? starts[0] : undefined,
      end: ends.length === 1 ? ends[0] : undefined,
      output: outputs.length === 1 ? outputs[0] : undefined,
      operations,
      outcome:
        outcome === "observed_success" && completeness !== "observed-complete"
          ? "partial"
          : outcome,
      completeness,
      issues: callIssues,
      evidence: own,
    });
  }
  chains.sort(
    (a, b) =>
      a.processId.localeCompare(b.processId, "en") ||
      (a.evidence[0]?.seq ?? 0) - (b.evidence[0]?.seq ?? 0),
  );
  return { chains, issues };
}
