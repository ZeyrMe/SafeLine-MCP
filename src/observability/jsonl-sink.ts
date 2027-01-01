import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, stat, unlink, utimes as fsUtimes } from "node:fs/promises";
import { join } from "node:path";
import {
  type EventFileSource,
  type EventSegment,
  type FileIdentity,
  fileIdentity,
} from "./event-source.js";
import type { RuntimeEvent } from "./events.js";
import type { EventSink } from "./memory.js";

export const DEFAULT_MAX_EVENT_BYTES = 4096;
export const DEFAULT_MAX_SEGMENT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_SEGMENTS = 2;
export const DEFAULT_MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// Absorb bursts of short records during rotation, still bounded by the byte cap.
export const DEFAULT_MAX_QUEUE_EVENTS = 1024;
export const DEFAULT_MAX_QUEUE_BYTES = 512 * 1024;
export const DEFAULT_FLUSH_TIMEOUT_MS = 1000;

const SEGMENT_KIND = "safeline-mcp-observability";
const SEGMENT_HEADER_VERSION = 1;
const MAX_HEADER_BYTES = 1024;
const MAX_BATCH_EVENTS = 64;
const MAX_BATCH_BYTES = 64 * 1024;
const GAP_RESERVE = 2;
const CONTROL_RESERVE = GAP_RESERVE + 1;
const SEGMENT_NAME_PATTERN = /^safeline-([A-Za-z0-9_-]{1,64})-(\d{1,9})\.jsonl$/;
const SAFE_ID_PATTERN = /[^A-Za-z0-9_-]/g;

export type SinkGapKind = "memory" | "queue" | "size" | "sink" | "reader";

export interface SinkGap {
  readonly gap: SinkGapKind;
  readonly dropped: number;
}

export interface JsonlSinkStats {
  readonly queued: number;
  readonly written: number;
  readonly droppedQueue: number;
  readonly droppedSize: number;
  readonly rejectedEvents: number;
  readonly segments: number;
}

export interface FileWriteHandle {
  /** Identity of the exclusive creation handle; absent ports cannot authorize reads. */
  identity?(): Promise<FileIdentity>;
  write(buffer: Buffer): Promise<number>;
  close(): Promise<void>;
  sync(): Promise<void>;
}

export interface FileStatInfo {
  readonly size: number;
  readonly mtimeMs: number;
  readonly mode: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * Narrow file-system port. Every operation used by the sink is async so tests
 * can simulate ENOSPC, EACCES, short writes, corrupt tails and a slow disk.
 */
export interface FileSystemPort {
  mkdir(
    path: string,
    options: { readonly recursive: boolean; readonly mode: number },
  ): Promise<void>;
  openExclusive(path: string, mode: number): Promise<FileWriteHandle>;
  stat(path: string): Promise<FileStatInfo>;
  readdir(path: string): Promise<readonly string[]>;
  /** Updates a file's modification time; used to keep the active marker fresh. */
  utimes(path: string, mtimeMs: number): Promise<void>;
  /** First line without the trailing newline; `null` when absent or truncated. */
  readFirstLine(path: string, maxBytes: number): Promise<string | null>;
  /** Last byte of the file; `null` for an empty file. */
  readLastByte(path: string): Promise<number | null>;
  unlink(path: string): Promise<void>;
}

export interface JsonlSinkOptions {
  readonly directory: string;
  readonly directoryIdentity?: FileIdentity;
  readonly maxEventBytes?: number;
  readonly maxSegmentBytes?: number;
  readonly maxSegments?: number;
  readonly maxDirectoryBytes?: number;
  readonly retentionMs?: number;
  readonly maxQueueEvents?: number;
  readonly maxQueueBytes?: number;
  readonly flushTimeoutMs?: number;
  readonly processId?: string;
  readonly randomSuffix?: () => string;
  readonly now?: () => number;
  readonly fs?: FileSystemPort;
  /**
   * Bounded, non-recursive loss reporting. The sink calls this with one coalesced
   * gap notice at a time and ignores any attempt to re-enter it.
   */
  readonly onGap?: (gap: SinkGap) => void;
}

interface QueuedLine {
  readonly buffer: Buffer;
  readonly isGap: boolean;
}

interface ActiveSegment {
  readonly path: string;
  readonly markerPath: string;
  readonly handle: FileWriteHandle;
  bytes: number;
  readonly headerBytes: number;
}

interface ScannedSegment {
  readonly name: string;
  readonly path: string;
  readonly markerPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly processId: string;
  readonly index: number;
  readonly hasMarker: boolean;
  readonly markerOld: boolean;
}

interface SegmentHeader {
  readonly processId: string;
  readonly segment: number;
}

class SinkWriteError extends Error {
  readonly kind: "size" | "sink";

