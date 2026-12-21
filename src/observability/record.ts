import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  CORE_EVENT_NAMES,
  DIAGNOSTIC_POLICY_VERSION,
  EVENT_SCHEMA_VERSION,
  type EventLevel,
  type EventName,
  type RuntimeEvent,
  type RuntimeEventInput,
  validateRuntimeEvent,
} from "./events.js";

export type Sink = (event: RuntimeEvent) => void;

export type MinimumLevel = EventLevel | "debug";

export interface RecorderOptions {
  readonly enabled?: boolean;
  readonly sinks?: readonly Sink[];
  readonly minLevel?: MinimumLevel;
  readonly processId?: string;
  readonly now?: () => number;
  readonly wallNow?: () => number;
  readonly randomId?: () => string;
  readonly flushSinkGaps?: () => void;
}

export interface RecorderStats {
  readonly recorded: number;
  readonly dropped: number;
  readonly filtered: number;
}

export interface CallScopeFields {
  readonly parentId?: string;
  readonly sessionId?: string;
  readonly instanceId?: string;
  readonly callId?: string;
}

export interface CallScope {
  readonly callId: string;
  record(event: RuntimeEventInput): string | undefined;
}

const LEVEL_RANK: Readonly<Record<MinimumLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const GENERATED_KEYS: ReadonlySet<string> = new Set<string>([
  "schemaVersion",
  "policyVersion",
  "eventId",
  "processId",
  "seq",
  "timestamp",
  "monotonicUs",
]);

const MAX_ID_CHARS = 64;
const RANDOM_ID_PATTERN = /^[a-f0-9]{22,64}$/;
const PROCESS_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_WALL_MS = 8.64e15;
const DISABLED_PROCESS_ID = "0000000000000000000000";

interface GeneratedEnvelope {
  readonly schemaVersion: typeof EVENT_SCHEMA_VERSION;
  readonly policyVersion: typeof DIAGNOSTIC_POLICY_VERSION;
  readonly eventId: string;
  readonly processId: string;
  readonly seq: number;
  readonly timestamp: string;
  readonly monotonicUs: number;
}

export function generateOpaqueId(randomId?: () => string): string {
  if (randomId !== undefined) {
    let generated: unknown;
    try {
      generated = randomId();
    } catch {
      generated = undefined;
    }
    if (typeof generated === "string" && RANDOM_ID_PATTERN.test(generated)) {
      return generated;
    }
  }
  return randomBytes(16).toString("hex").slice(0, MAX_ID_CHARS);
}

export class EventRecorder {
  readonly #enabled: boolean;
  readonly #sinks: readonly Sink[];
  readonly #minLevelRank: number;
  readonly #processId: string;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  readonly #randomId: (() => string) | undefined;
  readonly #flushSinkGaps: (() => void) | undefined;
  #seq = 0;
  #lastMonotonicUs = 0;
  #recorded = 0;
  #dropped = 0;
  #filtered = 0;

  public constructor(options: RecorderOptions = {}) {
    this.#enabled = options.enabled ?? true;
    this.#sinks = options.sinks === undefined ? [] : [...options.sinks];
    this.#minLevelRank = LEVEL_RANK[options.minLevel ?? "info"];
    this.#processId =
      options.processId !== undefined && PROCESS_ID_PATTERN.test(options.processId)
        ? options.processId
        : generateOpaqueId(options.randomId);
    this.#now = options.now ?? (() => performance.now());
    this.#wallNow = options.wallNow ?? (() => Date.now());
    this.#randomId = options.randomId;
    this.#flushSinkGaps = options.flushSinkGaps;
  }

  public get processId(): string {
    return this.#processId;
  }

  /** Host snapshot boundary, including filtered/invalid sequence allocations. */
  public get nextSequence(): number {
    return this.#seq;
  }

  public get stats(): RecorderStats {
    return {
      recorded: this.#recorded,
      dropped: this.#dropped,
      filtered: this.#filtered,
    };
  }

  public newId(): string {
    return generateOpaqueId(this.#randomId);
  }

  #flushBeforeEnd(event: RuntimeEventInput): void {
    try {
      if (Object.getOwnPropertyDescriptor(event, "eventName")?.value === "process.end") {
        this.#flushSinkGaps?.();
      }
    } catch {
      return;
    }
  }

