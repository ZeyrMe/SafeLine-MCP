import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { formatAndTruncateOutput } from "../dist/codemode/output.js";
import {
  endAttempt,
  endCall,
  endOperation,
  recordOutput,
  startAttempt,
  startCall,
  startOperation,
  startSession,
} from "../dist/observability/context.js";
import { JsonlSink } from "../dist/observability/jsonl-sink.js";
import { MemoryEventBuffer } from "../dist/observability/memory.js";
import { EventRecorder } from "../dist/observability/record.js";

const warmups = 10;
const samples = 40;
const baselineDirectory = process.argv[2];
const baseline =
  baselineDirectory === undefined
    ? undefined
    : await import(pathToFileURL(path.resolve(baselineDirectory, "codemode/output.js")).href);

function summarize(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return { medianMs: sorted[20], p95Ms: sorted[37] };
}

function measuredFormat(format, value) {
  const started = performance.now();
  const result = format({ instance: "fixture", mode: "execute", ok: true, value, logs: [] });
  const elapsed = performance.now() - started;
  assert.deepEqual(JSON.parse(result.text), result.structuredContent);
  assert.ok(!result.text.includes("benchmark-credential-7b30a69"));
  return elapsed;
}

const output = [];
for (const [name, value] of [
  ["small WAF result", { src: "203.0.113.42", domain: "attack.example.test", blocked: false }],
  [
    "1000 WAF rules",
    {
      rules: Array.from({ length: 1000 }, (_, id) => ({
        id,
        enabled: true,
        content: "rule ".repeat(50),
      })),
    },
  ],
  ["credential-shaped error", { message: "Authorization: Bearer benchmark-credential-7b30a69" }],
]) {
  const before = [];
  const after = [];
  for (let iteration = -warmups; iteration < samples; iteration += 1) {
    const formats = [
      [baseline?.formatAndTruncateOutput, before],
      [formatAndTruncateOutput, after],
    ];
    if (iteration % 2 === 0) formats.reverse();
    for (const [format, times] of formats) {
      if (format === undefined) continue;
      const elapsed = measuredFormat(format, value);
      if (iteration >= 0) times.push(elapsed);
    }
  }
  output.push({
    name,
    ...(baseline === undefined ? {} : { baseline: summarize(before) }),
    current: summarize(after),
  });
}

function recordCall(recorder, session) {
  const startedAtMs = performance.now();
  const { scope } = startCall(session, "execute");
  const operation = startOperation(scope, { method: "GET", operationKey: "GET /api/open/events" });
  const attempt = startAttempt(operation, 1);
  endAttempt(attempt, { dispatch: "dispatched", status: 200, responseBytes: 128 });
  endOperation(operation, {
    dispatch: "dispatched",
    outcome: "success",
    status: 200,
    responseBytes: 128,
    httpAttempts: 1,
  });
  recordOutput(scope, { truncated: false, dropped: false, outputBytes: 128 });
  endCall(scope, { tool: "execute", outcome: "success", isError: false, startedAtMs });
  assert.equal(recorder.stats.dropped, 0);
}

const diagnostics = [];
const directory = await mkdtemp(path.join(homedir(), ".safeline-benchmark-"));
try {
  for (const mode of ["off", "memory", "file"]) {
    const times = [];
    const flushTimes = [];
    const calls = mode === "file" ? 10 : 200;
    const memory = new MemoryEventBuffer();
    for (let iteration = -warmups; iteration < samples; iteration += 1) {
      const sink = mode === "file" ? new JsonlSink({ directory }) : undefined;
      const recorder = new EventRecorder({
        enabled: mode !== "off",
        sinks:
          mode === "off"
            ? []
            : [
                (event) => memory.push(event),
                ...(sink === undefined ? [] : [(event) => sink.push(event)]),
              ],
      });
      const session = startSession(recorder, { toolMode: "codemode" });
      const started = performance.now();
      for (let call = 0; call < calls; call += 1) recordCall(recorder, session);
      const elapsed = (performance.now() - started) / calls;
      const flushStarted = performance.now();
      await sink?.close();
      const flushMs = performance.now() - flushStarted;
      if (sink !== undefined) {
        assert.equal(sink.hasLostEvents, false);
        assert.equal(sink.stats.written, calls * 7 + 1);
      }
      if (iteration >= 0) {
        times.push(elapsed);
        flushTimes.push(flushMs);
      }
    }
    diagnostics.push({
      mode,
      callsPerSample: calls,
      hostPerCall: summarize(times),
      ...(mode === "file" ? { drainPerBatch: summarize(flushTimes) } : {}),
    });
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}

console.log(
  JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      warmups,
      samples,
      output,
      diagnostics,
    },
    null,
    2,
  ),
);
