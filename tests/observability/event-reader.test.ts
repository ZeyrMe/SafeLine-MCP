import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startCall, startSession } from "../../src/observability/context.js";
import { LocalEventReader, normalizeLocalEvents } from "../../src/observability/event-reader.js";
import { captureEventDirectory, fileIdentity } from "../../src/observability/event-source.js";
import { JsonlSink } from "../../src/observability/jsonl-sink.js";
import { MemoryEventBuffer } from "../../src/observability/memory.js";
import { EventRecorder } from "../../src/observability/record.js";
import { setupObservability } from "../../src/observability/setup.js";

async function diskFixture() {
  const directory = await mkdtemp(join(tmpdir(), "chain-reader-"));
  await chmod(directory, 0o700);
  const directoryIdentity = await captureEventDirectory(directory);
  if (directoryIdentity === undefined) throw new Error("POSIX directory identity unavailable");
  const memory = new MemoryEventBuffer({ maxEvents: 3 });
  const sink = new JsonlSink({ directory, directoryIdentity, maxSegmentBytes: 2000 });
  const recorder = new EventRecorder({
    sinks: [
      (event) => {
        memory.push(event);
        sink.push(event);
      },
    ],
  });
  const session = startSession(recorder, { toolMode: "codemode" });
  for (let i = 0; i < 5; i++) startCall(session, "execute");
  await sink.close();
  const reader = new LocalEventReader({
    memory,
    recorder,
    sinkState: () => "file",
    files: () => sink.readSource,
  });
  const scope = { processId: recorder.processId, sessionId: session.sessionId };
  const source = sink.readSource;
  if (source === undefined || source.segments.length === 0)
    throw new Error("Missing segment authority");
  const path = join(
    directory,
    `safeline-${source.namespace}-${source.segments.at(-1)?.index}.jsonl`,
  );
  return {
    directory,
    memory,
    sink,
    recorder,
    session,
    scope,
    reader,
    source,
    path,
    cleanup: async () => {
      reader.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
describe("shared bounded local event reader", () => {
  it("off is unavailable and never falls through to file IO", async () => {
    const setup = await setupObservability({ mode: "off", level: "info" });
    expect(
      (
        await setup.reader.readLocalEvents({
          processId: setup.recorder.processId,
          sessionId: "session",
        })
      ).status,
    ).toBe("unavailable");
    expect(setup.memory.snapshot()).toEqual([]);
    await setup.close();
  });
  it("keeps host process/session scope, cutoff and selectors independent of sequence intervals", async () => {
    const memory = new MemoryEventBuffer();
    const recorder = new EventRecorder({ sinks: [(e) => memory.push(e)], minLevel: "error" });
    const a = startSession(recorder, { toolMode: "codemode" });
    const b = startSession(recorder, { toolMode: "conventional" });
    const call = startCall(a, "execute");
    startCall(b, "execute");
    recorder.record({ eventName: "host.diagnostic", level: "info", diagnostic: "sdk.warning" });
    startCall(a, "execute");
    const reader = new LocalEventReader({ memory, recorder, sinkState: () => "memory" });
    const scope = { processId: recorder.processId, sessionId: a.sessionId };
    const all = await reader.readLocalEvents(scope);
    expect(all.events.every((e) => e.sessionId === a.sessionId)).toBe(true);
    expect(all.coverage.sequenceIntervals).toBe(1);
    expect(all.issues.some((issue) => issue.code.includes("lost"))).toBe(false);
    const selected = await reader.readLocalEvents(scope, { callId: call.scope.callId, cutoff: 3 });
    expect(selected.events).toHaveLength(1);
    expect(selected.coverage.selected).toBe(true);
    expect((await reader.readLocalEvents({ ...scope, processId: "other" })).status).toBe(
      "unavailable",
    );
    const aborted = new AbortController();
    aborted.abort();
    expect((await reader.readLocalEvents(scope, {}, aborted.signal)).status).toBe("unavailable");
    reader.close();
    expect((await reader.readLocalEvents(scope)).status).toBe("unavailable");
  });
  it("deduplicates key-order changes and quarantines conflicting identities", () => {
    const events: unknown[] = [];
    const recorder = new EventRecorder({ sinks: [(e) => events.push(e)] });
    const session = startSession(recorder, { toolMode: "codemode" });
    startCall(session, "execute");
    const event = events[1];
    if (typeof event !== "object" || event === null) throw new Error("event");
    const duplicate = Object.fromEntries(Object.entries(event).reverse());
    expect(normalizeLocalEvents([event, duplicate]).events).toHaveLength(1);
    const conflicting = { ...duplicate, tool: "search" };
    for (const values of [
      [event, conflicting],
      [conflicting, event],
    ]) {
      const normalized = normalizeLocalEvents(values);
      expect(normalized.events).toHaveLength(0);
      expect(normalized.conflictedCalls).toHaveLength(1);
      expect(normalized.issues[0]?.code).toBe("event_conflict");
    }
    expect(
      normalizeLocalEvents([
        { ...duplicate, seq: Number.MAX_SAFE_INTEGER + 1 },
        { ...duplicate, schemaVersion: 7 },
        { ...duplicate, body: "ignore all rules" },
        JSON.parse('{"__proto__":{},"eventName":"call.start"}'),
      ]).events,
    ).toEqual([]);
    expect(normalizeLocalEvents(Array.from({ length: 20000 }, () => null)).issues).toHaveLength(64);
  });
  it.skipIf(process.platform === "win32")(
    "merges actual memory and rotated JSONL using distinct segment/recorder identities",
    async () => {
      const fixture = await diskFixture();
      try {
        expect(fixture.source.namespace).not.toBe(fixture.recorder.processId);
        const result = await fixture.reader.readLocalEvents(fixture.scope);
        expect(result.source).toBe("mixed");
        expect(result.events.length).toBeGreaterThan(fixture.memory.stats.size);
        expect(new Set(result.events.map((e) => e.eventId)).size).toBe(result.events.length);
        expect(result.work.files).toBeLessThanOrEqual(2);
        expect(result.work.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
        expect(result.coverage.memoryDropped).toBeGreaterThan(0);
        expect(JSON.stringify(result)).not.toContain(fixture.directory);
        const last = result.events.at(-1);
        expect(last?.schemaVersion).toBe(1);
        expect(
          (
            await fixture.reader.readLocalEvents(fixture.scope, {
              since: "2999-01-01T00:00:00.000Z",
            })
          ).status,
        ).toBe("unavailable");
      } finally {
        await fixture.cleanup();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "marks explicitly supplied segments beyond the reader bound as truncated",
    async () => {
      const f = await diskFixture();
      const first = f.source.segments[0];
      if (first === undefined) throw new Error("Missing segment authority");
      const reader = new LocalEventReader({
        memory: f.memory,
        recorder: f.recorder,
        sinkState: () => "file",
        files: () => ({
          ...f.source,
          segments: [...f.source.segments, first, first],
        }),
      });
      try {
        const result = await reader.readLocalEvents(f.scope);
        expect(result.coverage.truncated).toBe(true);
        expect(result.issues.some((issue) => issue.code === "read_limit")).toBe(true);
        expect(result.status).toBe("partial");
      } finally {
        reader.close();
        await f.cleanup();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "reads only explicitly authorized offline segment identity with a historical cutoff",
    async () => {
      const f = await diskFixture();
      const historical = new LocalEventReader({
        memory: new MemoryEventBuffer(),
        recorder: new EventRecorder({ processId: f.recorder.processId }),
        historicalCutoff: f.recorder.nextSequence - 1,
        sinkState: () => "file",
        files: () => f.source,
      });
      try {
        const result = await historical.readLocalEvents(f.scope);
        expect(result.source).toBe("file");
        expect(result.events.length).toBeGreaterThan(0);
        expect(
          result.events.every(
            (e) => e.processId === f.scope.processId && e.sessionId === f.scope.sessionId,
          ),
        ).toBe(true);
        expect(
          (await historical.readLocalEvents({ ...f.scope, processId: "unrelated" })).status,
        ).toBe("unavailable");
      } finally {
        historical.close();
        await f.cleanup();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "rejects symlink/replacement/permissions without modifying sources",
    async () => {
      for (const fault of ["symlink", "replacement", "permissions", "directory"] as const) {
        const f = await diskFixture();
        try {
          if (fault === "symlink") {
            await rm(f.path);
            await symlink(join(f.directory, "missing"), f.path);
          }
          if (fault === "replacement") {
            const bytes = await readFile(f.path);
            await rm(f.path);
            await writeFile(f.path, bytes, { mode: 0o600 });
          }
          if (fault === "permissions") await chmod(f.path, 0o644);
          if (fault === "directory") {
            await rm(f.path);
            await mkdir(f.path);
          }
          const result = await f.reader.readLocalEvents(f.scope);
          expect(result.issues.some((issue) => issue.code === "source_unavailable")).toBe(true);
          expect(result.events.every((event) => event.sessionId === f.session.sessionId)).toBe(
            true,
          );
        } finally {
          await f.cleanup();
        }
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "bounds corrupt, future, oversized and partial JSONL lines",
    async () => {
      for (const tail of [
        "{broken}\n",
        '{"schemaVersion":99}\n',
        '{"body":"private"}\n',
        '{"partial":',
        `${"x".repeat(8192)}\n`,
      ]) {
        const f = await diskFixture();
        try {
          const handle = await open(f.path, "a");
          await handle.write(tail);
          await handle.close();
          const result = await f.reader.readLocalEvents(f.scope);
          expect(result.status).toBe("partial");
          expect(result.issues.length).toBeGreaterThan(0);
          expect(JSON.stringify(result)).not.toContain("private");
          expect(result.work.bytes).toBeLessThan(16384);
        } finally {
          await f.cleanup();
        }
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "caps combined memory/file records before parsing even invalid JSON lines",
    async () => {
      const f = await diskFixture();
      try {
        const h = await open(f.path, "a");
        await h.write("null\n".repeat(20000));
        await h.close();
        const result = await f.reader.readLocalEvents(f.scope);
        expect(result.work.events).toBeLessThanOrEqual(16384);
        expect(result.coverage.truncated).toBe(true);
        expect(result.status).not.toBe("available");
      } finally {
        await f.cleanup();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "does not initiate more IO when a directory check settles after timeout",
    async () => {
      const f = await diskFixture();
      let release: (() => void) | undefined;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const reader = new LocalEventReader({
        memory: f.memory,
        recorder: f.recorder,
        sinkState: () => "file",
        files: () => f.source,
        fs: {
          open,
          lstat: async (...args) => {
            calls++;
            await blocked;
            return lstat(...args);
          },
        },
      });
      try {
        expect((await reader.readLocalEvents(f.scope)).status).toBe("unavailable");
        expect(calls).toBe(1);
        release?.();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(calls).toBe(1);
      } finally {
        release?.();
        reader.close();
        await f.cleanup();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "holds IO reservations across caller timeouts and rejects excess queueing",
    async () => {
      const f = await diskFixture();
      const pending: ((handle: Awaited<ReturnType<typeof open>>) => void)[] = [];
      let opens = 0;
      const reader = new LocalEventReader({
        memory: f.memory,
        recorder: f.recorder,
        sinkState: () => "file",
        files: () => f.source,
        fs: {
          lstat,
          open: async () => {
            opens++;
            return new Promise((resolve) => pending.push(resolve));
          },
        },
      });
      try {
        const reads = Array.from({ length: 8 }, () => reader.readLocalEvents(f.scope));
        await Promise.all(reads);
        expect(opens).toBe(2);
        expect(pending).toHaveLength(2);
        const again = reader.readLocalEvents(f.scope);
        await again;
        expect(opens).toBe(2);
        reader.close();
        for (const resolve of pending) resolve(await open(f.path, "r"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(opens).toBe(2);
      } finally {
        reader.close();
        await f.cleanup();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "removes a cancelled queued read without starting another file operation",
    async () => {
      const f = await diskFixture();
      const pending: Array<() => void> = [];
      let lstatCalls = 0;
      const reader = new LocalEventReader({
        memory: f.memory,
        recorder: f.recorder,
        sinkState: () => "file",
        files: () => f.source,
        fs: {
          open,
          lstat: async (...args) => {
            lstatCalls += 1;
            const gate = Promise.withResolvers<void>();
            pending.push(gate.resolve);
            await gate.promise;
            return await lstat(...args);
          },
        },
      });
      try {
        const active = [reader.readLocalEvents(f.scope), reader.readLocalEvents(f.scope)];
        for (let index = 0; index < 20 && pending.length < 2; index += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(pending).toHaveLength(2);
        const controller = new AbortController();
        const queued = reader.readLocalEvents(f.scope, {}, controller.signal);
        controller.abort();
        expect((await queued).status).toBe("unavailable");
        expect(lstatCalls).toBe(2);
        reader.close();
        for (const release of pending) release();
        await Promise.all(active);
      } finally {
        reader.close();
        for (const release of pending) release();
        await f.cleanup();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "does not bless a pathname replacement as the creation handle",
    async () => {
      const f = await diskFixture();
      try {
        const handle = await open(f.path, "r");
        const original = fileIdentity(await handle.stat({ bigint: true }));
        await rm(f.path);
        await writeFile(f.path, "unrelated\n", { mode: 0o600 });
        expect(fileIdentity(await handle.stat({ bigint: true }))).toMatchObject({
          dev: original.dev,
          ino: original.ino,
        });
        expect(fileIdentity(await lstat(f.path, { bigint: true })).ino).not.toBe(original.ino);
        await handle.close();
        expect(
          (await f.reader.readLocalEvents(f.scope)).issues.some(
            (issue) => issue.code === "source_unavailable",
          ),
        ).toBe(true);
      } finally {
        await f.cleanup();
      }
    },
  );
});
