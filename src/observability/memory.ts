import { Buffer } from "node:buffer";
import type { RuntimeEvent } from "./events.js";

/**
 * Minimal structural sink contract. Agent B's recorder exports the same shape;
 * this local copy keeps the storage modules independent of the recorder module.
 */
export interface EventSink {
  push(event: RuntimeEvent): void;
}

export interface MemoryBufferOptions {
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

export const DEFAULT_MAX_EVENTS = 2048;
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

interface StoredEvent {
  readonly event: RuntimeEvent;
  readonly bytes: number;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    deepFreeze(record[key]);
  }
  return Object.freeze(value);
}

/**
 * Fixed-capacity ring buffer for already-redacted runtime events.
 *
 * Both limits are hard: an event that would exceed either one evicts the oldest
 * stored events first. A single event larger than `maxBytes` cannot be stored
 * and is counted as dropped. `push` never throws.
 */
export class MemoryEventBuffer implements EventSink {
  readonly #maxEvents: number;
  readonly #maxBytes: number;
  #items: StoredEvent[] = [];
  #bytes = 0;
  #dropped = 0;

  constructor(options: MemoryBufferOptions = {}) {
    this.#maxEvents = normalizeLimit(options.maxEvents, DEFAULT_MAX_EVENTS);
    this.#maxBytes = normalizeLimit(options.maxBytes, DEFAULT_MAX_BYTES);
  }

  push(event: RuntimeEvent): void {
    let bytes: number;
    let stored: RuntimeEvent;
    try {
      const serialized = JSON.stringify(event);
      if (typeof serialized !== "string") {
        this.#dropped += 1;
        return;
      }
      bytes = Buffer.byteLength(serialized, "utf8");
      stored = deepFreeze(structuredClone(event));
    } catch {
      this.#dropped += 1;
      return;
    }

    if (bytes > this.#maxBytes) {
      this.#dropped += 1;
      return;
    }

    while (
      this.#items.length > 0 &&
      (this.#items.length >= this.#maxEvents || this.#bytes + bytes > this.#maxBytes)
    ) {
      const evicted = this.#items.shift();
      if (evicted === undefined) {
        break;
      }
      this.#bytes -= evicted.bytes;
      this.#dropped += 1;
    }

    this.#items.push({ event: stored, bytes });
    this.#bytes += bytes;
  }

  /**
   * Frozen deep copies, oldest to newest. Callers can neither mutate the buffer
   * through the returned objects nor observe later buffer changes.
   */
  snapshot(): readonly RuntimeEvent[] {
    const copied = this.#items.map(({ event }) => deepFreeze(structuredClone(event)));
    return Object.freeze(copied);
  }

  get stats(): { size: number; bytes: number; dropped: number } {
    return { size: this.#items.length, bytes: this.#bytes, dropped: this.#dropped };
  }

  clear(): void {
    this.#items = [];
    this.#bytes = 0;
    this.#dropped = 0;
  }
}