  constructor(kind: "size" | "sink") {
    super(`jsonl sink ${kind} failure`);
    this.name = "SinkWriteError";
    this.kind = kind;
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function sanitizeId(value: string): string {
  const cleaned = value.replace(SAFE_ID_PATTERN, "-").slice(0, 64);
  return cleaned.length > 0 ? cleaned : randomBytes(4).toString("hex");
}

function segmentName(processId: string, index: number): string {
  return `safeline-${processId}-${index}.jsonl`;
}

function parseSegmentHeader(line: string | null): SegmentHeader | null {
  if (line === null || line.length > MAX_HEADER_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length !== 5) {
    return null;
  }
  const kind = record["kind"];
  const version = record["version"];
  const processId = record["processId"];
  const segment = record["segment"];
  const createdAt = record["createdAt"];
  if (kind !== SEGMENT_KIND || version !== SEGMENT_HEADER_VERSION) {
    return null;
  }
  if (typeof processId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(processId)) {
    return null;
  }
  if (typeof segment !== "number" || !Number.isInteger(segment) || segment < 0) {
    return null;
  }
  if (typeof createdAt !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(createdAt)) {
    return null;
  }
  return { processId, segment };
}

async function closeQuietly(handle: FileWriteHandle | null): Promise<void> {
  if (handle === null) {
    return;
  }
  try {
    await handle.close();
  } catch {
    // Best-effort cleanup only.
  }
}

async function unlinkQuietly(fileSystem: FileSystemPort, path: string): Promise<void> {
  try {
    await fileSystem.unlink(path);
  } catch {
    // Best-effort cleanup only.
  }
}

/** Real `node:fs` adapter for {@link FileSystemPort}. */
export function createNodeFileSystemPort(): FileSystemPort {
  return {
    async mkdir(path, options) {
      await mkdir(path, { recursive: options.recursive, mode: options.mode });
    },
    async openExclusive(path, mode) {
      const handle = await open(path, "wx", mode);
      return {
        async identity() {
          return fileIdentity(await handle.stat({ bigint: true }));
        },
        async write(buffer) {
          const result = await handle.write(buffer);
          return result.bytesWritten;
        },
        async close() {
          await handle.close();
        },
        async sync() {
          await handle.sync();
        },
      };
    },
    async stat(path) {
      return await stat(path);
    },
    async readdir(path) {
      return await readdir(path);
    },
    async readFirstLine(path, maxBytes) {
      const handle = await open(path, "r");
      try {
        const chunks: Buffer[] = [];
        let offset = 0;
        while (offset < maxBytes) {
          const size = Math.min(1024, maxBytes - offset);
          const chunk = Buffer.alloc(size);
          const { bytesRead } = await handle.read(chunk, 0, size, offset);
          if (bytesRead === 0) {
            return null;
          }
          offset += bytesRead;
          const slice = chunk.subarray(0, bytesRead);
          const newline = slice.indexOf(0x0a);
          if (newline >= 0) {
            chunks.push(slice.subarray(0, newline));
            return Buffer.concat(chunks).toString("utf8");
          }
          chunks.push(slice);
        }
        return null;
      } finally {
        await handle.close();
      }
    },
    async readLastByte(path) {
      const handle = await open(path, "r");
      try {
        const info = await handle.stat();
        if (info.size === 0) {
          return null;
        }
        const byte = Buffer.alloc(1);
        const { bytesRead } = await handle.read(byte, 0, 1, info.size - 1);
        if (bytesRead !== 1) {
          return null;
        }
        return byte[0] ?? null;
      } finally {
        await handle.close();
      }
    },
    async unlink(path) {
      await unlink(path);
    },
    async utimes(path, mtimeMs) {
      const atime = new Date(mtimeMs);
      const mtime = new Date(mtimeMs);
      await fsUtimes(path, atime, mtime);
    },
  };
}

/**
 * Append-only JSONL sink with a single asynchronous writer.
 *
 * Capacity semantics are deliberately honest: the per-process limit is hard
 * (the sink disables itself rather than exceed it), while the 64 MiB directory
 * target is admission control only. Without an inter-process lock, two or more
 * processes can pass admission concurrently, so the directory can transiently
 * approach `processes * maxSegments * maxSegmentBytes` (each process may hold
 * its full hard share). It can never be enforced as a hard global cap from
 * inside one process.
 */
export class JsonlSink implements EventSink {
  readonly #directory: string;
  readonly #directoryIdentity: FileIdentity | undefined;
  #readSegments: EventSegment[] = [];
  readonly #maxEventBytes: number;
  readonly #maxSegmentBytes: number;
  readonly #maxSegments: number;
  readonly #maxDirectoryBytes: number;
  readonly #retentionMs: number;
  readonly #maxQueueEvents: number;
  readonly #maxQueueBytes: number;
  readonly #reserveControls: boolean;
  readonly #flushTimeoutMs: number;
  readonly #processId: string;
  readonly #randomSuffix: () => string;
  readonly #now: () => number;
  readonly #fs: FileSystemPort;
  readonly #onGap: ((gap: SinkGap) => void) | undefined;

  #queue: QueuedLine[] = [];
  #queueBytes = 0;
  #writer: Promise<void> | null = null;
  #closing = false;
  #disabled = false;
  #closePromise: Promise<void> | null = null;
  #active: ActiveSegment | null = null;
  #nextIndex = 0;
  #segments = 0;
  #written = 0;
  #droppedQueue = 0;
  #droppedSize = 0;
  #rejectedEvents = 0;
  #failures = 0;
  #pendingGaps = new Map<SinkGapKind, number>();
  #notifyingGap = false;
  #gapScheduled = false;
  #finalizePromise: Promise<void> | null = null;

  constructor(options: JsonlSinkOptions) {
    this.#directory = options.directory;
    this.#directoryIdentity = options.directoryIdentity;
    this.#maxEventBytes = Math.min(
      positiveInteger(options.maxEventBytes, DEFAULT_MAX_EVENT_BYTES),
      MAX_BATCH_BYTES,
    );
    this.#maxSegmentBytes = positiveInteger(options.maxSegmentBytes, DEFAULT_MAX_SEGMENT_BYTES);
    this.#maxSegments = positiveInteger(options.maxSegments, DEFAULT_MAX_SEGMENTS);
    this.#maxDirectoryBytes = positiveInteger(
      options.maxDirectoryBytes,
      DEFAULT_MAX_DIRECTORY_BYTES,
    );
    this.#retentionMs = positiveInteger(options.retentionMs, DEFAULT_RETENTION_MS);
    this.#maxQueueEvents = positiveInteger(options.maxQueueEvents, DEFAULT_MAX_QUEUE_EVENTS);
    this.#maxQueueBytes = positiveInteger(options.maxQueueBytes, DEFAULT_MAX_QUEUE_BYTES);
    this.#reserveControls =
      options.onGap !== undefined &&
      this.#maxQueueEvents >= 2 * CONTROL_RESERVE &&
      this.#maxQueueBytes >= 2 * CONTROL_RESERVE * this.#maxEventBytes;
    this.#flushTimeoutMs = positiveInteger(options.flushTimeoutMs, DEFAULT_FLUSH_TIMEOUT_MS);
    this.#randomSuffix = options.randomSuffix ?? (() => randomBytes(8).toString("hex"));
    this.#processId = sanitizeId(options.processId ?? this.#randomSuffix());
    this.#now = options.now ?? (() => Date.now());
    this.#fs = options.fs ?? createNodeFileSystemPort();
    this.#onGap = options.onGap;
  }

