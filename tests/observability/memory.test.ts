import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../src/observability/events.js";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_EVENTS,
  type EventSink,
  MemoryEventBuffer,
} from "../../src/observability/memory.js";

function makeEvent(seq: number, padding = 0): RuntimeEvent {
  return {
    schemaVersion: 1,
    policyVersion: 1,
    eventId: `proc:${seq}`,
    processId: "proc",
    seq,
    timestamp: new Date(1_700_000_000_000 + seq).toISOString(),
    monotonicUs: seq,
    eventName: "sink.gap",
    level: "warn",
    gap: "memory",
    dropped: 0,
    ...(padding > 0 ? { sessionId: "s".repeat(padding) } : {}),
  };
}

function storedBytes(event: RuntimeEvent): number {
  return Buffer.byteLength(JSON.stringify(event), "utf8");
}

describe("MemoryEventBuffer", () => {
  it("exposes the documented defaults", () => {
    expect(DEFAULT_MAX_EVENTS).toBe(2048);
    expect(DEFAULT_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  it("enforces the event-count limit by evicting oldest first", () => {
    const buffer: EventSink = new MemoryEventBuffer({ maxEvents: 3 });
    for (let seq = 0; seq < 5; seq += 1) {
      buffer.push(makeEvent(seq));
    }
    const snapshot = (buffer as MemoryEventBuffer).snapshot();
    expect(snapshot.map((event) => event.seq)).toEqual([2, 3, 4]);
    expect((buffer as MemoryEventBuffer).stats).toEqual({
      size: 3,
      bytes: snapshot.reduce((total, event) => total + storedBytes(event), 0),
      dropped: 2,
    });
  });

  it("enforces the byte limit and keeps stats.bytes within budget", () => {
    const sample = makeEvent(0, 200);
    const maxBytes = storedBytes(sample) * 3 + 10;
    const buffer = new MemoryEventBuffer({ maxBytes });
    for (let seq = 0; seq < 10; seq += 1) {
      buffer.push(makeEvent(seq, 200));
    }
    const stats = buffer.stats;
    expect(stats.size).toBe(3);
    expect(stats.bytes).toBeLessThanOrEqual(maxBytes);
    expect(stats.dropped).toBe(7);
    expect(buffer.snapshot().map((event) => event.seq)).toEqual([7, 8, 9]);
  });

  it("drops a single event larger than the whole budget", () => {
    const buffer = new MemoryEventBuffer({ maxBytes: 64 });
    buffer.push(makeEvent(1, 400));
    expect(buffer.snapshot()).toEqual([]);
    expect(buffer.stats).toEqual({ size: 0, bytes: 0, dropped: 1 });
  });

  it("returns frozen copies that later mutations cannot change", () => {
    const buffer = new MemoryEventBuffer({ maxEvents: 4 });
    const original = makeEvent(1);
    buffer.push(original);

    const snapshot = buffer.snapshot();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0])).toBe(true);
    expect(() => {
      (snapshot[0] as unknown as { gap: string }).gap = "queue";
    }).toThrow(TypeError);
    expect(() => {
      (snapshot as RuntimeEvent[]).push(makeEvent(2));
    }).toThrow(TypeError);

    (original as unknown as { dropped: number }).dropped = 99;
    buffer.push(makeEvent(2));
    const first = buffer.snapshot()[0];
    expect(first?.eventName === "sink.gap" ? first.dropped : undefined).toBe(0);
  });

  it("stays bounded under concurrent pushes", async () => {
    const buffer = new MemoryEventBuffer({ maxEvents: 32, maxBytes: 16 * 1024 });
    await Promise.all(
      Array.from({ length: 200 }, async (_, seq) => {
        buffer.push(makeEvent(seq, 40));
      }),
    );
    const stats = buffer.stats;
    expect(stats.size).toBeLessThanOrEqual(32);
    expect(stats.bytes).toBeLessThanOrEqual(16 * 1024);
    expect(buffer.snapshot().length).toBe(stats.size);
  });

  it("clear() empties the buffer and counters", () => {
    const buffer = new MemoryEventBuffer({ maxEvents: 2 });
    buffer.push(makeEvent(1));
    buffer.push(makeEvent(2));
    buffer.push(makeEvent(3));
    buffer.clear();
    expect(buffer.snapshot()).toEqual([]);
    expect(buffer.stats).toEqual({ size: 0, bytes: 0, dropped: 0 });
  });

  it("never throws for non-serializable input", () => {
    const buffer = new MemoryEventBuffer();
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(() => {
      buffer.push(circular as unknown as RuntimeEvent);
    }).not.toThrow();
    expect(buffer.stats.dropped).toBe(1);
  });
});
