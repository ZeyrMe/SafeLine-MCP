import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  endCall,
  recordProcessEnd,
  recordProcessStart,
  startCall,
  startSession,
} from "../../src/observability/context.js";
import type { RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder, type Sink } from "../../src/observability/record.js";
import { setupObservability } from "../../src/observability/setup.js";

const SCRATCH_ROOT = join(tmpdir(), "..", "safeline-mcp-obs-scratch");

/**
 * The log directory resolver refuses system temp, cwd and npm-cache locations,
 * so these tests need a private 0700 directory outside of `os.tmpdir()`.
 */
async function scratchHome(label: string): Promise<{
  readonly home: string;
  readonly cleanup: () => Promise<void>;
}> {
  await mkdir(SCRATCH_ROOT, { recursive: true, mode: 0o700 });
  const home = await mkdtemp(join(SCRATCH_ROOT, `${label}-`));
  await mkdir(home, { recursive: true, mode: 0o700 });
  return {
    home,
    // A sink may still be draining when a test ends. Give it a moment to
    // release its files before removing the directory.
    cleanup: async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          await rm(home, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      await rm(home, { recursive: true, force: true });
    },
  };
}

const PROCESS_START = {
  appVersion: "1.1.1",
  nodeMajor: 24,
  platform: "test",
  arch: "test",
  toolMode: "codemode",
  instanceCount: 1,
  sdkVersion: "2.5.0",
} as const;

function collector(): {
  readonly sink: Sink;
  readonly events: () => RuntimeEvent[];
} {
  const events: RuntimeEvent[] = [];
  return { sink: (event) => void events.push(event), events: () => [...events] };
}

describe("session causal parent", () => {
  it("parents session.negotiated to process.start", () => {
    const collected = collector();
    const recorder = new EventRecorder({ sinks: [collected.sink] });
    const processStartEventId = recordProcessStart(recorder, PROCESS_START);
    expect(processStartEventId).toBeDefined();
    startSession(recorder, {
      toolMode: "codemode",
      ...(processStartEventId === undefined ? {} : { processStartEventId }),
    });
    const session = collected.events().find((event) => event.eventName === "session.negotiated");
    expect(session?.parentId).toBe(processStartEventId);
  });

  it("keeps the documented chain process.start -> session -> call.start", () => {
    const collected = collector();
    const recorder = new EventRecorder({ sinks: [collected.sink] });
    const processStartEventId = recordProcessStart(recorder, PROCESS_START);
    const session = startSession(recorder, {
      toolMode: "conventional",
      ...(processStartEventId === undefined ? {} : { processStartEventId }),
    });
    const call = startCall(session, "instances");
    endCall(call.scope, {
      tool: "instances",
      outcome: "success",
      isError: false,
      startedAtMs: performance.now(),
    });
    const events = collected.events();
    const processStart = events.find((event) => event.eventName === "process.start");
    const negotiated = events.find((event) => event.eventName === "session.negotiated");
    const callStart = events.find((event) => event.eventName === "call.start");
    const callEnd = events.find((event) => event.eventName === "call.end");
    expect(negotiated?.parentId).toBe(processStart?.eventId);
    expect(callStart?.parentId).toBe(negotiated?.eventId);
    expect(callEnd?.parentId).toBe(callStart?.eventId);
  });

  it("omits the parent when no process.start id is supplied", () => {
    const collected = collector();
    const recorder = new EventRecorder({ sinks: [collected.sink] });
    startSession(recorder, { toolMode: "codemode" });
    const session = collected.events().find((event) => event.eventName === "session.negotiated");
    expect(session?.parentId).toBeUndefined();
  });
});

describe("process.end sink state", () => {
  it("reports the persistence state at the time of recording", () => {
    const collected = collector();
    const recorder = new EventRecorder({ sinks: [collected.sink] });
    recordProcessEnd(recorder, { reason: "eof", sinkState: "degraded" });
    expect(collected.events()).toMatchObject([{ eventName: "process.end", sinkState: "degraded" }]);
  });

  it("reports off when optional retention is disabled", async () => {
    const setup = await setupObservability({ mode: "off", level: "info" });
    expect(setup.sinkState()).toBe("off");
    await setup.close();
  });

  it("reports memory when no persistence is configured", async () => {
    const setup = await setupObservability({ mode: "memory", level: "info" });
    expect(setup.sinkState()).toBe("memory");
    await setup.close();
  });

  it("reports file while the JSONL sink is healthy", async () => {
    const scratch = await scratchHome("obs-sink-state");
    const directory = join(scratch.home, "logs");
    try {
      const setup = await setupObservability({
        mode: "file",
        level: "info",
        directory,
      });
      try {
        expect(setup.sinkState()).toBe("file");
        setup.recorder.record({
          eventName: "process.start",
          appVersion: "1.1.1",
          nodeMajor: 24,
          platform: "test",
          arch: "test",
          toolMode: "codemode",
          instanceCount: 1,
          sdkVersion: "2.5.0",
        });
        expect(setup.sinkState()).toBe("file");
      } finally {
        await setup.close();
      }
    } finally {
      await scratch.cleanup();
    }
  });

  it("falls back to memory, not a degraded file sink, when the directory is unusable", async () => {
    const scratch = await scratchHome("obs-sink-unusable");
    // A regular file cannot be used as a log directory.
    const notADirectory = join(scratch.home, "not-a-directory");
    await writeFile(notADirectory, "occupied", "utf8");
    try {
      const setup = await setupObservability({
        mode: "file",
        level: "info",
        directory: notADirectory,
      });
      try {
        // The sink was never created, so nothing has been lost: this is memory.
        expect(setup.sinkState()).toBe("memory");
      } finally {
        await setup.close();
      }
    } finally {
      await scratch.cleanup();
    }
  });

  it("reports degraded after the write queue overflows", async () => {
    const scratch = await scratchHome("obs-sink-queue");
    const directory = join(scratch.home, "logs");
    try {
      const setup = await setupObservability({ mode: "file", level: "info", directory });
      try {
        expect(setup.sinkState()).toBe("file");
        // The queue holds at most 256 events and drains asynchronously.
        // Recording more than that in one tick drops the surplus.
        const recordedBefore = setup.memory.stats.size;
        for (let index = 0; index < 300; index += 1) {
          setup.recorder.record({ eventName: "process.end", reason: "eof", sinkState: "file" });
        }
        // Every event still reached the in-memory buffer; only persistence lost
        // some. The sink's own gap notices are extra events, so count by name.
        const names = setup.memory
          .snapshot()
          .slice(recordedBefore)
          .map((event) => event.eventName);
        expect(setup.sinkState()).toBe("degraded");
        expect(names.filter((name) => name === "process.end")).toHaveLength(300);
        // The overflow is reported as a gap rather than passing silently.
        expect(names.filter((name) => name === "sink.gap").length).toBeGreaterThan(0);
      } finally {
        await setup.close();
      }
    } finally {
      await scratch.cleanup();
    }
  });
});
