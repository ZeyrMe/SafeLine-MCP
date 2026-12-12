import { describe, expect, it } from "vitest";
import { reconstructChains } from "../../src/chains/reconstruct.js";
import {
  Trace,
  processStart,
  session,
  callStart,
  operationStart,
  operationEnd,
  attemptStart,
  attemptEnd,
  approvalStart,
  approvalEnd,
  callEnd,
  outputEnd,
} from "./independent-fixtures.js";

function trace(fault: "dispatch" | "status" | "approval") {
  const t = new Trace();
  processStart(t);
  session(t, 1);
  callStart(t, 2, { callId: "c1", sessionId: "s1", parentSeq: 1 });
  const op = { callId: "c1", sessionId: "s1", operationId: "o1", instanceId: "i1" };
  operationStart(t, 3, { ...op, parentSeq: 2 });
  if (fault === "approval") {
    approvalStart(t, 4, {
      ...op,
      approvalId: "a1",
      policy: "required",
      capability: "form",
      parentSeq: 3,
    });
    approvalEnd(t, 5, {
      ...op,
      approvalId: "a1",
      decision: "declined",
      consumed: false,
      parentSeq: 4,
    });
  }
  attemptStart(t, 6, { ...op, attemptNo: 1, parentSeq: 3 });
  attemptEnd(t, 7, {
    ...op,
    attemptNo: 1,
    parentSeq: 6,
    dispatch: "dispatched",
    status: fault === "status" ? 500 : 200,
  });
  operationEnd(t, 8, {
    ...op,
    parentSeq: 3,
    dispatch: fault === "dispatch" ? "not-dispatched" : "dispatched",
    outcome: fault === "dispatch" ? "failure" : "success",
    status: 200,
    httpAttempts: 1,
  });
  outputEnd(t, 9, { callId: "c1", sessionId: "s1", parentSeq: 2 });
  callEnd(t, 10, { callId: "c1", sessionId: "s1", parentSeq: 2 });
  return t.events;
}
describe("independent review counterexample regressions", () => {
  it.each(["dispatch", "status", "approval"] as const)(
    "quarantines contradictory %s facts without erasing child evidence",
    (fault) => {
      const result = reconstructChains(trace(fault));
      const op = result.chains[0]?.operations[0];
      expect(op).toMatchObject({
        completeness: "conflicted",
        dispatch: "unknown",
        serviceOutcome: "unknown",
      });
      expect(op?.issues).toContain("contradictory_child_evidence");
      expect(op?.attempts[0]?.dispatch).toBe("dispatched");
      expect(result.chains[0]?.outcome).not.toBe("observed_success");
    },
  );
});
