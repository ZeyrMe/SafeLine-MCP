import { describe, expect, it } from "vitest";
import { runExecuteSandbox, WorkerPool } from "../../src/codemode/sandbox.js";
import {
  recordOperationDelivery,
  startCall,
  startOperation,
  startSession,
} from "../../src/observability/context.js";
import { EventRecorder } from "../../src/observability/record.js";
import type { OperationDelivery, RuntimeEvent } from "../../src/observability/events.js";
function observer() {
  const events: RuntimeEvent[] = [];
  const recorder = new EventRecorder({ sinks: [(event) => events.push(event)] });
  const session = startSession(recorder, { toolMode: "codemode" });
  const call = startCall(session, "execute").scope;
  const op = startOperation(call, { method: "GET", instanceId: "synthetic" });
  return {
    events,
    notify: (delivery: OperationDelivery) => recordOperationDelivery(op, delivery),
    operationId: op.operationId,
  };
}
describe("host response delivery observations", () => {
  it("records one bridge handoff, never a claim of model consumption", async () => {
    const observed = observer();
    let executions = 0;
    const result = await runExecuteSandbox({
      instanceName: "synthetic",
      code: "return await safeline.request({method:'GET',path:'/synthetic'});",
      workerPool: new WorkerPool(1),
      executeRequest: async () => {
        executions++;
        return { data: { ok: true }, rawBytes: 4, observeDelivery: observed.notify };
      },
    });
    expect(result.isError).toBe(false);
    expect(executions).toBe(1);
    const events = observed.events.filter((event) => event.eventName === "operation.delivery");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      operationId: observed.operationId,
      delivery: "bridge_submitted",
    });
    observed.notify("response_discarded");
    expect(
      observed.events.filter((event) => event.eventName === "operation.delivery"),
    ).toHaveLength(1);
  });
  it("records a successful host response discarded by a later response budget check", async () => {
    const observed = observer();
    const result = await runExecuteSandbox({
      instanceName: "synthetic",
      code: "return await safeline.request({method:'GET',path:'/synthetic'});",
      workerPool: new WorkerPool(1),
      maxCumulativeBytes: 1,
      executeRequest: async () => ({
        data: { ok: true },
        rawBytes: 10,
        observeDelivery: observed.notify,
      }),
    });
    expect(result.isError).toBe(true);
    expect(observed.events.filter((event) => event.eventName === "operation.delivery")).toEqual([
      expect.objectContaining({
        operationId: observed.operationId,
        delivery: "response_discarded",
      }),
    ]);
  });
  it("keeps invocation identities under concurrent responses", async () => {
    const first = observer(),
      second = observer();
    let executions = 0;
    const result = await runExecuteSandbox({
      instanceName: "synthetic",
      code: "return await Promise.all([safeline.request({path:'first'}),safeline.request({path:'second'})]);",
      workerPool: new WorkerPool(1),
      executeRequest: async (request) => {
        executions++;
        const which =
          typeof request === "object" &&
          request !== null &&
          "path" in request &&
          request.path === "first"
            ? first
            : second;
        return { data: which.operationId, rawBytes: 1, observeDelivery: which.notify };
      },
    });
    expect(result.isError).toBe(false);
    expect(executions).toBe(2);
    for (const item of [first, second])
      expect(item.events.filter((event) => event.eventName === "operation.delivery")).toEqual([
        expect.objectContaining({ operationId: item.operationId, delivery: "bridge_submitted" }),
      ]);
  });
  it("observability callback failure cannot turn a response into a business failure", async () => {
    const result = await runExecuteSandbox({
      instanceName: "synthetic",
      code: "return await safeline.request({});",
      workerPool: new WorkerPool(1),
      executeRequest: async () => ({
        data: 1,
        rawBytes: 1,
        observeDelivery: () => {
          throw new Error("synthetic observer failure");
        },
      }),
    });
    expect(result.isError).toBe(false);
  });
});
