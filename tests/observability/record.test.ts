import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent, RuntimeEventInput } from "../../src/observability/events.js";
import {
  createCallScope,
  disabledRecorder,
  EventRecorder,
  type Sink,
} from "../../src/observability/record.js";

const PROCESS_ID = "0123456789abcdef01234567";
const ID = "fedcba9876543210fedcba98";
const WALL = Date.UTC(2026, 11, 11, 8, 0, 0);

function recorder(
  options: {
    readonly sinks?: readonly Sink[];
    readonly minLevel?: "debug" | "info" | "warn" | "error";
  } = {},
): EventRecorder {
  let tick = 0;
  return new EventRecorder({
    processId: PROCESS_ID,
    randomId: () => ID,
    now: () => {
      tick += 1;
      return tick;
    },
    wallNow: () => WALL,
    ...(options.sinks === undefined ? {} : { sinks: options.sinks }),
    ...(options.minLevel === undefined ? {} : { minLevel: options.minLevel }),
  });
}

function callStart(): RuntimeEventInput {
  return { eventName: "call.start", tool: "execute" };
}

function processEnd(): RuntimeEventInput {
  return { eventName: "process.end", reason: "eof", sinkState: "memory" };
}

describe("EventRecorder", () => {
  it("stamps the envelope with sequential ids, ISO time, and monotonic microseconds", () => {
    const seen: RuntimeEvent[] = [];
    const rec = recorder({ sinks: [(event) => seen.push(event)] });
    rec.record(callStart());
    rec.record(processEnd());
    expect(seen).toHaveLength(2);
    expect(seen[0]?.seq).toBe(0);
    expect(seen[1]?.seq).toBe(1);
    expect(seen[0]?.eventId).toBe(`${PROCESS_ID}:0`);
    expect(seen[1]?.eventId).toBe(`${PROCESS_ID}:1`);
    expect(seen[0]?.processId).toBe(PROCESS_ID);
    expect(seen[0]?.timestamp).toBe("2026-12-11T08:00:00.000Z");
    expect(seen[0]?.monotonicUs).toBe(1_000);
    expect(seen[1]?.monotonicUs).toBe(2_000);
    expect(rec.stats).toEqual({ recorded: 2, dropped: 0, filtered: 0 });
  });

  it("assigns seq before level filtering so filtered events leave a gap", () => {
    const seen: RuntimeEvent[] = [];
    const rec = recorder({ minLevel: "error", sinks: [(event) => seen.push(event)] });
    rec.record(callStart());
    rec.record({
      eventName: "host.diagnostic",
      diagnostic: "sdk.warning",
      level: "warn",
    });
    rec.record(processEnd());
    expect(seen.map((event) => event.seq)).toEqual([0, 2]);
    expect(rec.stats).toEqual({ recorded: 2, dropped: 0, filtered: 1 });
  });

  it("flushes loss feedback before assigning the terminal sequence and isolates failures", () => {
    const seen: RuntimeEvent[] = [];
    const rec = new EventRecorder({
      sinks: [(event) => seen.push(event)],
      flushSinkGaps: () => {
        rec.record({ eventName: "sink.gap", gap: "queue", dropped: 7 });
        throw new Error("feedback failed");
      },
    });
    const getter = vi.fn(() => "process.end");
    rec.record(Object.defineProperty(processEnd(), "eventName", { get: getter }));
    rec.record(callStart());
    rec.record(processEnd());
    expect(getter).not.toHaveBeenCalled();
    expect(seen).toMatchObject([
      { eventName: "call.start", seq: 1 },
      { eventName: "sink.gap", seq: 2, dropped: 7 },
      { eventName: "process.end", seq: 3 },
    ]);
  });

  it("retains core lifecycle facts at every minimum level", () => {
    for (const minLevel of ["debug", "info", "warn", "error"] as const) {
      const seen: RuntimeEvent[] = [];
      const rec = recorder({ minLevel, sinks: [(event) => seen.push(event)] });
      rec.record(callStart());
      rec.record({ eventName: "sink.gap", gap: "memory", dropped: 1 });
      expect(seen).toHaveLength(2);
      expect(rec.stats.filtered).toBe(0);
    }
  });

  it("filters only host.diagnostic by level and counts it", () => {
    const seen: RuntimeEvent[] = [];
    const rec = recorder({ minLevel: "warn", sinks: [(event) => seen.push(event)] });
    rec.record({ eventName: "host.diagnostic", diagnostic: "sdk.warning", level: "info" });
    rec.record({ eventName: "host.diagnostic", diagnostic: "sdk.error", level: "error" });
    expect(seen.map((event) => event.level)).toEqual(["error"]);
    expect(rec.stats).toEqual({ recorded: 1, dropped: 0, filtered: 1 });
  });

  it("forces core events to level info even when a caller supplies another level", () => {
    const seen: RuntimeEvent[] = [];
    const rec = recorder({ sinks: [(event) => seen.push(event)] });
    rec.record({ ...callStart(), level: "error" });
    expect(seen[0]?.level).toBe("info");
  });

  it("dispatches synchronously to sinks in registration order", () => {
    const order: string[] = [];
    const rec = recorder({
      sinks: [() => order.push("first"), () => order.push("second"), () => order.push("third")],
    });
    rec.record(callStart());
    expect(order).toEqual(["first", "second", "third"]);
  });

  it("isolates a throwing sink and keeps it registered", () => {
    const good: RuntimeEvent[] = [];
    const bad = vi.fn(() => {
      throw new Error("sink exploded");
    });
    const rec = recorder({ sinks: [(event) => good.push(event), bad] });
    expect(() => rec.record(callStart())).not.toThrow();
    expect(good).toHaveLength(1);
    expect(rec.stats).toEqual({ recorded: 0, dropped: 1, filtered: 0 });
    expect(() => rec.record(processEnd())).not.toThrow();
    expect(bad).toHaveBeenCalledTimes(2);
    expect(good).toHaveLength(2);
  });

  it("returns the stamped event id when at least one sink accepts the event", () => {
    const bad = vi.fn(() => {
      throw new Error("sink exploded");
    });
    const rec = recorder({ sinks: [bad, () => undefined] });
    expect(rec.record(callStart())).toBe(`${PROCESS_ID}:0`);
    expect(rec.record(processEnd())).toBe(`${PROCESS_ID}:1`);
    expect(rec.stats).toEqual({ recorded: 0, dropped: 2, filtered: 0 });
  });

  it("returns undefined when every sink throws", () => {
    const rec = recorder({
      sinks: [
        () => {
          throw new Error("first");
        },
        () => {
          throw new Error("second");
        },
      ],
    });
    expect(rec.record(callStart())).toBeUndefined();
    expect(rec.stats).toEqual({ recorded: 0, dropped: 1, filtered: 0 });
  });

  it("returns undefined when no sink is registered", () => {
    const rec = recorder();
    expect(rec.record(callStart())).toBeUndefined();
    expect(rec.stats).toEqual({ recorded: 1, dropped: 0, filtered: 0 });
  });

  it("returns undefined for disabled, filtered, and invalid events", () => {
    const disabled = new EventRecorder({ enabled: false, sinks: [() => undefined] });
    expect(disabled.record(callStart())).toBeUndefined();

    const filtered = recorder({ minLevel: "error", sinks: [() => undefined] });
    expect(
      filtered.record({
        eventName: "host.diagnostic",
        diagnostic: "sdk.warning",
        level: "warn",
      }),
    ).toBeUndefined();
    expect(filtered.record(callStart())).toBe(`${PROCESS_ID}:1`);

    const invalid = recorder({ sinks: [() => undefined] });
    expect(
      invalid.record({ eventName: "call.start", tool: 1 } as unknown as RuntimeEventInput),
    ).toBeUndefined();
  });

  it("copies and deep-freezes before dispatch, ignoring later caller mutation", () => {
    const seen: RuntimeEvent[] = [];
    const rec = recorder({ sinks: [(event) => seen.push(event)] });
    const input = {
      eventName: "call.end" as const,
      tool: "execute",
      outcome: "failure" as const,
      isError: true,
      durationUs: 5,
      termination: { kind: "timeout", source: "sandbox" as const, stage: "request" as const },
    };
    rec.record(input);
    input.tool = "mutated";
    input.termination.kind = "mutated";
    const event = seen[0];
    if (event === undefined) throw new Error("expected the event to be dispatched");
    expect(event).not.toBe(input);
    expect(event.eventName).toBe("call.end");
    if (event.eventName === "call.end") {
      expect(event.tool).toBe("execute");
      expect(event.termination?.kind).toBe("timeout");
      expect(event.termination).not.toBe(input.termination);
    }
    expect(Object.isFrozen(event)).toBe(true);
    if (event.eventName === "call.end") expect(Object.isFrozen(event.termination)).toBe(true);
  });

  it("drops structurally invalid input without throwing", () => {
    const sinks = vi.fn();
    const rec = recorder({ sinks: [sinks] });
    const invalid: readonly unknown[] = [
      null,
      undefined,
      42,
      "event",
      {},
      { eventName: "unknown.event" },
      { eventName: "call.start", tool: 1 },
      { eventName: "call.start", tool: "execute", extra: true },
      { eventName: "call.start", tool: "execute", schemaVersion: 1 },
      { eventName: "call.start", tool: "execute", seq: 99 },
    ];
    for (const input of invalid) {
      expect(() => rec.record(input as RuntimeEventInput)).not.toThrow();
    }
    expect(sinks).not.toHaveBeenCalled();
    expect(rec.stats).toEqual({ recorded: 0, dropped: invalid.length, filtered: 0 });
  });

  it("rejects malicious inputs safely", () => {
    const sinks = vi.fn();
    const rec = recorder({ sinks: [sinks] });
    const polluted = JSON.parse(
      '{"eventName":"call.start","tool":"execute","__proto__":{"polluted":true}}',
    );
    const symbolKey = { [Symbol("sneaky")]: 1, eventName: "call.start", tool: "execute" };
    const functionValue = { eventName: "call.start", tool: () => "execute" };
    const nested = {
      eventName: "call.start",
      tool: "execute",
      nested: { deep: { deeper: { deepest: [1, 2, 3] } } },
    };
    const huge = { eventName: "call.start", tool: "x".repeat(1_000_000) };
    let getterInvoked = false;
    const accessor = { eventName: "call.start" } as Record<string, unknown>;
    Object.defineProperty(accessor, "tool", {
      enumerable: true,
      get() {
        getterInvoked = true;
        throw new Error("getter ran");
      },
    });
    const inputs: readonly unknown[] = [polluted, symbolKey, functionValue, nested, huge, accessor];
    for (const input of inputs) {
      expect(() => rec.record(input as RuntimeEventInput)).not.toThrow();
    }
    expect(getterInvoked).toBe(false);
    expect(sinks).not.toHaveBeenCalled();
    expect(rec.stats.dropped).toBe(inputs.length);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("handles throwing clock and id generators without throwing", () => {
    const rec = new EventRecorder({
      processId: PROCESS_ID,
      now: () => {
        throw new Error("no clock");
      },
      wallNow: () => {
        throw new Error("no wall");
      },
      randomId: () => {
        throw new Error("no random");
      },
    });
    expect(() => rec.record(callStart())).not.toThrow();
    expect(rec.stats.recorded).toBe(1);
    expect(rec.newId()).toMatch(/^[a-f0-9]{22,64}$/);
  });

  it("generates opaque ids from the injected generator or crypto", () => {
    const rec = recorder();
    expect(rec.newId()).toBe(ID);
    const fallback = new EventRecorder({
      processId: PROCESS_ID,
      randomId: () => "not-hex",
    });
    expect(fallback.newId()).toMatch(/^[a-f0-9]{22,64}$/);
  });
});

describe("createCallScope", () => {
  it("generates a call id and stamps it on recorded events", () => {
    const seen: RuntimeEvent[] = [];
    const rec = recorder({ sinks: [(event) => seen.push(event)] });
    const scope = createCallScope(rec, { instanceId: "inst01" });
    expect(scope.callId).toBe(ID);
    scope.record({
      eventName: "call.start",
      tool: "execute",
    });
    expect(seen[0]?.callId).toBe(ID);
    expect(seen[0]?.instanceId).toBe("inst01");
  });

  it("keeps an explicit call id", () => {
    const rec = recorder();
    expect(createCallScope(rec, { callId: "call01" }).callId).toBe("call01");
  });

  it("returns the same event id as the recorder", () => {
    const rec = recorder({ sinks: [() => undefined] });
    const scope = createCallScope(rec);
    expect(scope.record({ eventName: "call.start", tool: "execute" })).toBe(`${PROCESS_ID}:0`);
    expect(
      scope.record({ eventName: "call.start", tool: 1 } as unknown as RuntimeEventInput),
    ).toBeUndefined();
  });

  it("returns undefined for events dropped by the recorder", () => {
    const scope = createCallScope(disabledRecorder());
    expect(scope.record({ eventName: "call.start", tool: "execute" })).toBeUndefined();
  });
});

describe("disabledRecorder", () => {
  it("returns one shared recorder that discards everything", () => {
    const rec = disabledRecorder();
    expect(disabledRecorder()).toBe(rec);
    rec.record(callStart());
    rec.record({ eventName: "host.diagnostic", diagnostic: "log.sink", level: "error" });
    expect(rec.stats).toEqual({ recorded: 0, dropped: 0, filtered: 0 });
    expect(rec.newId()).toMatch(/^[a-f0-9]{22,64}$/);
  });

  it("never calls sinks when disabled", () => {
    const sink = vi.fn();
    const rec = new EventRecorder({ enabled: false, sinks: [sink] });
    rec.record(callStart());
    expect(sink).not.toHaveBeenCalled();
    expect(rec.stats).toEqual({ recorded: 0, dropped: 0, filtered: 0 });
  });
});
