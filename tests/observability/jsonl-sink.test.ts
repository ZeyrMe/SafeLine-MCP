import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RuntimeEvent, validateRuntimeEvent } from "../../src/observability/events.js";
import {
  createNodeFileSystemPort,
  type FileSystemPort,
  type FileWriteHandle,
  JsonlSink,
  type SinkGap,
} from "../../src/observability/jsonl-sink.js";
import { EventRecorder } from "../../src/observability/record.js";
import { setupObservability } from "../../src/observability/setup.js";

const directories: string[] = [];

async function scratchDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "safeline-jsonl-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function makeEvent(seq: number, padding = 0, processId = "proc"): RuntimeEvent {
  return {
    schemaVersion: 1,
    policyVersion: 1,
    eventId: `${processId}:${seq}`,
    processId,
    seq,
    timestamp: new Date(1_700_000_000_000 + seq).toISOString(),
    monotonicUs: seq,
    eventName: "call.start",
    level: "info",
    tool: "instances",
    ...(padding > 0 ? { sessionId: "x".repeat(padding) } : {}),
  };
}

function makeGapEvent(seq: number): RuntimeEvent {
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
    gap: "queue",
    dropped: 1,
  };
}

function codedError(code: string): Error {
  const error = new Error(code);
  (error as { code?: string }).code = code;
  return error;
}

describe("JsonlSink persistence health", () => {
  it("reports healthy until a write fails, then reports disabled", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    let failWrites = false;
    const faulting: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        const handle = await base.openExclusive(path, mode);
        return {
          async write(buffer) {
            if (failWrites) throw codedError("ENOSPC");
            return await handle.write(buffer);
          },
          close: () => handle.close(),
          sync: () => handle.sync(),
        };
      },
    };
    const sink = new JsonlSink({ directory, processId: "health", fs: faulting });
    expect(sink.disabled).toBe(false);
    expect(sink.failureCount).toBe(0);

    sink.push(makeEvent(1, 0, "health"));
    await vi.waitFor(() => expect(sink.stats.written).toBe(1));
    expect(sink.disabled).toBe(false);
    expect(sink.stats.written).toBe(1);

    failWrites = true;
    sink.push(makeEvent(2, 0, "health"));
    await vi.waitFor(() => expect(sink.disabled).toBe(true));
    // A failed write disables the sink for the rest of the process.
    expect(sink.disabled).toBe(true);
    expect(sink.failureCount).toBeGreaterThan(0);
    await sink.close(500);
  });

  it("counts oversized events as rejected so they cannot be assumed persisted", async () => {
    const directory = await scratchDirectory();
    const sink = new JsonlSink({
      directory,
      processId: "oversize",
      // A bare event is ~206 bytes; padded with a 500-char id it is ~721.
      maxEventBytes: 256,
    });
    sink.push(makeEvent(1, 0, "oversize"));
    sink.push(makeEvent(2, 500, "oversize"));
    await sink.close(2_000);
    expect(sink.stats.droppedSize).toBe(1);
    expect(sink.stats.written).toBe(1);
  });

  it("reports lost events for a queue overflow, and never before any loss", async () => {
    const directory = await scratchDirectory();
    // A stalled writer keeps every queued event in place, so the limit is hit
    // by count rather than by the writer draining entries first.
    let releaseWrites: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseWrites = resolve;
    });
    const base = createNodeFileSystemPort();
    const stalled: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        const handle = await base.openExclusive(path, mode);
        return {
          async write(buffer) {
            await gate;
            return await handle.write(buffer);
          },
          close: () => handle.close(),
          sync: () => handle.sync(),
        };
      },
    };
    const sink = new JsonlSink({
      directory,
      processId: "overflow",
      fs: stalled,
      maxQueueEvents: 2,
    });
    expect(sink.hasLostEvents).toBe(false);
    sink.push(makeEvent(1, 0, "overflow"));
    sink.push(makeEvent(2, 0, "overflow"));
    expect(sink.hasLostEvents).toBe(false);
    sink.push(makeEvent(3, 0, "overflow"));
    // The third event exceeds the queue limit and is dropped.
    expect(sink.stats.droppedQueue).toBe(1);
    expect(sink.hasLostEvents).toBe(true);
    releaseWrites();
    await sink.close(2_000);
    expect(sink.hasLostEvents).toBe(true);
  });
});

