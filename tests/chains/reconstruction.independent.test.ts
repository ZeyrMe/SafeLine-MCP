import { describe, expect, it } from "vitest";
import {
  type ChainOperation,
  type ReconstructedChain,
  reconstructChains,
} from "../../src/chains/reconstruct.js";
import { validateRuntimeEvent } from "../../src/observability/events.js";
import {
  BASE_MS,
  type RawEvent,
  Trace,
  approvalEnd,
  approvalStart,
  attemptEnd,
  attemptStart,
  callEnd,
  callStart,
  operationDelivery,
  operationEnd,
  operationStart,
  outputEnd,
  processEnd,
  processStart,
  session,
  shuffle,
} from "./independent-fixtures.js";

type Result = ReturnType<typeof reconstructChains>;

function assertFixturesValidate(events: readonly RawEvent[]): void {
  for (const event of events) {
    if (validateRuntimeEvent(event) === null) {
      throw new Error(`fixture is not a valid RuntimeEvent v1: ${JSON.stringify(event)}`);
    }
  }
}

function run(events: readonly RawEvent[]): Result {
  assertFixturesValidate(events);
  return reconstructChains(events);
}

function runWithConflicts(events: readonly RawEvent[], conflictedCalls: readonly string[]): Result {
  assertFixturesValidate(events);
  return reconstructChains(events, conflictedCalls);
}

function runUnchecked(events: readonly unknown[]): Result {
  return reconstructChains(events);
}

function chainFor(result: Result, callId: string, sessionId?: string): ReconstructedChain {
  const chain = result.chains.find(
    (candidate) =>
      candidate.callId === callId && (sessionId === undefined || candidate.sessionId === sessionId),
  );
  if (chain === undefined) {
    throw new Error(
      `missing chain ${callId}/${sessionId ?? "*"}; got ${JSON.stringify(
        result.chains.map((candidate) => [candidate.callId, candidate.sessionId]),
      )}`,
    );
  }
  return chain;
}

function operationFor(chain: ReconstructedChain, operationId: string): ChainOperation {
  const operation = chain.operations.find((candidate) => candidate.operationId === operationId);
  if (operation === undefined) {
    throw new Error(
      `missing operation ${operationId}; got ${JSON.stringify(
        chain.operations.map((candidate) => candidate.operationId),
      )}`,
    );
  }
  return operation;
}

function issueCodes(result: Result): string[] {
  return result.issues.map((issue) => issue.code);
}

function expectPermutationStable(events: readonly RawEvent[], seeds: readonly number[]): void {
  const baseline = JSON.stringify(run(events));
  for (const seed of seeds) {
    expect(JSON.stringify(run(shuffle(events, seed))), `permutation seed ${seed}`).toBe(baseline);
  }
}

