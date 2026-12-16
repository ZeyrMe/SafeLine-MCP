import { describe, expect, it } from "vitest";
import {
  endApproval,
  startApproval,
  startCall,
  startOperation,
  startSession,
} from "../../src/observability/context.js";
import { MemoryEventBuffer } from "../../src/observability/memory.js";
import { EventRecorder } from "../../src/observability/record.js";

describe("approval event correlation", () => {
  it("uses the operation parent, closed metadata, and exactly one decision", () => {
    const memory = new MemoryEventBuffer();
    const recorder = new EventRecorder({ sinks: [(event) => memory.push(event)] });
    const session = startSession(recorder, { toolMode: "codemode" });
    const call = startCall(session, "execute").scope;
    const operation = startOperation(call, { method: "POST", instanceId: "instance01" });
    const approval = startApproval(operation, "approval01", "required", "form");
    endApproval(approval, "accepted", true);
    endApproval(approval, "declined", false);
    const events = memory.snapshot();
    const start = events.find((event) => event.eventName === "approval.start");
    const end = events.filter((event) => event.eventName === "approval.end");
    expect(start?.parentId).toBe(operation.operationStartEventId);
    expect(start?.callId).toBe(call.callId);
    expect(start?.sessionId).toBe(session.sessionId);
    expect(end).toHaveLength(1);
    expect(end[0]).toMatchObject({
      parentId: start?.eventId,
      decision: "accepted",
      consumed: true,
    });
    expect(events.some((event) => event.eventName.startsWith("http."))).toBe(false);
  });
});