function segmentFiles(names: readonly string[]): string[] {
  return names.filter((name) => name.endsWith(".jsonl")).sort();
}

async function readJsonLines(path: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function headerLine(processId: string, segment: number): string {
  return `${JSON.stringify({
    kind: "safeline-mcp-observability",
    version: 1,
    processId,
    segment,
    createdAt: "2020-01-01T00:00:00.000Z",
  })}\n`;
}

describe("JsonlSink", () => {
  it("creates segments exclusively and never touches a pre-existing file", async () => {
    const directory = await scratchDirectory();
    const foreignPath = join(directory, "safeline-proc-0.jsonl");
    await writeFile(foreignPath, "foreign\n");

    const sink = new JsonlSink({ directory, processId: "proc" });
    sink.push(makeEvent(1));
    await sink.close();

    expect(await readFile(foreignPath, "utf8")).toBe("foreign\n");
    const files = segmentFiles(await readdir(directory));
    expect(files).toContain("safeline-proc-1.jsonl");
    const lines = await readJsonLines(join(directory, "safeline-proc-1.jsonl"));
    expect(lines).toHaveLength(2);
    expect(lines[0]?.["processId"]).toBe("proc");
    expect(lines[1]?.["seq"]).toBe(1);
    expect(sink.stats.segments).toBe(1);
  });

  it("bounds ordered batches by count and bytes with one writer and marker touch", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    let activeWrites = 0;
    let peakWrites = 0;
    const batches: Buffer[] = [];
    const touch = vi.fn(base.utimes);
    const faultingFileSystem: FileSystemPort = {
      ...base,
      utimes: touch,
      async openExclusive(path, mode) {
        const handle = await base.openExclusive(path, mode);
        return {
          async write(buffer) {
            if (buffer.includes("eventName")) batches.push(buffer);
            activeWrites += 1;
            peakWrites = Math.max(peakWrites, activeWrites);
            try {
              await new Promise((resolve) => setTimeout(resolve, 2));
              return await handle.write(buffer);
            } finally {
              activeWrites -= 1;
            }
          },
          close: handle.close.bind(handle),
          sync: handle.sync.bind(handle),
        };
      },
    };
    const sink = new JsonlSink({
      directory,
      processId: "writer",
      fs: faultingFileSystem,
    });
    const events = Array.from({ length: 160 }, (_, seq) => makeEvent(seq, seq < 128 ? 0 : 3000));
    for (const event of events) sink.push(event);
    await sink.close();
    expect(peakWrites).toBe(1);
    expect(batches).toHaveLength(4);
    expect(touch).toHaveBeenCalledTimes(batches.length);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(64 * 1024);
      expect(batch.at(-1)).toBe(0x0a);
      expect(batch.toString().trimEnd().split("\n").length).toBeLessThanOrEqual(64);
    }
    expect(sink.stats.written).toBe(events.length);
    const lines = await readJsonLines(join(directory, "safeline-writer-0.jsonl"));
    expect(lines.slice(1)).toEqual(events);
  });

  it("fills segments exactly and drops a line larger than an empty segment's payload", async () => {
    const directory = await scratchDirectory();
    const gaps: SinkGap[] = [];
    const lineBytes = Buffer.byteLength(`${JSON.stringify(makeEvent(1))}\n`);
    const maxSegmentBytes = Buffer.byteLength(headerLine("proc", 0)) + 2 * lineBytes;
    const sink = new JsonlSink({
      directory,
      processId: "proc",
      maxSegmentBytes,
      onGap: (gap) => gaps.push(gap),
    });
    sink.push(makeEvent(0, 600));
    for (let seq = 1; seq <= 4; seq += 1) sink.push(makeEvent(seq));
    await sink.close();
    expect(sink.stats).toMatchObject({ written: 4, droppedSize: 1, segments: 2 });
    expect(gaps).toEqual([{ gap: "size", dropped: 1 }]);
    const files = segmentFiles(await readdir(directory));
    for (const [index, file] of files.entries()) {
      const path = join(directory, file);
      expect((await stat(path)).size).toBe(maxSegmentBytes);
      const lines = await readJsonLines(path);
      expect(lines.slice(1).map((line) => line["seq"])).toEqual([index * 2 + 1, index * 2 + 2]);
    }
  });

  it("rotates at the segment cap while keeping at most two segments", async () => {
    const directory = await scratchDirectory();
    const sink = new JsonlSink({
      directory,
      processId: "rotate",
      maxSegmentBytes: 700,
      maxSegments: 2,
    });
    for (let seq = 0; seq < 10; seq += 1) {
      sink.push(makeEvent(seq, 120));
    }
    await sink.close();

    const files = segmentFiles(await readdir(directory));
    expect(files.length).toBe(2);
    expect(files).toEqual(["safeline-rotate-8.jsonl", "safeline-rotate-9.jsonl"]);
    const retained: unknown[] = [];
    for (const name of files) {
      const info = await stat(join(directory, name));
      expect(info.size).toBeLessThanOrEqual(700);
      const lines = await readJsonLines(join(directory, name));
      expect(lines[0]?.["kind"]).toBe("safeline-mcp-observability");
      expect(lines[0]?.["segment"]).toBe(Number(name.match(/-(\d+)\.jsonl$/)?.[1]));
      retained.push(...lines.slice(1).map((line) => line["seq"]));
    }
    expect(sink.stats.written).toBe(10);
    expect(retained).toEqual([8, 9]);
  });

  it("writes independent segment sets for two processes", async () => {
    const directory = await scratchDirectory();
    const first = new JsonlSink({ directory, processId: "first" });
    const second = new JsonlSink({ directory, processId: "second" });
    first.push(makeEvent(1, 0, "first"));
    second.push(makeEvent(2, 0, "second"));
    first.push(makeEvent(3, 0, "first"));
    second.push(makeEvent(4, 0, "second"));
    await Promise.all([first.close(), second.close()]);

    expect(segmentFiles(await readdir(directory))).toEqual([
      "safeline-first-0.jsonl",
      "safeline-second-0.jsonl",
    ]);
    const firstLines = await readJsonLines(join(directory, "safeline-first-0.jsonl"));
    const secondLines = await readJsonLines(join(directory, "safeline-second-0.jsonl"));
    expect(firstLines[0]?.["processId"]).toBe("first");
    expect(secondLines[0]?.["processId"]).toBe("second");
    expect(firstLines.slice(1).map((line) => line["seq"])).toEqual([1, 3]);
    expect(secondLines.slice(1).map((line) => line["seq"])).toEqual([2, 4]);
  });

  it("drops an oversized line whole and reports a size gap", async () => {
    const directory = await scratchDirectory();
    const gaps: SinkGap[] = [];
    const sink = new JsonlSink({
      directory,
      processId: "oversize",
      maxEventBytes: 256,
      onGap: (gap) => gaps.push(gap),
    });
    sink.push(makeEvent(1, 1000));
    await sink.close();

    expect(segmentFiles(await readdir(directory))).toEqual([]);
    expect(sink.stats.droppedSize).toBe(1);
    expect(gaps).toContainEqual({ gap: "size", dropped: 1 });
  });

  it("enforces the queue event-count limit", async () => {
    const directory = await scratchDirectory();
    const gaps: SinkGap[] = [];
    const sink = new JsonlSink({
      directory,
      processId: "queue-count",
      maxQueueEvents: 4,
      maxQueueBytes: 10 * 1024 * 1024,
      onGap: (gap) => gaps.push(gap),
    });
    for (let seq = 0; seq < 10; seq += 1) {
      sink.push(makeEvent(seq));
    }
    expect(sink.stats.queued).toBe(4);
    expect(sink.stats.droppedQueue).toBe(6);
    await sink.close();
    expect(gaps).toEqual([{ gap: "queue", dropped: 6 }]);
  });

  it("enforces the queue byte limit", async () => {
    const directory = await scratchDirectory();
    const gaps: SinkGap[] = [];
    const sink = new JsonlSink({
      directory,
      processId: "queue-bytes",
      maxQueueEvents: 100,
      maxQueueBytes: 700,
      onGap: (gap) => gaps.push(gap),
    });
    for (let seq = 0; seq < 10; seq += 1) {
      sink.push(makeEvent(seq, 120));
    }
    expect(sink.stats.droppedQueue).toBeGreaterThan(0);
    expect(sink.stats.queued).toBe(2);
    await sink.close();
    expect(gaps).toEqual([{ gap: "queue", dropped: 8 }]);
  });

  it("persists one validated burst summary before process.end on immediate shutdown", async () => {
    const directory = await mkdtemp(join(homedir(), ".safeline-jsonl-burst-"));
    directories.push(directory);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const setup = await setupObservability({ mode: "file", directory, level: "error" });
    try {
      for (let seq = 0; seq < 1200; seq += 1) {
        setup.recorder.record({ eventName: "call.start", tool: "instances" });
      }
      expect(setup.sinkState()).toBe("degraded");
      setup.recorder.record({
        eventName: "process.end",
        reason: "eof",
        sinkState: setup.sinkState(),
      });
      await setup.close();
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(stderr.mock.calls[0]?.[0]).toContain("(queue)");
      expect(stderr.mock.calls[0]?.[0]).not.toContain(directory);
      const files = segmentFiles(await readdir(directory));
      expect(files).toHaveLength(1);
      const lines = await readJsonLines(join(directory, files[0] ?? ""));
      const events = lines.slice(1).map((line) => validateRuntimeEvent(line));
      expect(events).not.toContain(null);
      expect(events).toHaveLength(1023);
      expect(events.slice(-2)).toMatchObject([
        { eventName: "sink.gap", seq: 1200, gap: "queue", dropped: 179 },
        { eventName: "process.end", seq: 1201, sinkState: "degraded" },
      ]);
      expect(setup.memory.snapshot().slice(-2)).toEqual(events.slice(-2));
    } finally {
      stderr.mockRestore();
      await setup.close();
    }
  });

  it("keeps both loss summaries and the terminal slot through repeated mixed overload", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    let writes = 0;
    const sink = new JsonlSink({
      directory,
      processId: "mixed",
      maxQueueEvents: 6,
      maxEventBytes: 360,
      onGap: (gap) => recorder.record({ eventName: "sink.gap", ...gap }),
      fs: {
        ...base,
        async openExclusive(path, mode) {
          const handle = await base.openExclusive(path, mode);
          return {
            ...handle,
            async write(buffer) {
              if (buffer.includes("eventName") && ++writes <= 2) {
                for (let index = 0; index < 4 - writes; index++) push();
                recorder.record({
                  eventName: "call.start",
                  tool: "execute",
                  callId: "a".repeat(128),
                });
                if (writes === 2) {
                  recorder.record({
                    eventName: "process.end",
                    reason: "eof",
                    sinkState: "degraded",
                  });
                }
              }
              return handle.write(buffer);
            },
          };
        },
      },
    });
    const recorder = new EventRecorder({
      sinks: [(event) => sink.push(event)],
      flushSinkGaps: () => sink.flushGaps(),
    });
    const push = () => recorder.record({ eventName: "call.start", tool: "execute" });
    try {
      push();
      await vi.waitFor(() => expect(writes).toBeGreaterThanOrEqual(2));
    } finally {
      await sink.close();
    }
    const lines = await readJsonLines(join(directory, "safeline-mixed-0.jsonl"));
    expect(lines.slice(-3)).toMatchObject([
      { eventName: "sink.gap", gap: "queue", dropped: 2 },
      { eventName: "sink.gap", gap: "size", dropped: 2 },
      { eventName: "process.end", seq: 10 },
    ]);
    expect(sink.stats).toMatchObject({ droppedQueue: 2, droppedSize: 2, written: 7 });
  });

  it("does not recurse when gap notices are routed back through the sink", async () => {
    const directory = await scratchDirectory();
    let sink: JsonlSink | null = null;
    let notices = 0;
    const gapSink = new JsonlSink({
      directory,
      processId: "gap-loop",
      maxQueueEvents: 1,
      maxQueueBytes: 10 * 1024 * 1024,
      onGap: () => {
        notices += 1;
        sink?.push(makeGapEvent(999));
      },
    });
    sink = gapSink;
    for (let seq = 0; seq < 6; seq += 1) {
      gapSink.push(makeEvent(seq));
    }
    await gapSink.close();
    expect(notices).toBe(1);
    expect(gapSink.stats).toMatchObject({ droppedQueue: 5, written: 2, rejectedEvents: 0 });
  });

  it("reports each loss kind on writer progress and recovers without waiting for close", async () => {
    const directory = await scratchDirectory();
    const gaps: SinkGap[] = [];
    const sink = new JsonlSink({
      directory,
      processId: "progress",
      maxQueueEvents: 2,
      maxEventBytes: 256,
      onGap: (gap) => {
        gaps.push(gap);
        sink.flushGaps();
        throw new Error("report failed");
      },
    });
    try {
      for (let seq = 0; seq < 8; seq += 1) sink.push(makeEvent(seq, seq >= 6 ? 500 : 0));
      await vi.waitFor(() => expect(gaps).toHaveLength(2));
      expect(gaps).toEqual([
        { gap: "queue", dropped: 4 },
        { gap: "size", dropped: 2 },
      ]);
      sink.push(makeEvent(8));
      await vi.waitFor(() => expect(sink.stats.written).toBe(3));
      expect(sink.disabled).toBe(false);
    } finally {
      await sink.close();
    }
    expect(gaps).toHaveLength(2);
  });

  it("ends a flush at the timeout and disables the sink", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    const slowFileSystem: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        const handle = await base.openExclusive(path, mode);
        return {
          async write(buffer) {
            if (buffer.includes("eventName")) {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            return await handle.write(buffer);
          },
          close: handle.close.bind(handle),
          sync: handle.sync.bind(handle),
        };
      },
    };
    const sink = new JsonlSink({
      directory,
      processId: "slow",
      fs: slowFileSystem,
    });
    sink.push(makeEvent(1));
    const started = Date.now();
    await sink.close(20);
    expect(Date.now() - started).toBeLessThan(200);
    expect(sink.disabled).toBe(true);
    expect(sink.stats.queued).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  it("disables on ENOSPC without retrying", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    let attempts = 0;
    const failing: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        if (path.endsWith(".jsonl")) {
          attempts += 1;
          throw codedError("ENOSPC");
        }
        return await base.openExclusive(path, mode);
      },
    };
    const sink = new JsonlSink({ directory, processId: "enospc", fs: failing });
    sink.push(makeEvent(1));
    sink.push(makeEvent(2));
    await sink.close();
    expect(sink.disabled).toBe(true);
    expect(sink.failureCount).toBe(1);
    expect(attempts).toBe(1);
    expect(sink.stats.queued).toBe(0);
  });

  it("disables on EACCES", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    const failing: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        if (path.endsWith(".jsonl")) {
          throw codedError("EACCES");
        }
        return await base.openExclusive(path, mode);
      },
    };
    const sink = new JsonlSink({ directory, processId: "eacces", fs: failing });
    sink.push(makeEvent(1));
    await sink.close();
    expect(sink.disabled).toBe(true);
    expect(sink.failureCount).toBe(1);
  });

  it("disables when rotation cannot open the next segment", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    let openedSegments = 0;
    const failing: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        if (path.endsWith(".jsonl")) {
          openedSegments += 1;
          if (openedSegments > 1) {
            throw codedError("EACCES");
          }
        }
        return await base.openExclusive(path, mode);
      },
    };
    const sink = new JsonlSink({
      directory,
      processId: "rotation-failure",
      maxSegmentBytes: 700,
      fs: failing,
    });
    for (let seq = 0; seq < 3; seq += 1) {
      sink.push(makeEvent(seq, 120));
    }
    await sink.close();
    expect(sink.disabled).toBe(true);
    expect(sink.failureCount).toBe(1);
    expect(openedSegments).toBe(2);
  });

  it("credits only complete lines on a short batch write and never replays the tail", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    const shortWriting: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        const handle = await base.openExclusive(path, mode);
        return {
          async write(buffer) {
            if (buffer.includes("eventName")) {
              const partial = buffer.subarray(0, Math.max(0, buffer.length - 1));
              return await handle.write(partial);
            }
            return await handle.write(buffer);
          },
          close: handle.close.bind(handle),
          sync: handle.sync.bind(handle),
        };
      },
    };
    const gaps: SinkGap[] = [];
    const sink = new JsonlSink({
      directory,
      processId: "short",
      fs: shortWriting,
      onGap: (gap) => gaps.push(gap),
    });
    sink.push(makeEvent(1));
    sink.push(makeEvent(2));
    sink.push(makeEvent(3));
    await sink.close();
    expect(sink.disabled).toBe(true);
    expect(sink.stats).toMatchObject({ written: 2, droppedQueue: 1, queued: 0 });
    expect(gaps).toEqual([{ gap: "sink", dropped: 1 }]);
    expect(sink.failureCount).toBeGreaterThanOrEqual(1);
    const files = segmentFiles(await readdir(directory));
    expect(files).toHaveLength(1);
    const name = files[0];
    if (name !== undefined) {
      const lastByte = (await readFile(join(directory, name))).at(-1);
      expect(lastByte).not.toBe(0x0a);
    }
  });

  it("disables when the segment tail fails read-back", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    const corrupting: FileSystemPort = {
      ...base,
      async readLastByte() {
        return 0x41;
      },
    };
    const sink = new JsonlSink({ directory, processId: "corrupt", fs: corrupting });
    sink.push(makeEvent(1));
    await sink.close();
    expect(sink.disabled).toBe(true);
    expect(sink.failureCount).toBe(1);
  });

  it("deletes expired owned-format segments with a valid header", async () => {
    const directory = await scratchDirectory();
    const oldPath = join(directory, "safeline-old-0.jsonl");
    await writeFile(oldPath, `${headerLine("old", 0)}${JSON.stringify(makeEvent(1))}\n`);
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(oldPath, oldTime, oldTime);

    const sink = new JsonlSink({
      directory,
      processId: "fresh",
      retentionMs: 1000,
      fs: createNodeFileSystemPort(),
    });
    sink.push(makeEvent(1));
    await sink.close();
    const files = segmentFiles(await readdir(directory));
    expect(files).not.toContain("safeline-old-0.jsonl");
    expect(files).toContain("safeline-fresh-0.jsonl");
  });

  it("never deletes foreign files, unclassified files or a live active segment", async () => {
    const directory = await scratchDirectory();
    const notes = join(directory, "notes.txt");
    const unclassified = join(directory, "safeline-ghost-0.jsonl");
    const live = join(directory, "safeline-live-9.jsonl");
    await writeFile(notes, "keep me");
    await writeFile(unclassified, "not a header\n");
    await writeFile(live, `${headerLine("live", 9)}${JSON.stringify(makeEvent(1))}\n`);
    await writeFile(`${live}.active`, '{"pid":1}\n');
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    for (const path of [notes, unclassified, live]) {
      await utimes(path, oldTime, oldTime);
    }

    const sink = new JsonlSink({
      directory,
      processId: "keeper",
      retentionMs: 1000,
    });
    sink.push(makeEvent(1));
    await sink.close();

    const names = await readdir(directory);
    expect(names).toContain("notes.txt");
    expect(names).toContain("safeline-ghost-0.jsonl");
    expect(names).toContain("safeline-live-9.jsonl");
    expect(names).toContain("safeline-live-9.jsonl.active");
  });

  it("keeps a long-running process's segment under directory pressure despite an aged marker", async () => {
    const directory = await scratchDirectory();
    const live = join(directory, "safeline-longrun-0.jsonl");
    await writeFile(live, `${headerLine("longrun", 0)}${JSON.stringify(makeEvent(1))}\n`);
    const marker = `${live}.active`;
    await writeFile(marker, '{"pid":1}\n');
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(live, oldTime, oldTime);
    await utimes(marker, oldTime, oldTime);

    const sink = new JsonlSink({
      directory,
      processId: "pressure",
      retentionMs: 1000,
      maxSegmentBytes: 1024,
      maxDirectoryBytes: 1200,
      maxSegments: 1000,
    });
    sink.push(makeEvent(2));
    await sink.close();

    expect(sink.disabled).toBe(true);
    expect(sink.failureCount).toBeGreaterThanOrEqual(1);
    const names = await readdir(directory);
    expect(names).toContain("safeline-longrun-0.jsonl");
    expect(segmentFiles(names)).toEqual(["safeline-longrun-0.jsonl"]);
  });

  it("reclaims an aged orphan marker in two admission passes", async () => {
    const directory = await scratchDirectory();
    const orphan = join(directory, "safeline-orphan-0.jsonl");
    await writeFile(orphan, `${headerLine("orphan", 0)}${JSON.stringify(makeEvent(1))}\n`);
    const marker = `${orphan}.active`;
    await writeFile(marker, '{"pid":1}\n');
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(orphan, oldTime, oldTime);
    await utimes(marker, oldTime, oldTime);

    const first = new JsonlSink({ directory, processId: "first", retentionMs: 1000 });
    first.push(makeEvent(2));
    await first.close();

    let names = await readdir(directory);
    expect(names).toContain("safeline-orphan-0.jsonl");
    expect(names).not.toContain("safeline-orphan-0.jsonl.active");

    const second = new JsonlSink({ directory, processId: "second", retentionMs: 1000 });
    second.push(makeEvent(3));
    await second.close();

    names = await readdir(directory);
    expect(names).not.toContain("safeline-orphan-0.jsonl");
    expect(segmentFiles(names)).toEqual(["safeline-first-0.jsonl", "safeline-second-0.jsonl"]);
  });

  it("fails closed without deleting when the directory is full of marked segments", async () => {
    const directory = await scratchDirectory();
    const marked = [
      join(directory, "safeline-alpha-0.jsonl"),
      join(directory, "safeline-beta-0.jsonl"),
    ];
    for (const [index, path] of marked.entries()) {
      const owner = index === 0 ? "alpha" : "beta";
      await writeFile(path, `${headerLine(owner, 0)}${JSON.stringify(makeEvent(1))}\n`);
      await writeFile(`${path}.active`, '{"pid":1}\n');
    }

    const sink = new JsonlSink({
      directory,
      processId: "blocked",
      maxSegmentBytes: 1024,
      maxDirectoryBytes: 1200,
      maxSegments: 1000,
    });
    sink.push(makeEvent(2));
    await sink.close();

    expect(sink.disabled).toBe(true);
    expect(sink.failureCount).toBeGreaterThanOrEqual(1);
    const names = await readdir(directory);
    for (const name of [
      "safeline-alpha-0.jsonl",
      "safeline-alpha-0.jsonl.active",
      "safeline-beta-0.jsonl",
      "safeline-beta-0.jsonl.active",
    ]) {
      expect(names).toContain(name);
    }
    expect(segmentFiles(names)).toEqual(["safeline-alpha-0.jsonl", "safeline-beta-0.jsonl"]);
  });

  it("treats close() as idempotent", async () => {
    const directory = await scratchDirectory();
    const sink = new JsonlSink({ directory, processId: "idempotent" });
    sink.push(makeEvent(1));
    const first = sink.close();
    const second = sink.close();
    expect(second).toBe(first);
    await first;
    expect(segmentFiles(await readdir(directory))).toHaveLength(1);
  });

  it("leaves no unhandled rejections or extra timers after close", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    const baselineTimers = process
      .getActiveResourcesInfo()
      .filter((resource) => resource === "Timeout").length;
    try {
      const directory = await scratchDirectory();
      const base = createNodeFileSystemPort();
      const slowFileSystem: FileSystemPort = {
        ...base,
        async openExclusive(path, mode) {
          const handle = await base.openExclusive(path, mode);
          return {
            async write(buffer) {
              if (buffer.includes("eventName")) {
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              return await handle.write(buffer);
            },
            close: handle.close.bind(handle),
            sync: handle.sync.bind(handle),
          } satisfies FileWriteHandle;
        },
      };
      const sink = new JsonlSink({
        directory,
        processId: "cleanup",
        fs: slowFileSystem,
      });
      sink.push(makeEvent(1));
      await sink.close(5);
      await new Promise((resolve) => setTimeout(resolve, 120));
      const afterTimers = process
        .getActiveResourcesInfo()
        .filter((resource) => resource === "Timeout").length;
      expect(afterTimers).toBeLessThanOrEqual(baselineTimers);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("refreshes the active marker so a live long-running segment is never reclaimed", async () => {
    const directory = await scratchDirectory();
    const owner = new JsonlSink({ directory, processId: "live", retentionMs: 1_000 });
    owner.push(makeEvent(1, 0, "live"));
    // Wait until the owner's segment is on disk, then age its files past retention.
    for (let index = 0; index < 200 && owner.stats.written === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const files = await readdir(directory);
    const segment = files.find((name) => name.endsWith(".jsonl"));
    expect(segment).toBeDefined();
    const past = new Date(Date.now() - 60_000);
    await utimes(join(directory, segment ?? ""), past, past);
    await utimes(join(directory, `${segment ?? ""}.active`), past, past);
    // The owner keeps writing, which must refresh its marker.
    owner.push(makeEvent(2, 0, "live"));
    for (let index = 0; index < 200 && owner.stats.written < 2; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const other = new JsonlSink({ directory, processId: "other", retentionMs: 1_000 });
    other.push(makeEvent(1, 0, "other"));
    await other.close();
    const after = await readdir(directory);
    expect(after).toContain(segment);
    await owner.close();
  });

  it("bounds finalization when the file system sync never returns", async () => {
    const directory = await scratchDirectory();
    const base = createNodeFileSystemPort();
    let releaseSync: (() => void) | undefined;
    const stuckFileSystem: FileSystemPort = {
      ...base,
      async openExclusive(path, mode) {
        const handle = await base.openExclusive(path, mode);
        return {
          write: handle.write.bind(handle),
          close: handle.close.bind(handle),
          async sync() {
            await new Promise<void>((resolve) => {
              releaseSync = resolve;
            });
            await handle.sync();
          },
        } satisfies FileWriteHandle;
      },
    };
    const sink = new JsonlSink({ directory, processId: "stuck", fs: stuckFileSystem });
    sink.push(makeEvent(1, 0, "stuck"));
    await sink.close(20);
    expect(sink.disabled).toBe(true);
    releaseSync?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});