describe("operation-chain reconstruction independent truth", () => {
  it("keeps operations under their explicit overlapping call, never the latest call", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    callStart(trace, 3, { callId: "c2", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    attemptStart(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
    });
    attemptEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 5,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 7, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 4,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 1,
    });
    operationStart(trace, 8, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      parentSeq: 2,
    });
    operationEnd(trace, 9, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      parentSeq: 8,
      dispatch: "not-dispatched",
      outcome: "failure",
      errorKind: "operation_not_allowed",
      httpAttempts: 0,
    });
    outputEnd(trace, 10, { callId: "c2", sessionId: "s1", parentSeq: 3 });
    callEnd(trace, 11, { callId: "c2", sessionId: "s1", parentSeq: 3 });
    outputEnd(trace, 12, { callId: "c1", sessionId: "s1", parentSeq: 2, outputBytes: 20 });
    callEnd(trace, 13, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 14);

    const result = run(trace.events);
    expect(result.chains).toHaveLength(2);
    const c1 = chainFor(result, "c1");
    const c2 = chainFor(result, "c2");
    expect(c1.operations.map((operation) => operation.operationId)).toEqual(["o1", "o2"]);
    expect(c2.operations).toHaveLength(0);
    expect(c1.operations.every((operation) => operation.start?.callId === "c1")).toBe(true);

    const o1 = operationFor(c1, "o1");
    const o2 = operationFor(c1, "o2");
    expect(o1.dispatch).toBe("dispatched");
    expect(o1.serviceOutcome).toBe("success");
    expect(o1.completeness).toBe("observed-complete");
    expect(o2.dispatch).toBe("not-dispatched");
    expect(o2.serviceOutcome).toBe("failure");
    expect(o2.completeness).toBe("observed-complete");
    expect(c1.completeness).toBe("observed-complete");
    expect(c1.outcome).toBe("partial");
    expect(c2.completeness).toBe("observed-complete");
    expect(c2.outcome).toBe("unknown");
    expect(issueCodes(result)).not.toContain("invalid_parent");
    expectPermutationStable(trace.events, [1, 2, 3, 7]);
  });

  it("accept-only approval remains unknown and proves no dispatch", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    approvalStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      approvalId: "a1",
      parentSeq: 3,
    });
    approvalEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      approvalId: "a1",
      decision: "accepted",
      consumed: true,
      parentSeq: 4,
    });
    processEnd(trace, 6);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    const approval = operation.approvals[0];
    expect(operation.end).toBeUndefined();
    expect(operation.dispatch).toBe("unknown");
    expect(operation.serviceOutcome).toBe("unknown");
    expect(operation.delivery).toBe("unknown");
    expect(operation.completeness).toBe("partial");
    expect(operation.issues).toContain("terminal_missing_or_conflicted");
    expect(operation.attempts).toHaveLength(0);
    expect(approval?.decision).toBe("accepted");
    expect(approval?.consumed).toBe(true);
    expect(approval?.completeness).toBe("observed-complete");
    expect(chain.end).toBeUndefined();
    expect(chain.output).toBeUndefined();
    expect(chain.completeness).toBe("partial");
    expect(chain.outcome).toBe("unknown");
    expect(chain.issues).toContain("call_evidence_incomplete");
  });

  it("keeps an operation without a terminal unknown even when MCP reports success", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    outputEnd(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 2,
      outputBytes: 12,
    });
    callEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 2,
      outcome: "success",
    });
    processEnd(trace, 6);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(chain.end?.outcome).toBe("success");
    expect(chain.output).toBeDefined();
    expect(operation.end).toBeUndefined();
    expect(operation.dispatch).toBe("unknown");
    expect(operation.serviceOutcome).toBe("unknown");
    expect(operation.completeness).toBe("partial");
    expect(operation.issues).toContain("terminal_missing_or_conflicted");
    expect(chain.outcome).toBe("unknown");
    expect(chain.outcome).not.toBe("observed_success");
    expect(chain.completeness).toBe("partial");
  });

  it("does not turn unknown dispatch into a failure, but keeps not-dispatched failures", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);

    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "unknown",
      errorKind: "connection",
    });
    operationEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "unknown",
      outcome: "failure",
      errorKind: "connection",
      httpAttempts: 1,
    });
    outputEnd(trace, 7, { callId: "c1", sessionId: "s1", parentSeq: 2, dropped: true });
    callEnd(trace, 8, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 2,
      outcome: "failure",
      isError: true,
    });

    callStart(trace, 9, { callId: "c2", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 10, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      parentSeq: 9,
    });
    operationEnd(trace, 11, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      parentSeq: 10,
      dispatch: "not-dispatched",
      outcome: "failure",
      errorKind: "operation_not_allowed",
      httpAttempts: 0,
    });
    outputEnd(trace, 12, { callId: "c2", sessionId: "s1", parentSeq: 9, dropped: true });
    callEnd(trace, 13, {
      callId: "c2",
      sessionId: "s1",
      parentSeq: 9,
      outcome: "failure",
      isError: true,
    });
    processEnd(trace, 14);

    const result = run(trace.events);
    const unknown = operationFor(chainFor(result, "c1"), "o1");
    const rejected = operationFor(chainFor(result, "c2"), "o2");
    expect(unknown.dispatch).toBe("unknown");
    expect(unknown.serviceOutcome).toBe("failure");
    expect(unknown.completeness).toBe("observed-complete");
    expect(chainFor(result, "c1").outcome).toBe("unknown");
    expect(rejected.dispatch).toBe("not-dispatched");
    expect(rejected.serviceOutcome).toBe("failure");
    expect(rejected.completeness).toBe("observed-complete");
    expect(chainFor(result, "c2").outcome).toBe("failed");
  });

  it("keeps two same-parameter operations separate by operationId", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    for (const [index, operationId] of ["o1", "o2"].entries()) {
      const base = 3 + index * 4;
      operationStart(trace, base, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        method: "POST",
        operationKeyHash: "samehash01",
        parentSeq: 2,
      });
      attemptStart(trace, base + 1, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        attemptNo: 1,
        parentSeq: base,
      });
      attemptEnd(trace, base + 2, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        attemptNo: 1,
        parentSeq: base + 1,
        dispatch: "dispatched",
        status: 200,
      });
      operationEnd(trace, base + 3, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        method: "POST",
        operationKeyHash: "samehash01",
        parentSeq: base,
        dispatch: "dispatched",
        outcome: "success",
        status: 200,
        httpAttempts: 1,
      });
    }
    outputEnd(trace, 11, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 12, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 13);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    expect(chain.operations).toHaveLength(2);
    expect(chain.operations.map((operation) => operation.operationId)).toEqual(["o1", "o2"]);
    for (const operation of chain.operations) {
      expect(operation.start?.operationKeyHash).toBe("samehash01");
      expect(operation.end?.operationKeyHash).toBe("samehash01");
      expect(operation.attempts).toHaveLength(1);
      expect(operation.completeness).toBe("observed-complete");
    }
    expect(chain.outcome).toBe("observed_success");
  });

  it("retains every observed retry and does not fabricate the missing second attempt", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);

    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      method: "GET",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "unknown",
      errorKind: "connection",
    });
    attemptStart(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 2,
      parentSeq: 3,
    });
    attemptEnd(trace, 7, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 2,
      parentSeq: 6,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 8, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      method: "GET",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 2,
    });
    outputEnd(trace, 9, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 10, { callId: "c1", sessionId: "s1", parentSeq: 2 });

    callStart(trace, 11, { callId: "c2", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 12, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      method: "GET",
      parentSeq: 11,
    });
    attemptStart(trace, 13, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      attemptNo: 1,
      parentSeq: 12,
    });
    attemptEnd(trace, 14, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      attemptNo: 1,
      parentSeq: 13,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 15, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      method: "GET",
      parentSeq: 12,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 2,
    });
    outputEnd(trace, 16, { callId: "c2", sessionId: "s1", parentSeq: 11 });
    callEnd(trace, 17, { callId: "c2", sessionId: "s1", parentSeq: 11 });
    processEnd(trace, 18);

    const result = run(trace.events);
    const retried = operationFor(chainFor(result, "c1"), "o1");
    const missing = operationFor(chainFor(result, "c2"), "o2");
    expect(retried.attempts.map((attempt) => attempt.ordinal)).toEqual([1, 2]);
    expect(retried.attempts.map((attempt) => attempt.dispatch)).toEqual(["unknown", "dispatched"]);
    expect(retried.attempts.map((attempt) => attempt.status)).toEqual([undefined, 200]);
    expect(retried.completeness).toBe("observed-complete");
    expect(retried.issues).not.toContain("attempt_evidence_missing");
    expect(chainFor(result, "c1").outcome).toBe("observed_success");

    expect(missing.attempts).toHaveLength(1);
    expect(missing.serviceOutcome).toBe("success");
    expect(missing.dispatch).toBe("dispatched");
    expect(missing.completeness).toBe("partial");
    expect(missing.issues).toContain("attempt_evidence_missing");
    const missingChain = chainFor(result, "c2");
    expect(missingChain.completeness).toBe("partial");
    expect(missingChain.outcome).toBe("partial");
    expect(missingChain.outcome).not.toBe("observed_success");
  });

  it("deduplicates identical eventIds and isolates conflicting ones independent of input order", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "dispatched",
      status: 200,
    });
    const end = operationEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 1,
    });
    trace.events.push(trace.clone(end));
    outputEnd(trace, 7, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 8, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 9);

    const identical = run(trace.events);
    const identicalOperation = operationFor(chainFor(identical, "c1"), "o1");
    expect(identicalOperation.end).toBeDefined();
    expect(identicalOperation.attempts).toHaveLength(1);
    expect(chainFor(identical, "c1").outcome).toBe("observed_success");
    expect(issueCodes(identical)).not.toContain("event_conflict");
    expectPermutationStable(trace.events, [1, 2, 3, 5]);

    const conflictedTrace = new Trace("procConflict");
    processStart(conflictedTrace, 0);
    session(conflictedTrace, 1, "s1", 0);
    callStart(conflictedTrace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(conflictedTrace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    const success = operationEnd(conflictedTrace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 0,
    });
    conflictedTrace.events.push(
      conflictedTrace.clone(success, {
        dispatch: "unknown",
        outcome: "unknown",
        errorKind: "connection",
      }),
    );
    outputEnd(conflictedTrace, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(conflictedTrace, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(conflictedTrace, 7);

    const forward = run(conflictedTrace.events);
    const reverse = run([...conflictedTrace.events].reverse());
    expect(JSON.stringify(reverse)).toBe(JSON.stringify(forward));
    const conflictedChain = chainFor(forward, "c1");
    const conflictedOperation = operationFor(conflictedChain, "o1");
    expect(issueCodes(forward)).toContain("event_conflict");
    expect(conflictedOperation.end).toBeUndefined();
    expect(conflictedOperation.dispatch).toBe("unknown");
    expect(conflictedOperation.serviceOutcome).toBe("unknown");
    expect(conflictedOperation.completeness).toBe("conflicted");
    expect(conflictedOperation.issues).toContain("conflicted_evidence");
    expect(conflictedOperation.attempts).toHaveLength(0);
    expect(conflictedChain.completeness).toBe("conflicted");
    expect(conflictedChain.outcome).toBe("unknown");
  });

  it("marks a missing parent as partial while preserving known terminal facts", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentId: "proc15a:9999",
    });
    operationEnd(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 0,
    });
    outputEnd(trace, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 7);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(issueCodes(result)).toContain("missing_parent");
    expect(operation.start).toBeDefined();
    expect(operation.end).toBeDefined();
    expect(operation.dispatch).toBe("dispatched");
    expect(operation.serviceOutcome).toBe("success");
    expect(operation.completeness).toBe("partial");
    expect(operation.issues).toContain("missing_parent");
    expect(chain.completeness).toBe("partial");
    expect(chain.outcome).toBe("partial");
  });

  it("isolates a parent with the wrong event kind instead of selecting a terminal", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentId: trace.id(2),
      dispatch: "dispatched",
      outcome: "success",
      httpAttempts: 0,
    });
    outputEnd(trace, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 7);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(issueCodes(result)).toContain("invalid_parent");
    expect(operation.end).toBeUndefined();
    expect(operation.dispatch).toBe("unknown");
    expect(operation.serviceOutcome).toBe("unknown");
    expect(operation.completeness).toBe("conflicted");
    expect(chain.completeness).toBe("conflicted");
    expect(chain.outcome).toBe("unknown");
  });

  it("keeps cross-process parents and chains isolated", () => {
    const left = new Trace("proc15a");
    const right = new Trace("proc15b");
    processStart(right, 0);
    session(right, 1, "s2", 0);
    callStart(right, 2, { callId: "c9", sessionId: "s2", parentSeq: 1 });
    processEnd(right, 3);

    processStart(left, 0);
    session(left, 1, "s1", 0);
    callStart(left, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(left, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentId: right.id(2),
    });
    operationEnd(left, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      httpAttempts: 0,
    });
    outputEnd(left, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(left, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(left, 7);

    const result = run([...left.events, ...right.events]);
    expect(result.chains).toHaveLength(2);
    const rejected = chainFor(result, "c1");
    const untouched = chainFor(result, "c9");
    expect(rejected.operations).toHaveLength(1);
    expect(rejected.operations[0]?.completeness).toBe("conflicted");
    expect(rejected.operations[0]?.dispatch).toBe("unknown");
    expect(untouched.operations).toHaveLength(0);
    expect(rejected.processId).not.toBe(untouched.processId);
    expect(issueCodes(result)).toContain("invalid_parent");
  });

  it("keeps cross-session parents and chains isolated", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    session(trace, 2, "s2", 0);
    callStart(trace, 3, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    callEnd(trace, 4, { callId: "c1", sessionId: "s1", parentSeq: 3 });
    outputEnd(trace, 5, { callId: "c1", sessionId: "s1", parentSeq: 3 });
    operationStart(trace, 6, {
      callId: "c1",
      sessionId: "s2",
      instanceId: "i1",
      operationId: "o1",
      parentId: trace.id(3),
    });
    operationEnd(trace, 7, {
      callId: "c1",
      sessionId: "s2",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 6,
      dispatch: "dispatched",
      outcome: "success",
      httpAttempts: 0,
    });
    processEnd(trace, 8);

    const result = run(trace.events);
    const original = chainFor(result, "c1", "s1");
    const rejected = chainFor(result, "c1", "s2");
    expect(original.operations).toHaveLength(0);
    expect(original.completeness).toBe("observed-complete");
    expect(rejected.operations).toHaveLength(1);
    expect(rejected.operations[0]?.completeness).toBe("conflicted");
    expect(rejected.operations[0]?.dispatch).toBe("unknown");
    expect(rejected.completeness).toBe("conflicted");
    expect(issueCodes(result)).toContain("invalid_parent");
  });

  it("keeps cross-call parents isolated instead of re-homing the operation", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    callStart(trace, 3, { callId: "c2", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 4, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentId: trace.id(2),
    });
    operationEnd(trace, 5, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 4,
      dispatch: "dispatched",
      outcome: "success",
      httpAttempts: 0,
    });
    outputEnd(trace, 6, { callId: "c2", sessionId: "s1", parentSeq: 3 });
    callEnd(trace, 7, { callId: "c2", sessionId: "s1", parentSeq: 3 });
    outputEnd(trace, 8, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 9, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 10);

    const result = run(trace.events);
    const first = chainFor(result, "c1");
    const second = chainFor(result, "c2");
    expect(first.operations).toHaveLength(0);
    expect(second.operations).toHaveLength(1);
    expect(second.operations[0]?.completeness).toBe("conflicted");
    expect(second.operations[0]?.dispatch).toBe("unknown");
    expect(issueCodes(result)).toContain("invalid_parent");
  });

  it("rejects a cross-instance parent and marks the operation conflicted", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i2",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i2",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 1,
    });
    outputEnd(trace, 7, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 8, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 9);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(issueCodes(result)).toContain("invalid_parent");
    expect(operation.attempts).toHaveLength(1);
    expect(operation.attempts[0]?.completeness).toBe("conflicted");
    expect(operation.attempts[0]?.dispatch).toBe("unknown");
    expect(operation.completeness).toBe("conflicted");
    expect(operation.dispatch).toBe("unknown");
    expect(operation.serviceOutcome).toBe("unknown");
    expect(chain.completeness).toBe("conflicted");
  });

  it("detects a parent cycle without looping or inventing a terminal", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentId: trace.id(3) });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentId: trace.id(2),
    });
    processEnd(trace, 4);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(issueCodes(result)).toContain("cycle");
    expect(operation.end).toBeUndefined();
    expect(operation.dispatch).toBe("unknown");
    expect(operation.completeness).toBe("conflicted");
    expect(chain.completeness).toBe("conflicted");
    expect(chain.outcome).toBe("unknown");
  });

  it("bounds deep parent chains at the documented depth", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    for (let index = 0; index < 12; index++) {
      const seq = index + 2;
      callStart(trace, seq, {
        callId: "c1",
        sessionId: "s1",
        parentSeq: index === 0 ? 1 : seq - 1,
      });
    }
    processEnd(trace, 14);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    expect(issueCodes(result)).toContain("depth_limit");
    expect(chain.start).toBeUndefined();
    expect(chain.completeness).toBe("conflicted");
  });

  it("rejects malformed events while preserving the valid chain facts", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 0,
    });
    outputEnd(trace, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 7);

    const callStartEvent = trace.events[2];
    if (callStartEvent === undefined) throw new Error("fixture missing call.start");
    const malformed: unknown[] = [
      null,
      42,
      "not-an-event",
      trace.clone(callStartEvent, { unexpected: true }),
      trace.clone(callStartEvent, { eventId: "wrong" }),
      trace.clone(callStartEvent, { schemaVersion: 2 }),
      ...trace.events,
    ];
    const result = runUnchecked(malformed);
    expect(issueCodes(result)).toContain("invalid_event");
    const chain = chainFor(result, "c1");
    expect(chain.operations).toHaveLength(1);
    expect(chain.operations[0]?.serviceOutcome).toBe("success");
    expect(chain.outcome).not.toBe("observed_success");
    expect(chain.completeness).toBe("partial");
    expect(chain.outcome).toBe("partial");
  });

  it("bounds oversized input at the source-event limit", () => {
    const trace = new Trace("procLarge");
    for (let seq = 0; seq < 16_385; seq++) processStart(trace, seq);
    const result = runUnchecked(trace.events);
    expect(issueCodes(result)).toContain("event_limit");
    expect(result.chains).toHaveLength(0);
  });

  it("does not claim a complete chain after input truncation", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 0,
    });
    outputEnd(trace, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 7);

    const filler = new Trace("procFiller");
    for (let seq = 0; seq < 16_378; seq++) processStart(filler, seq);
    const result = runUnchecked([...trace.events, ...filler.events]);
    expect(issueCodes(result)).toContain("event_limit");
    const chain = chainFor(result, "c1");
    expect(operationFor(chain, "o1").serviceOutcome).toBe("success");
    expect(chain.completeness).toBe("partial");
    expect(chain.outcome).toBe("partial");
    expect(chain.outcome).not.toBe("observed_success");
  });

  it("keeps service success, discarded delivery and call failure as separate facts", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 1,
    });
    operationDelivery(trace, 7, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      delivery: "response_discarded",
    });
    outputEnd(trace, 8, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 2,
      dropped: true,
      outputBytes: 64,
    });
    callEnd(trace, 9, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 2,
      outcome: "failure",
      isError: true,
    });
    processEnd(trace, 10);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(operation.serviceOutcome).toBe("success");
    expect(operation.dispatch).toBe("dispatched");
    expect(operation.delivery).toBe("response_discarded");
    expect(operation.completeness).toBe("observed-complete");
    expect(operation.attempts).toHaveLength(1);
    expect(chain.end?.outcome).toBe("failure");
    expect(chain.output?.dropped).toBe(true);
    expect(chain.completeness).toBe("observed-complete");
    expect(chain.outcome).toBe("observed_success");
  });

  it("preserves canonical operation.end fields and every delivery enum", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      operationKeyHash: "prehash01",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      operationKeyHash: "canonhash01",
      source: "upstream",
      stage: "response",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 1,
    });
    operationDelivery(trace, 7, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      delivery: "bridge_submitted",
    });
    outputEnd(trace, 8, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 9, { callId: "c1", sessionId: "s1", parentSeq: 2 });

    callStart(trace, 10, { callId: "c2", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 11, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      parentSeq: 10,
    });
    operationEnd(trace, 12, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      parentSeq: 11,
      dispatch: "dispatched",
      status: 200,
      httpAttempts: 0,
    });
    operationDelivery(trace, 13, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      parentSeq: 11,
      delivery: "output_submitted",
    });
    outputEnd(trace, 14, { callId: "c2", sessionId: "s1", parentSeq: 10 });
    callEnd(trace, 15, { callId: "c2", sessionId: "s1", parentSeq: 10 });
    processEnd(trace, 16);

    const result = run(trace.events);
    const first = operationFor(chainFor(result, "c1"), "o1");
    const second = operationFor(chainFor(result, "c2"), "o2");
    expect(first.start?.operationKeyHash).toBe("prehash01");
    expect(first.end?.operationKeyHash).toBe("canonhash01");
    expect(first.end?.source).toBe("upstream");
    expect(first.end?.stage).toBe("response");
    expect(first.delivery).toBe("bridge_submitted");
    expect(first.serviceOutcome).toBe("success");
    expect(first.completeness).toBe("observed-complete");
    expect(second.end?.outcome).toBeUndefined();
    expect(second.serviceOutcome).toBe("unknown");
    expect(second.delivery).toBe("output_submitted");
    expect(second.completeness).toBe("observed-complete");
    expect(chainFor(result, "c2").outcome).toBe("unknown");
  });

  it("maps D1 business_error and declined approval truth to actual enums", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      method: "POST",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      method: "POST",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "failure",
      status: 200,
      errorKind: "business_error",
      httpAttempts: 1,
    });
    outputEnd(trace, 7, { callId: "c1", sessionId: "s1", parentSeq: 2, dropped: true });
    callEnd(trace, 8, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 2,
      outcome: "failure",
      isError: true,
    });

    callStart(trace, 9, { callId: "c2", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 10, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      method: "PUT",
      parentSeq: 9,
    });
    approvalStart(trace, 11, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      approvalId: "a1",
      parentSeq: 10,
    });
    approvalEnd(trace, 12, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      approvalId: "a1",
      decision: "declined",
      consumed: false,
      parentSeq: 11,
    });
    operationEnd(trace, 13, {
      callId: "c2",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o2",
      method: "PUT",
      parentSeq: 10,
      dispatch: "not-dispatched",
      outcome: "failure",
      errorKind: "approval_declined",
      httpAttempts: 0,
    });
    outputEnd(trace, 14, { callId: "c2", sessionId: "s1", parentSeq: 9, dropped: true });
    callEnd(trace, 15, {
      callId: "c2",
      sessionId: "s1",
      parentSeq: 9,
      outcome: "failure",
      isError: true,
    });
    processEnd(trace, 16);

    const result = run(trace.events);
    const business = operationFor(chainFor(result, "c1"), "o1");
    const declined = operationFor(chainFor(result, "c2"), "o2");
    expect(business.end?.errorKind).toBe("business_error");
    expect(business.serviceOutcome).toBe("business_error");
    expect(chainFor(result, "c1").outcome).toBe("failed");
    expect(declined.approvals[0]?.decision).toBe("declined");
    expect(declined.approvals[0]?.consumed).toBe(false);
    expect(declined.dispatch).toBe("not-dispatched");
    expect(declined.serviceOutcome).toBe("failure");
    expect(chainFor(result, "c2").outcome).toBe("failed");
  });

  it("does not invent evidence loss from a numeric sequence gap", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 3, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
    });
    operationEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 4,
      dispatch: "not-dispatched",
      outcome: "failure",
      errorKind: "operation_not_allowed",
      httpAttempts: 0,
    });
    outputEnd(trace, 6, { callId: "c1", sessionId: "s1", parentSeq: 3 });
    callEnd(trace, 7, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 3,
      outcome: "failure",
      isError: true,
    });
    processEnd(trace, 8);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(operation.dispatch).toBe("not-dispatched");
    expect(operation.serviceOutcome).toBe("failure");
    expect(chain.outcome).toBe("failed");
    expect(issueCodes(result)).not.toContain("missing_parent");
    expect(issueCodes(result)).not.toContain("invalid_parent");
  });

  it("uses explicit parents even when wall-clock timestamps move backwards", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    const first = callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    const second = callStart(trace, 3, { callId: "c2", sessionId: "s1", parentSeq: 1 });
    first["timestamp"] = new Date(BASE_MS + 120_000).toISOString();
    second["timestamp"] = new Date(BASE_MS + 10_000).toISOString();
    operationStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 4,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 0,
    });
    outputEnd(trace, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 7, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    outputEnd(trace, 8, { callId: "c2", sessionId: "s1", parentSeq: 3 });
    callEnd(trace, 9, { callId: "c2", sessionId: "s1", parentSeq: 3 });
    processEnd(trace, 10);

    const result = run(trace.events);
    const firstChain = chainFor(result, "c1");
    const secondChain = chainFor(result, "c2");
    expect(firstChain.operations.map((operation) => operation.operationId)).toEqual(["o1"]);
    expect(firstChain.operations[0]?.start?.callId).toBe("c1");
    expect(secondChain.operations).toHaveLength(0);
    expect(firstChain.outcome).toBe("observed_success");
  });

  it("honors an externally supplied conflicted-call key", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 0,
    });
    outputEnd(trace, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 7);

    const result = runWithConflicts(trace.events, ["proc15a\0s1\0c1"]);
    const chain = chainFor(result, "c1");
    expect(chain.completeness).toBe("conflicted");
    expect(chain.outcome).toBe("unknown");
    expect(chain.operations[0]?.completeness).toBe("conflicted");
    expect(chain.operations[0]?.serviceOutcome).toBe("unknown");
  });

  it("does not renumber an attempt whose ordinal is absent", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    attemptStart(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 2,
      parentSeq: 3,
    });
    attemptEnd(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 2,
      parentSeq: 4,
      dispatch: "dispatched",
      status: 200,
    });
    operationEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 1,
    });
    outputEnd(trace, 7, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 8, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 9);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(operation.attempts.map((attempt) => attempt.ordinal)).toEqual([2]);
    expect(operation.issues).toContain("attempt_evidence_missing");
    expect(operation.completeness).toBe("partial");
    expect(chain.outcome).toBe("partial");
  });

  it("does not report success for internally contradictory terminal evidence", () => {
    const notDispatched = new Trace("procNotDispatched");
    processStart(notDispatched, 0);
    session(notDispatched, 1, "s1", 0);
    callStart(notDispatched, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(notDispatched, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(notDispatched, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "not-dispatched",
      outcome: "success",
      httpAttempts: 0,
    });
    outputEnd(notDispatched, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(notDispatched, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(notDispatched, 7);

    const notDispatchedResult = run(notDispatched.events);
    const notDispatchedChain = chainFor(notDispatchedResult, "c1");
    const notDispatchedOperation = operationFor(notDispatchedChain, "o1");
    const rawTerminal = notDispatchedOperation.evidence.find(
      (event) => event.eventName === "operation.end",
    );
    expect(rawTerminal?.eventName).toBe("operation.end");
    if (rawTerminal?.eventName === "operation.end") {
      expect(rawTerminal.dispatch).toBe("not-dispatched");
      expect(rawTerminal.outcome).toBe("success");
    }
    expect(notDispatchedOperation.end).toBeUndefined();
    expect(notDispatchedOperation.serviceOutcome).not.toBe("success");
    expect(notDispatchedOperation.completeness).not.toBe("observed-complete");
    expect(notDispatchedChain.outcome).not.toBe("observed_success");

    const status500 = new Trace("procStatus500");
    processStart(status500, 0);
    session(status500, 1, "s1", 0);
    callStart(status500, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(status500, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(status500, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 500,
      httpAttempts: 0,
    });
    outputEnd(status500, 5, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(status500, 6, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(status500, 7);

    const statusResult = run(status500.events);
    const statusChain = chainFor(statusResult, "c1");
    const statusOperation = operationFor(statusChain, "o1");
    expect(statusOperation.end?.status).toBe(500);
    expect(statusOperation.end?.outcome).toBe("success");
    expect(statusOperation.serviceOutcome).not.toBe("success");
    expect(statusOperation.completeness).not.toBe("observed-complete");
    expect(statusChain.outcome).not.toBe("observed_success");
  });

  it("preserves a successful response with truncated output and output_submitted delivery", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(trace, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    operationEnd(trace, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      dispatch: "dispatched",
      outcome: "success",
      status: 200,
      httpAttempts: 0,
    });
    operationDelivery(trace, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 3,
      delivery: "output_submitted",
    });
    outputEnd(trace, 6, {
      callId: "c1",
      sessionId: "s1",
      parentSeq: 2,
      truncated: true,
      dropped: false,
      outputBytes: 65_536,
      outputChars: 24_000,
    });
    callEnd(trace, 7, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, 8);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    const operation = operationFor(chain, "o1");
    expect(operation.serviceOutcome).toBe("success");
    expect(operation.delivery).toBe("output_submitted");
    expect(chain.output?.truncated).toBe(true);
    expect(chain.output?.dropped).toBe(false);
    expect(chain.outcome).toBe("observed_success");
  });

  it("keeps an orphaned dispatched attempt as dispatch observed but outcome unknown", () => {
    const first = new Trace("proc15a");
    processStart(first, 0);
    session(first, 1, "s1", 0);
    callStart(first, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    operationStart(first, 3, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      parentSeq: 2,
    });
    attemptStart(first, 4, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 3,
    });
    attemptEnd(first, 5, {
      callId: "c1",
      sessionId: "s1",
      instanceId: "i1",
      operationId: "o1",
      attemptNo: 1,
      parentSeq: 4,
      dispatch: "dispatched",
      status: 200,
    });

    const second = new Trace("proc15b");
    processStart(second, 0);
    session(second, 1, "s2", 0);
    callStart(second, 2, { callId: "c9", sessionId: "s2", parentSeq: 1 });

    const result = run([...first.events, ...second.events]);
    const orphan = operationFor(chainFor(result, "c1"), "o1");
    expect(orphan.end).toBeUndefined();
    expect(orphan.dispatch).toBe("dispatched");
    expect(orphan.serviceOutcome).toBe("unknown");
    expect(orphan.completeness).toBe("partial");
    expect(chainFor(result, "c1").outcome).toBe("unknown");
    expect(chainFor(result, "c9").operations).toHaveLength(0);
  });

  it("reports partial success with observed operation and attempt counts", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
    let seq = 3;
    for (const [operationId, outcome, dispatch] of [
      ["o1", "success", "dispatched"],
      ["o2", "failure", "dispatched"],
      ["o3", "success", "dispatched"],
    ] as const) {
      const startSeq = seq++;
      operationStart(trace, startSeq, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        parentSeq: 2,
      });
      attemptStart(trace, seq++, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        attemptNo: 1,
        parentSeq: startSeq,
      });
      attemptEnd(trace, seq++, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        attemptNo: 1,
        parentSeq: startSeq + 1,
        dispatch,
        ...(outcome === "success" ? { status: 200 } : { status: 500 }),
      });
      operationEnd(trace, seq++, {
        callId: "c1",
        sessionId: "s1",
        instanceId: "i1",
        operationId,
        parentSeq: startSeq,
        dispatch,
        outcome,
        ...(outcome === "success" ? { status: 200 } : { status: 500 }),
        httpAttempts: 1,
      });
    }
    outputEnd(trace, seq++, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, seq++, { callId: "c1", sessionId: "s1", parentSeq: 2 });
    processEnd(trace, seq);

    const result = run(trace.events);
    const chain = chainFor(result, "c1");
    expect(chain.operations).toHaveLength(3);
    expect(chain.operations.map((operation) => operation.serviceOutcome)).toEqual([
      "success",
      "failure",
      "success",
    ]);
    expect(chain.operations.every((operation) => operation.attempts.length === 1)).toBe(true);
    expect(
      chain.operations.every((operation) => operation.completeness === "observed-complete"),
    ).toBe(true);
    expect(chain.outcome).toBe("partial");
  });
});