  push(event: RuntimeEvent): void {
    const isGap = event.eventName === "sink.gap";
    const feedback = isGap && this.#notifyingGap;
    if (this.#disabled && feedback) return;
    if (this.#disabled || (this.#closing && !feedback) || (this.#notifyingGap && !isGap)) {
      this.#rejectedEvents += 1;
      return;
    }

    let buffer: Buffer;
    try {
      const serialized = JSON.stringify(event);
      if (typeof serialized !== "string") {
        this.#rejectedEvents += 1;
        if (!isGap) this.#noteGap("size", 1);
        return;
      }
      buffer = Buffer.from(`${serialized}\n`, "utf8");
    } catch {
      this.#rejectedEvents += 1;
      if (!isGap) this.#noteGap("size", 1);
      return;
    }

    if (buffer.length > this.#maxEventBytes) {
      this.#droppedSize += 1;
      if (!isGap) this.#noteGap("size", 1);
      return;
    }

    const terminal = event.eventName === "process.end";
    const reserve = !this.#reserveControls || terminal ? 0 : feedback ? 1 : CONTROL_RESERVE;
    if (
      this.#queue.length >= this.#maxQueueEvents - reserve ||
      this.#queueBytes + buffer.length > this.#maxQueueBytes - reserve * this.#maxEventBytes
    ) {
      this.#droppedQueue += 1;
      if (!isGap) this.#noteGap("queue", 1);
      return;
    }

    this.#queue.push({ buffer, isGap });
    this.#queueBytes += buffer.length;
    this.#writer ??= Promise.resolve().then(() => this.#runWriter());
  }

  close(flushTimeoutMs?: number): Promise<void> {
    if (this.#closePromise !== null) {
      return this.#closePromise;
    }
    this.#closing = true;
    if (this.#writer === null) this.flushGaps();
    this.#closePromise = this.#closeInternal(positiveInteger(flushTimeoutMs, this.#flushTimeoutMs));
    void this.#closePromise.catch(() => {
      // closeInternal never rejects, but keep the promise observed regardless.
    });
    return this.#closePromise;
  }

