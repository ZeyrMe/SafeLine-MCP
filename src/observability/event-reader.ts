import { type BigIntStats, constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { type EventFileSource, fileIdentity, privateMode, sameFile } from "./event-source.js";
import {
  parseRuntimeEvent,
  type RuntimeEvent,
  type SinkState,
  validateRuntimeEvent,
} from "./events.js";
import type { MemoryEventBuffer } from "./memory.js";
import type { EventRecorder } from "./record.js";

export const LOCAL_EVENT_LIMITS = Object.freeze({
  files: 2,
  bytes: 8 * 1024 * 1024,
  events: 16384,
  lineBytes: 4096,
  issues: 64,
  wallMs: 500,
  workMs: 100,
});
export interface EventReadScope {
  readonly processId: string;
  readonly sessionId: string;
  readonly diagnosticInstanceId?: string;
}
export interface EventSelector {
  readonly callId?: string;
  readonly since?: string;
  readonly until?: string;
  readonly cutoff?: number;
  readonly contextCallId?: string;
  readonly preferRecent?: (events: readonly RuntimeEvent[], cutoff: number) => boolean;
}
export interface EventIssue {
  readonly code: string;
  readonly eventId?: string;
}
export interface LocalEventSnapshot {
  readonly version: 1;
  readonly events: readonly RuntimeEvent[];
  readonly conflictedCalls: readonly string[];
  readonly conflictedOperations: readonly string[];
  readonly source: "off" | "memory" | "file" | "mixed";
  readonly status: "available" | "partial" | "unavailable";
  readonly cutoff: number;
  readonly issues: readonly EventIssue[];
  readonly coverage: {
    readonly memoryDropped: number;
    readonly sinkState: SinkState;
    readonly sequenceIntervals: number;
    readonly selected: boolean;
    readonly recent?: true;
    readonly truncated: boolean;
  };
  readonly work: { readonly bytes: number; readonly files: number; readonly events: number };
}
export function eventCallKey(
  event: Pick<RuntimeEvent, "processId" | "sessionId" | "callId">,
): string {
  return `${event.processId}\0${event.sessionId ?? ""}\0${event.callId ?? ""}`;
}
export function normalizeLocalEvents(values: readonly unknown[]) {
  const bounded = values.slice(0, LOCAL_EVENT_LIMITS.events);
  return mergeEvents(Array.from(bounded, validateRuntimeEvent), bounded.length < values.length);
}
function mergeEvents(
  values: readonly (RuntimeEvent | null)[],
  limited = false,
): {
  events: RuntimeEvent[];
  conflictedCalls: string[];
  conflictedOperations: string[];
  issues: EventIssue[];
} {
  const unique = new Map<string, RuntimeEvent>();
  const bad = new Set<string>();
  const calls = new Set<string>();
  const operations = new Set<string>();
  const issues: EventIssue[] = [];
  const note = (code: string, eventId?: string): void => {
    if (issues.length < LOCAL_EVENT_LIMITS.issues)
      issues.push({ code, ...(eventId === undefined ? {} : { eventId }) });
  };
  for (const event of values) {
    if (event === null) {
      note("invalid_event");
      continue;
    }
    const prior = unique.get(event.eventId);
    if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(event)) {
      bad.add(event.eventId);
      calls.add(eventCallKey(prior));
      calls.add(eventCallKey(event));
      for (const item of [prior, event])
        if ("operationId" in item) operations.add(`${eventCallKey(item)}\0${item.operationId}`);
      note("event_conflict", event.eventId);
    } else if (prior === undefined) {
      unique.set(event.eventId, event);
    }
  }
  if (limited) note("event_limit");
  const events = [...unique.values()].filter((event) => !bad.has(event.eventId));
  events.sort((a, b) => a.processId.localeCompare(b.processId, "en") || a.seq - b.seq);
  return {
    events,
    conflictedCalls: [...calls].sort(),
    conflictedOperations: [...operations].sort(),
    issues,
  };
}
interface ReaderOptions {
  /** Trusted offline caller only. Never wired from tool arguments. */
  readonly historicalCutoff?: number;
  readonly memory: MemoryEventBuffer;
  readonly recorder: EventRecorder;
  readonly sinkState: () => SinkState;
  readonly files?: () => EventFileSource | undefined;
  readonly fs?: {
    readonly lstat: (path: string, options: { bigint: true }) => Promise<BigIntStats>;
    readonly open: typeof open;
  };
}
function inReadScope(event: RuntimeEvent, scope: EventReadScope): boolean {
  if (event.processId !== scope.processId) return false;
  if (event.sessionId !== undefined) return event.sessionId === scope.sessionId;
  if (!scope.diagnosticInstanceId || event.callId !== undefined) return false;
  switch (event.eventName) {
    case "process.start":
    case "process.end":
    case "host.diagnostic":
      return event.instanceId === undefined;
    case "discovery.start":
    case "discovery.end":
      return event.instanceId === scope.diagnosticInstanceId;
    default:
      return false;
  }
}
interface Waiter {
  readonly grant: (release: () => void) => void;
  readonly reject: () => void;
}
/** Process-owned bounded reader; no model-controlled filesystem or network capabilities. */
export class LocalEventReader {
  readonly #options: ReaderOptions;
  #active = 0;
  #closed = false;
  readonly #waiters: Waiter[] = [];
  readonly #controllers = new Set<AbortController>();
  readonly #timers = new Map<AbortController, ReturnType<typeof setTimeout>>();
  constructor(options: ReaderOptions) {
    this.#options = options;
  }
  close(): void {
    this.#closed = true;
    for (const controller of this.#controllers) controller.abort();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const waiter of this.#waiters.splice(0)) {
      waiter.reject();
    }
  }
  async readLocalEvents(
    scope: EventReadScope,
    selector: EventSelector = {},
    signal?: AbortSignal,
  ): Promise<LocalEventSnapshot> {
    const cutoff = Math.min(
      selector.cutoff ?? Number.MAX_SAFE_INTEGER,
      this.#options.historicalCutoff ?? this.#options.recorder.nextSequence - 1,
    );
    const empty = (interrupted = false): LocalEventSnapshot => ({
      version: 1,
      events: [],
      conflictedCalls: [],
      conflictedOperations: [],
      source: this.#options.sinkState() === "off" ? "off" : "memory",
      status: "unavailable",
      cutoff,
      issues: this.#options.sinkState() === "off" ? [] : [{ code: "read_unavailable" }],
      coverage: {
        memoryDropped: 0,
        sinkState: this.#options.sinkState(),
        sequenceIntervals: 0,
        selected: false,
        truncated: interrupted,
      },
      work: { bytes: 0, files: 0, events: 0 },
    });
    if (
      this.#closed ||
      signal?.aborted ||
      this.#options.sinkState() === "off" ||
      scope.processId !== this.#options.recorder.processId
    )
      return empty();
    const controller = new AbortController();
    this.#controllers.add(controller);
    const combined =
      signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    const deadline = performance.now() + LOCAL_EVENT_LIMITS.wallMs;
    const timer = setTimeout(() => {
      controller.abort();
    }, LOCAL_EVENT_LIMITS.wallMs);
    timer.unref?.();
    this.#timers.set(controller, timer);
    const expired = (): boolean =>
      combined.aborted || this.#closed || performance.now() >= deadline;
    const release = await this.#reserve(combined);
    if (release === undefined) {
      clearTimeout(timer);
      this.#timers.delete(controller);
      this.#controllers.delete(controller);
      return empty();
    }
    let abortListener: (() => void) | undefined;
    const abandoned = new Promise<void>((resolve) => {
      abortListener = () => resolve();
      combined.addEventListener("abort", abortListener, { once: true });
    });
    // A timed-out syscall keeps its reservation until actual cleanup completes.
    const work = this.#read(scope, selector, cutoff, expired)
      .catch(() => empty(true))
      .finally(() => {
        clearTimeout(timer);
        this.#timers.delete(controller);
        if (abortListener !== undefined) combined.removeEventListener("abort", abortListener);
        this.#controllers.delete(controller);
        release();
      });
    const result = await Promise.race([work, abandoned]);
    return result === undefined || expired() ? empty(true) : result;
  }
  #reserve(signal: AbortSignal): Promise<(() => void) | undefined> {
    if (this.#closed || signal.aborted) return Promise.resolve(undefined);
    if (this.#active < 2) {
      this.#active++;
      return Promise.resolve(this.#lease());
    }
    if (this.#waiters.length >= 4) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (release: (() => void) | undefined): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        resolve(release);
      };
      const cancel = (): void => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        finish(undefined);
      };
      const waiter: Waiter = {
        grant: finish,
        reject: cancel,
      };
      this.#waiters.push(waiter);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }
  #lease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const waiter = this.#waiters.shift();
      if (waiter !== undefined) {
        waiter.grant(this.#lease());
      } else this.#active--;
    };
  }
  async #read(
    scope: EventReadScope,
    selector: EventSelector,
    cutoff: number,
    expired: () => boolean,
  ): Promise<LocalEventSnapshot> {
    const started = process.cpuUsage();
    const overWorkBudget = (): boolean => {
      const used = process.cpuUsage(started);
      return used.user + used.system > LOCAL_EVENT_LIMITS.workMs * 1000;
    };
    const io = this.#options.fs ?? { lstat, open };
    const raw: RuntimeEvent[] = [];
    const issues: EventIssue[] = [];
    const work = { bytes: 0, files: 0, events: 0 };
    let truncated = false;
    const note = (code: string): void => {
      if (issues.length < LOCAL_EVENT_LIMITS.issues) issues.push({ code });
    };
    const checkpoint = (): void => {
      if (expired() || overWorkBudget()) throw new Error("read_budget");
    };
    const memoryDropped = this.#options.memory.stats.dropped;
    if (this.#options.sinkState() === "degraded") note("sink_degraded");
    for (const stored of this.#options.memory.snapshot()) {
      if (work.events >= LOCAL_EVENT_LIMITS.events) {
        truncated = true;
        note("read_limit");
        break;
      }
      work.events++;
      const event = validateRuntimeEvent(stored);
      if (event === null) note("invalid_event");
      else if (event.processId === scope.processId && event.seq <= cutoff) raw.push(event);
    }
    let source: "memory" | "file" | "mixed" = "memory";
    const historical = this.#options.historicalCutoff !== undefined;
    const sourceFiles = memoryDropped > 0 || historical ? this.#options.files?.() : undefined;
    const livePrefix = !historical && memoryDropped > 0;
    const target = selector.callId ?? selector.contextCallId;
    const retainedCall =
      livePrefix &&
      target !== undefined &&
      raw.some(
        (event) =>
          event.eventName === "call.start" &&
          event.sessionId === scope.sessionId &&
          event.callId === target,
      );
    const recent =
      livePrefix &&
      selector.preferRecent?.(
        raw.filter((event) => inReadScope(event, scope)),
        cutoff,
      );
    const files = recent || retainedCall ? undefined : sourceFiles;
    if (memoryDropped > 0 && sourceFiles === undefined) note("prefix_unavailable");
    if (files !== undefined) {
      source = raw.length === 0 ? "file" : "mixed";
      const validatedLines = new Set(raw.map((event) => JSON.stringify(event)));
      if (files.segments.length > LOCAL_EVENT_LIMITS.files) {
        truncated = true;
        note("read_limit");
      }
      for (const segment of files.segments.slice(0, LOCAL_EVENT_LIMITS.files)) {
        checkpoint();
        if (
          !/^[A-Za-z0-9_-]{1,64}$/.test(files.namespace) ||
          !Number.isSafeInteger(segment.index) ||
          segment.index < 0 ||
          segment.index > 999999999
        ) {
          note("source_unavailable");
          continue;
        }
        let handle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          const directory = await io.lstat(files.directory, { bigint: true });
          checkpoint();
          if (
            !directory.isDirectory() ||
            !sameFile(fileIdentity(directory), files.directoryIdentity) ||
            !privateMode(fileIdentity(directory), true)
          )
            throw new Error("directory");
          const path = join(files.directory, `safeline-${files.namespace}-${segment.index}.jsonl`);
          const before = await io.lstat(path, { bigint: true });
          if (
            !before.isFile() ||
            !privateMode(fileIdentity(before), false) ||
            !sameFile(fileIdentity(before), segment.identity)
          )
            throw new Error("file");
          checkpoint();
          handle = await io.open(
            path,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          checkpoint();
          const actual = await handle.stat({ bigint: true });
          checkpoint();
          const afterDirectory = await io.lstat(files.directory, { bigint: true });
          checkpoint();
          if (
            !actual.isFile() ||
            !sameFile(fileIdentity(actual), segment.identity) ||
            !privateMode(fileIdentity(actual), false) ||
            !sameFile(fileIdentity(afterDirectory), files.directoryIdentity) ||
            !afterDirectory.isDirectory() ||
            !privateMode(fileIdentity(afterDirectory), true)
          )
            throw new Error("identity");
          work.files++;
          const size = Number(actual.size);
          if (!Number.isSafeInteger(size) || size < 0) throw new Error("size");
          const buffer = Buffer.alloc(16384);
          let offset = 0;
          let line = Buffer.alloc(0);
          let header = true;
          while (offset < size) {
            checkpoint();
            const capacity = Math.min(
              buffer.length,
              size - offset,
              LOCAL_EVENT_LIMITS.bytes - work.bytes,
            );
            if (
              capacity <= 0 ||
              work.events >= LOCAL_EVENT_LIMITS.events ||
              raw.length >= LOCAL_EVENT_LIMITS.events
            ) {
              truncated = true;
              note("read_limit");
              break;
            }
            const { bytesRead } = await handle.read(buffer, 0, capacity, offset);
            checkpoint();
            if (bytesRead === 0) {
              note("source_changed");
              break;
            }
            offset += bytesRead;
            work.bytes += bytesRead;
            let start = 0;
            const chunk = buffer.subarray(0, bytesRead);
            for (let index = chunk.indexOf(10); index >= 0; index = chunk.indexOf(10, start)) {
              const length = line.length + index - start + 1;
              if (length > LOCAL_EVENT_LIMITS.lineBytes) throw new Error("line_limit");
              const text =
                line.length === 0
                  ? chunk.toString("utf8", start, index)
                  : Buffer.concat([line, chunk.subarray(start, index)]).toString("utf8");
              if (line.length > 0) line = Buffer.alloc(0);
              start = index + 1;
              if (header) {
                if (!validHeader(JSON.parse(text), files.namespace, segment.index))
                  throw new Error("header");
                header = false;
                continue;
              }
              if (work.events >= LOCAL_EVENT_LIMITS.events) {
                truncated = true;
                note("read_limit");
                break;
              }
              work.events++;
              if (work.events % 32 === 0) {
                checkpoint();
                await new Promise<void>((resolve) => setImmediate(resolve));
                checkpoint();
              }
              if (validatedLines.has(text)) continue;
              let event: RuntimeEvent | null;
              try {
                event = parseRuntimeEvent(text);
              } catch {
                note("invalid_json");
                continue;
              }
              if (event === null) {
                note("invalid_event");
                continue;
              }
              if (event.processId === scope.processId && event.seq <= cutoff) raw.push(event);
            }
            if (line.length + bytesRead - start >= LOCAL_EVENT_LIMITS.lineBytes)
              throw new Error("line_limit");
            line = Buffer.concat([line, buffer.subarray(start, bytesRead)]);
            if (truncated) break;
          }
          if (header || line.length > 0) note("incomplete_line");
        } catch {
          note(expired() ? "read_cancelled" : "source_unavailable");
          truncated ||= expired() || overWorkBudget();
        } finally {
          await handle?.close();
        }
      }
    }
    checkpoint();
    const normalized = mergeEvents(raw);
    checkpoint();
    let previous: number | undefined;
    let intervals = 0;
    for (const event of normalized.events)
      if (event.processId === scope.processId) {
        if (previous !== undefined && event.seq > previous + 1) intervals++;
        previous = event.seq;
      }
    const eligible = normalized.events.filter((event) => inReadScope(event, scope));
    const events = eligible.filter(
      (event) =>
        (selector.callId === undefined || event.callId === selector.callId) &&
        (selector.since === undefined || event.timestamp >= selector.since) &&
        (selector.until === undefined || event.timestamp <= selector.until),
    );
    const sinkState = this.#options.sinkState();
    if (sinkState === "degraded" && !issues.some((issue) => issue.code === "sink_degraded")) {
      note("sink_degraded");
    }
    const finalIssues = [...issues, ...normalized.issues].slice(0, LOCAL_EVENT_LIMITS.issues);
    return {
      version: 1,
      events,
      conflictedCalls: normalized.conflictedCalls.filter((key) =>
        key.startsWith(`${scope.processId}\0${scope.sessionId}\0`),
      ),
      conflictedOperations: normalized.conflictedOperations.filter((key) =>
        key.startsWith(`${scope.processId}\0${scope.sessionId}\0`),
      ),
      source,
      status:
        events.length === 0
          ? "unavailable"
          : finalIssues.length > 0 || truncated || memoryDropped > 0 || sinkState === "degraded"
            ? "partial"
            : "available",
      cutoff,
      issues: finalIssues,
      coverage: {
        memoryDropped,
        sinkState,
        sequenceIntervals: intervals,
        selected: events.length !== eligible.length,
        ...(recent ? { recent: true } : {}),
        truncated,
      },
      work,
    };
  }
}
function validHeader(value: unknown, namespace: string, index: number): boolean {
  if (!isRecord(value)) return false;
  const record = value;
  return (
    Object.keys(record).length === 5 &&
    record["kind"] === "safeline-mcp-observability" &&
    record["version"] === 1 &&
    record["processId"] === namespace &&
    record["segment"] === index &&
    typeof record["createdAt"] === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(record["createdAt"])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