  public record(event: RuntimeEventInput): string | undefined {
    if (!this.#enabled) return undefined;
    if (this.#flushSinkGaps !== undefined) this.#flushBeforeEnd(event);
    const seq = this.#seq;
    this.#seq += 1;
    try {
      const candidate = this.#stamp(event, seq);
      if (candidate === null) {
        this.#dropped += 1;
        return undefined;
      }
      const validated = validateRuntimeEvent(candidate);
      if (validated === null) {
        this.#dropped += 1;
        return undefined;
      }
      if (validated.eventName === "host.diagnostic") {
        if (LEVEL_RANK[validated.level] < this.#minLevelRank) {
          this.#filtered += 1;
          return undefined;
        }
      }
      const frozen = freezeEvent(validated);
      let sinkFailed = false;
      let dispatched = false;
      for (const sink of this.#sinks) {
        try {
          sink(frozen);
          dispatched = true;
        } catch {
          sinkFailed = true;
        }
      }
      if (sinkFailed) {
        this.#dropped += 1;
      } else {
        this.#recorded += 1;
      }
      return dispatched ? frozen.eventId : undefined;
    } catch {
      this.#dropped += 1;
      return undefined;
    }
  }

  #stamp(event: unknown, seq: number): Record<string, unknown> | null {
    if (typeof event !== "object" || event === null || Array.isArray(event)) return null;
    const prototype = Object.getPrototypeOf(event);
    if (prototype !== Object.prototype && prototype !== null) return null;
    if (Object.getOwnPropertySymbols(event).length !== 0) return null;

    const descriptors = Object.getOwnPropertyDescriptors(event);
    const candidate = Object.create(null) as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(event)) {
      const descriptor = descriptors[key];
      if (descriptor === undefined || !("value" in descriptor)) return null;
      if (GENERATED_KEYS.has(key)) return null;
      candidate[key] = descriptor.value;
    }

    const eventName = candidate["eventName"];
    const isCore = typeof eventName === "string" && CORE_EVENT_NAMES.has(eventName as EventName);
    if (isCore || candidate["level"] === undefined) {
      candidate["level"] = "info";
    }

    const monotonicUs = this.#monotonicUs();
    const generated: GeneratedEnvelope = {
      schemaVersion: EVENT_SCHEMA_VERSION,
      policyVersion: DIAGNOSTIC_POLICY_VERSION,
      eventId: `${this.#processId}:${seq}`,
      processId: this.#processId,
      seq,
      timestamp: this.#timestamp(),
      monotonicUs,
    };
    return { ...candidate, ...generated };
  }

  #monotonicUs(): number {
    let milliseconds: number;
    try {
      milliseconds = this.#now();
    } catch {
      milliseconds = 0;
    }
    const safe =
      typeof milliseconds === "number" &&
      Number.isFinite(milliseconds) &&
      milliseconds >= 0 &&
      milliseconds <= Number.MAX_SAFE_INTEGER
        ? milliseconds
        : 0;
    const microseconds = Math.round(safe * 1_000);
    const monotonic = Math.max(this.#lastMonotonicUs, microseconds);
    this.#lastMonotonicUs = monotonic;
    return monotonic;
  }

  #timestamp(): string {
    let wall: number;
    try {
      wall = this.#wallNow();
    } catch {
      wall = 0;
    }
    const safe =
      typeof wall === "number" && Number.isFinite(wall) && Math.abs(wall) <= MAX_WALL_MS ? wall : 0;
    return new Date(safe).toISOString();
  }
}

function freezeEvent(event: RuntimeEvent): RuntimeEvent {
  const termination =
    event.eventName === "call.end" || event.eventName === "operation.end"
      ? event.termination
      : undefined;
  if (termination !== undefined) Object.freeze(termination);
  return Object.freeze(event);
}

export function createCallScope(recorder: EventRecorder, fields: CallScopeFields = {}): CallScope {
  const callId = fields.callId ?? recorder.newId();
  const base: Record<string, unknown> = { callId };
  if (fields.parentId !== undefined) base["parentId"] = fields.parentId;
  if (fields.sessionId !== undefined) base["sessionId"] = fields.sessionId;
  if (fields.instanceId !== undefined) base["instanceId"] = fields.instanceId;
  return {
    callId,
    record(event: RuntimeEventInput): string | undefined {
      return recorder.record({ ...event, ...base } as unknown as RuntimeEventInput);
    },
  };
}

const DISABLED_RECORDER = new EventRecorder({
  enabled: false,
  processId: DISABLED_PROCESS_ID,
});

/** Shared recorder that discards every event without touching sinks. */
export function disabledRecorder(): EventRecorder {
  return DISABLED_RECORDER;
}
