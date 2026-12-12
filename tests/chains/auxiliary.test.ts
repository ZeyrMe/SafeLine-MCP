import { describe, expect, it } from "vitest";
import { reconstructChains } from "../../src/chains/reconstruct.js";
import {
  Trace,
  processStart,
  session,
  callStart,
  resourceActivity,
  outputEnd,
  callEnd,
} from "./independent-fixtures.js";
describe("auxiliary records stay separate from operations", () => {
  it("does not invent operation, HTTP, approval or resource origin links", () => {
    const trace = new Trace();
    processStart(trace, 0);
    session(trace, 1, "s1", 0);
    callStart(trace, 2, { callId: "producer", sessionId: "s1", parentSeq: 1 });
    resourceActivity(trace, 3, {
      callId: "producer",
      sessionId: "s1",
      parentSeq: 2,
      action: "admission",
      outcome: "accepted",
      kind: "json",
      bytes: 128,
    });
    outputEnd(trace, 4, { callId: "producer", sessionId: "s1", parentSeq: 2 });
    callEnd(trace, 5, { callId: "producer", sessionId: "s1", parentSeq: 2 });
    callStart(trace, 6, { callId: "reader", sessionId: "s1", parentSeq: 1 });
    resourceActivity(trace, 7, {
      callId: "reader",
      sessionId: "s1",
      parentSeq: 6,
      action: "read",
      outcome: "success",
      kind: "json",
      bytes: 128,
    });
    outputEnd(trace, 8, { callId: "reader", sessionId: "s1", parentSeq: 6 });
    callEnd(trace, 9, { callId: "reader", sessionId: "s1", parentSeq: 6 });
    const result = reconstructChains(trace.events);
    expect(result.chains).toHaveLength(2);
    for (const chain of result.chains) {
      expect(chain.operations).toEqual([]);
      expect(chain.outcome).toBe("unknown");
      expect(chain.evidence.filter((e) => e.eventName === "resource.activity")).toHaveLength(1);
    }
  });
});