  get stats(): JsonlSinkStats {
    return {
      queued: this.#queue.length,
      written: this.#written,
      droppedQueue: this.#droppedQueue,
      droppedSize: this.#droppedSize,
      rejectedEvents: this.#rejectedEvents,
      segments: this.#segments,
    };
  }

  get readSource(): EventFileSource | undefined {
    if (this.#directoryIdentity === undefined) return undefined;
    return {
      directory: this.#directory,
      directoryIdentity: this.#directoryIdentity,
      namespace: this.#processId,
      segments: this.#readSegments.map((segment) => ({ ...segment })),
    };
  }

  get processId(): string {
    return this.#processId;
  }

  get disabled(): boolean {
    return this.#disabled;
  }

  get failureCount(): number {
    return this.#failures;
  }

  /**
   * True once this sink has failed or dropped at least one event, for any
   * reason. Events recorded before that point can no longer be assumed to be
   * persisted. This is the single source for that question so a new loss
   * counter cannot be overlooked by a caller.
   */
  get hasLostEvents(): boolean {
    return (
      this.#disabled ||
      this.#failures > 0 ||
      this.#rejectedEvents > 0 ||
      this.#droppedSize > 0 ||
      this.#droppedQueue > 0
    );
  }

  #noteGap(kind: SinkGapKind, count: number): void {
    if (count <= 0 || this.#onGap === undefined || this.#notifyingGap) {
      return;
    }
    this.#pendingGaps.set(kind, (this.#pendingGaps.get(kind) ?? 0) + count);
    if (this.#writer === null && !this.#gapScheduled && !this.#disabled) {
      this.#gapScheduled = true;
      queueMicrotask(() => {
        this.#gapScheduled = false;
        if (this.#writer === null) this.flushGaps();
      });
    }
  }

  flushGaps(): void {
    if (this.#onGap === undefined || this.#notifyingGap || this.#pendingGaps.size === 0) {
      return;
    }
    this.#notifyingGap = true;
    try {
      for (const [gap, dropped] of this.#pendingGaps) {
        try {
          this.#onGap({ gap, dropped });
        } catch {}
      }
    } finally {
      this.#pendingGaps.clear();
      this.#notifyingGap = false;
    }
  }

  async #runWriter(): Promise<void> {
    try {
      while (!this.#disabled) {
        const line = this.#queue[0];
        if (line === undefined) {
          break;
        }
        try {
          await this.#writeBatch(line);
          const needed = this.#pendingGaps.size + (this.#reserveControls ? CONTROL_RESERVE : 0);
          if (
            this.#queue.length === 0 ||
            (this.#queue.length + needed <= this.#maxQueueEvents &&
              this.#queueBytes + needed * this.#maxEventBytes <= this.#maxQueueBytes)
          ) {
            this.flushGaps();
          }
        } catch (error) {
          this.#disable(error);
          break;
        }
      }
    } finally {
      this.#writer = null;
    }
  }

  #disable(error: unknown): void {
    if (this.#disabled) {
      return;
    }
    this.#disabled = true;
    this.#failures += 1;
    const gap: SinkGapKind = error instanceof SinkWriteError ? error.kind : "sink";
    const dropped = this.#queue.filter((line) => !line.isGap).length;
    this.#droppedQueue += this.#queue.length;
    this.#queue = [];
    this.#queueBytes = 0;
    this.#noteGap(gap, dropped);
    this.flushGaps();
    if (this.#finalizePromise === null) {
      void this.#finalizeActive().catch(() => {
        // Finalization is best-effort.
      });
    }
  }

  async #closeInternal(timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.#disable(new SinkWriteError("sink"));
          resolve();
        }, timeoutMs);
      });
      const drain = async (): Promise<void> => {
        await this.#writer;
        await this.#finalizeActive();
      };
      await Promise.race([drain(), timeout]);
    } catch (error) {
      this.#disable(error);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async #writeBatch(first: QueuedLine): Promise<void> {
    let active = this.#active;
    if (active === null) {
      await this.#openSegment();
      active = this.#active;
    } else if (
      active.bytes + first.buffer.length > this.#maxSegmentBytes &&
      active.bytes > active.headerBytes
    ) {
      await this.#rotate();
      active = this.#active;
    }
    if (active === null || this.#disabled) {
      throw new SinkWriteError("sink");
    }
    const remaining = this.#maxSegmentBytes - active.bytes;
    if (first.buffer.length > remaining) {
      this.#queue.shift();
      this.#queueBytes -= first.buffer.length;
      this.#droppedSize += 1;
      if (!first.isGap) this.#noteGap("size", 1);
      return;
    }

    const buffers = [first.buffer];
    let bytes = first.buffer.length;
    const limit = Math.min(remaining, MAX_BATCH_BYTES);
    for (let index = 1; index < MAX_BATCH_EVENTS; index += 1) {
      const next = this.#queue[index];
      if (next === undefined || bytes + next.buffer.length > limit) break;
      buffers.push(next.buffer);
      bytes += next.buffer.length;
    }
    const batch = buffers.length === 1 ? first.buffer : Buffer.concat(buffers, bytes);
    const written = await active.handle.write(batch);
    if (this.#disabled) return;
    let complete = 0;
    let committed = 0;
    for (const buffer of buffers) {
      if (committed + buffer.length > written) break;
      committed += buffer.length;
      complete += 1;
    }
    this.#queue.splice(0, complete);
    this.#queueBytes -= committed;
    this.#written += complete;
    if (written !== bytes) {
      throw new SinkWriteError("sink");
    }
    active.bytes += written;
    // Keep the active marker fresh so a long-running process is never mistaken
    // for an orphan by the retention-based admission pass.
    try {
      await this.#fs.utimes(active.markerPath, this.#now());
    } catch {
      // Marker freshness is advisory; failure must not drop the event.
    }
  }

  async #rotate(): Promise<void> {
    await this.#finalizeActive();
    if (this.#disabled) {
      throw new SinkWriteError("sink");
    }
    await this.#openSegment();
  }

  async #openSegment(): Promise<void> {
    await this.#admit();
    if (this.#disabled) {
      throw new SinkWriteError("sink");
    }
    try {
      await this.#fs.mkdir(this.#directory, { recursive: true, mode: 0o700 });
    } catch {
      throw new SinkWriteError("sink");
    }
    if (this.#disabled) {
      throw new SinkWriteError("sink");
    }

    for (let index = this.#nextIndex; index < this.#nextIndex + 64; index += 1) {
      const name = segmentName(this.#processId, index);
      const path = join(this.#directory, name);
      const markerPath = `${path}.active`;
      let marker: FileWriteHandle | null = null;
      let handle: FileWriteHandle | null = null;
      let createdPath: string | null = null;
      try {
        try {
          marker = await this.#fs.openExclusive(markerPath, 0o600);
        } catch (error) {
          if (errorCode(error) === "EEXIST") {
            continue;
          }
          throw error;
        }
        const markerLine = Buffer.from(
          `${JSON.stringify({
            processId: this.#processId,
            pid: process.pid,
            createdAt: new Date(this.#now()).toISOString(),
          })}\n`,
          "utf8",
        );
        const markerWritten = await marker.write(markerLine);
        if (markerWritten !== markerLine.length) {
          throw new SinkWriteError("sink");
        }
        await marker.close();
        marker = null;
        if (this.#disabled) {
          throw new SinkWriteError("sink");
        }

        try {
          handle = await this.#fs.openExclusive(path, 0o600);
          createdPath = path;
        } catch (error) {
          if (errorCode(error) === "EEXIST") {
            await unlinkQuietly(this.#fs, markerPath);
            continue;
          }
          throw error;
        }
        if (this.#disabled) {
          throw new SinkWriteError("sink");
        }

        if (process.platform !== "win32") {
          const info = await this.#fs.stat(path);
          if ((info.mode & 0o777) !== 0o600) {
            throw new SinkWriteError("sink");
          }
        }

        const header = {
          kind: SEGMENT_KIND,
          version: SEGMENT_HEADER_VERSION,
          processId: this.#processId,
          segment: index,
          createdAt: new Date(this.#now()).toISOString(),
        };
        const headerBuffer = Buffer.from(`${JSON.stringify(header)}\n`, "utf8");
        if (headerBuffer.length > MAX_HEADER_BYTES) {
          throw new SinkWriteError("sink");
        }
        if (headerBuffer.length > this.#maxSegmentBytes) {
          throw new SinkWriteError("size");
        }
        const headerWritten = await handle.write(headerBuffer);
        if (headerWritten !== headerBuffer.length) {
          throw new SinkWriteError("sink");
        }

        // Failure to capture reader authority never changes writer semantics.
        try {
          const identity = await handle.identity?.();
          if (!this.#disabled && identity !== undefined) {
            this.#readSegments.push({ index, identity });
            this.#readSegments = this.#readSegments.slice(-this.#maxSegments);
          }
        } catch {
          /* This segment remains unreadable through the local reader. */
        }
        if (this.#disabled) throw new SinkWriteError("sink");
        this.#nextIndex = index + 1;
        this.#segments += 1;
        this.#active = {
          path,
          markerPath,
          handle,
          bytes: headerBuffer.length,
          headerBytes: headerBuffer.length,
        };
        return;
      } catch (error) {
        await closeQuietly(handle);
        await closeQuietly(marker);
        if (createdPath !== null) {
          await unlinkQuietly(this.#fs, createdPath);
        }
        await unlinkQuietly(this.#fs, markerPath);
        throw error;
      }
    }
    throw new SinkWriteError("sink");
  }

  #finalizeActive(): Promise<void> {
    if (this.#finalizePromise !== null) {
      return this.#finalizePromise;
    }
    const active = this.#active;
    if (active === null) {
      return Promise.resolve();
    }
    this.#active = null;
    this.#finalizePromise = this.#doFinalizeActive(active).finally(() => {
      this.#finalizePromise = null;
    });
    return this.#finalizePromise;
  }

  async #doFinalizeActive(active: ActiveSegment): Promise<void> {
    try {
      const lastByte = await this.#fs.readLastByte(active.path);
      if (lastByte !== null && lastByte !== 0x0a) {
        this.#disable(new SinkWriteError("sink"));
      }
    } catch (error) {
      this.#disable(error);
    }
    try {
      await active.handle.sync();
    } catch (error) {
      this.#disable(error);
    }
    try {
      await active.handle.close();
    } catch (error) {
      this.#disable(error);
    }
    try {
      await this.#fs.unlink(active.markerPath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        this.#disable(error);
      }
    }
  }

  async #scanSegments(): Promise<ScannedSegment[]> {
    let names: readonly string[];
    try {
      names = await this.#fs.readdir(this.#directory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return [];
      }
      throw new SinkWriteError("sink");
    }

    const nameSet = new Set(names);
    const segments: ScannedSegment[] = [];
    for (const name of names) {
      const match = SEGMENT_NAME_PATTERN.exec(name);
      if (match === null) {
        continue;
      }
      const processId = match[1];
      const indexText = match[2];
      if (processId === undefined || indexText === undefined) {
        continue;
      }
      const index = Number(indexText);
      const path = join(this.#directory, name);
      let firstLine: string | null;
      try {
        firstLine = await this.#fs.readFirstLine(path, MAX_HEADER_BYTES + 1);
      } catch (error) {
        if (errorCode(error) === "ENOENT") {
          continue;
        }
        throw new SinkWriteError("sink");
      }
      const header = parseSegmentHeader(firstLine);
      if (header === null || header.processId !== processId || header.segment !== index) {
        continue;
      }
      let info: FileStatInfo;
      try {
        info = await this.#fs.stat(path);
      } catch (error) {
        if (errorCode(error) === "ENOENT") {
          continue;
        }
        throw new SinkWriteError("sink");
      }
      if (!info.isFile()) {
        continue;
      }
      const markerPath = `${path}.active`;
      const hasMarker = nameSet.has(`${name}.active`);
      let markerOld = false;
      if (hasMarker) {
        try {
          const markerInfo = await this.#fs.stat(markerPath);
          markerOld = this.#now() - markerInfo.mtimeMs > this.#retentionMs;
        } catch (error) {
          if (errorCode(error) !== "ENOENT") {
            throw new SinkWriteError("sink");
          }
        }
      }
      segments.push({
        name,
        path,
        markerPath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        processId,
        index,
        hasMarker,
        markerOld,
      });
    }
    return segments;
  }

  async #admit(): Promise<void> {
    const segments = await this.#scanSegments();
    const deleted = new Set<string>();
    const reclaimed = new Set<string>();
    const now = this.#now();
    // A marker means "a live owner may exist". Age alone must never make the
    // data file remtable: an aged marker is reclaimed (marker first), and only
    // a later admission pass may treat the now-markerless segment as deletable.
    for (const segment of segments) {
      if (!segment.hasMarker || !segment.markerOld) {
        continue;
      }
      await this.#reclaimOrphanMarker(segment);
      reclaimed.add(segment.name);
    }
    const deletable = (segment: ScannedSegment): boolean =>
      !segment.hasMarker && !reclaimed.has(segment.name);
    const expired = (segment: ScannedSegment): boolean => now - segment.mtimeMs > this.#retentionMs;
    const sizeOf = (segment: ScannedSegment): number =>
      deleted.has(segment.name) ? 0 : segment.size;

    for (const segment of segments) {
      if (!deletable(segment) || !expired(segment)) {
        continue;
      }
      await this.#deleteSegment(segment);
      deleted.add(segment.name);
    }

    const remaining = (): ScannedSegment[] =>
      segments.filter((segment) => !deleted.has(segment.name));

    const deleteOldest = async (
      candidates: ScannedSegment[],
      shouldDelete: () => boolean,
    ): Promise<void> => {
      const ordered = [...candidates].sort((left, right) => left.mtimeMs - right.mtimeMs);
      for (const segment of ordered) {
        if (!shouldDelete()) {
          break;
        }
        if (deleted.has(segment.name) || !deletable(segment)) {
          continue;
        }
        await this.#deleteSegment(segment);
        deleted.add(segment.name);
      }
    };

    const ownSegments = (): ScannedSegment[] =>
      remaining().filter((segment) => segment.processId === this.#processId);

    await deleteOldest(ownSegments(), () => ownSegments().length >= this.#maxSegments);

    const ownHardLimit = Math.min(
      this.#maxDirectoryBytes,
      this.#maxSegmentBytes * this.#maxSegments,
    );
    const ownBytes = (): number =>
      ownSegments().reduce((total, segment) => total + sizeOf(segment), 0);

    await deleteOldest(ownSegments(), () => ownBytes() + this.#maxSegmentBytes > ownHardLimit);
    if (ownBytes() + this.#maxSegmentBytes > ownHardLimit) {
      throw new SinkWriteError("size");
    }

    const totalBytes = (): number =>
      remaining().reduce((total, segment) => total + sizeOf(segment), 0);
    await deleteOldest(
      remaining().filter((segment) => deletable(segment)),
      () => totalBytes() + this.#maxSegmentBytes > this.#maxDirectoryBytes,
    );
    if (totalBytes() + this.#maxSegmentBytes > this.#maxDirectoryBytes) {
      throw new SinkWriteError("size");
    }
  }

  async #deleteSegment(segment: ScannedSegment): Promise<void> {
    try {
      await this.#fs.unlink(segment.path);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw new SinkWriteError("sink");
      }
    }
  }

  /**
   * Conservative orphan-marker reclamation. Re-checks the marker age before
   * unlinking so a refreshed marker is left alone; the data file is never
   * touched in the same admission pass.
   */
  async #reclaimOrphanMarker(segment: ScannedSegment): Promise<void> {
    try {
      const info = await this.#fs.stat(segment.markerPath);
      if (this.#now() - info.mtimeMs <= this.#retentionMs) {
        return;
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return;
      }
      throw new SinkWriteError("sink");
    }
    try {
      await this.#fs.unlink(segment.markerPath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw new SinkWriteError("sink");
      }
    }
  }
}
