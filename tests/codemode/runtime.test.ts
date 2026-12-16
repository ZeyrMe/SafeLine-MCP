import net from "node:net";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { runExecuteSandbox, WorkerPool } from "../../src/codemode/sandbox.js";
import {
  DEFAULT_WAIT_BUDGET_MS,
  ExecutionRuntime,
  MAX_WAIT_MS,
} from "../../src/codemode/runtime.js";
import { localExecutionError } from "../../src/execution/results.js";
import { createSafeLineClient } from "../../src/transport/http-client.js";
import type { InstanceConfig } from "../../src/types/contracts.js";

function content(result: Awaited<ReturnType<typeof runExecuteSandbox>>): Record<string, unknown> {
  return result.structuredContent;
}

function summary(result: Awaited<ReturnType<typeof runExecuteSandbox>>): Record<string, unknown> {
  const value = content(result)["executionSummary"];
  expect(value).toBeTypeOf("object");
  return value as Record<string, unknown>;
}

function errorDetail(
  result: Awaited<ReturnType<typeof runExecuteSandbox>>,
): Record<string, unknown> {
  const error = content(result)["error"] as Record<string, unknown>;
  return error["detail"] as Record<string, unknown>;
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      expect(predicate()).toBe(true);
    },
    { interval: 5, timeout: 2_000 },
  );
}

describe("runtime waits and budgets", () => {
  it("sleeps with real host timers and a monotonically advancing guest clock", async () => {
    const started = performance.now();
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `
        const before = Date.now();
        const first = await runtime.sleep(45);
        const middle = Date.now();
        await runtime.sleep(0);
        return { first, elapsed: middle - before, types: [typeof setTimeout, typeof process, typeof fetch] };
      `,
      executeRequest: async () => ({ data: null }),
    });
    expect(result.isError).toBe(false);
    const value = content(result)["value"] as Record<string, unknown>;
    expect(value["elapsed"]).toBeGreaterThanOrEqual(40);
    expect(value["elapsed"]).toBeLessThan(1_000);
    expect(value["types"]).toEqual(["undefined", "undefined", "undefined"]);
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(summary(result)).toMatchObject({ requested: 0, waits: 2 });
  });

  it.each([NaN, Infinity, -1, 1.5, 2 ** 53, MAX_WAIT_MS + 1])(
    "rejects invalid sleep input %s",
    async (milliseconds) => {
      const result = await runExecuteSandbox({
        instanceName: "fixture",
        code: `try { await runtime.sleep(${JSON.stringify(milliseconds)}); } catch (error) { return error.detail; }`,
        executeRequest: async () => ({ data: null }),
      });
      expect(result.isError).toBe(false);
      expect(content(result)["value"]).toMatchObject({
        kind: "invalid_wait",
        source: "local",
        stage: "validation",
        dispatch: "not-dispatched",
      });
    },
  );

  it("rejects strings and missing values without coercion", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `return [await runtime.sleep("1").catch(e=>e.detail.kind), await runtime.sleep().catch(e=>e.detail.kind)];`,
      executeRequest: async () => ({ data: null }),
    });
    expect(content(result)["value"]).toEqual(["invalid_wait", "invalid_wait"]);
  });

  it("uses a read-only budget snapshot without charging API requests", async () => {
    const before = await runExecuteSandbox({
      instanceName: "fixture",
      code: `const before = await runtime.budget(); await runtime.sleep(20); const after = await runtime.budget(); return { before, after };`,
      executeRequest: async () => ({ data: null }),
    });
    const value = content(before)["value"] as {
      before: Record<string, number>;
      after: Record<string, number>;
    };
    expect(value.before).toMatchObject({
      remainingRequests: 50,
      remainingResponseBytes: 16 * 1024 * 1024,
      maxConcurrentRequests: 4,
      availableRequestSlots: 4,
      remainingWaitCalls: 100,
      remainingHostCalls: 255,
    });
    expect(value.after["remainingWaitMs"] ?? 0).toBeLessThan(value.before["remainingWaitMs"] ?? 0);
    expect(value.after["remainingTimeMs"] ?? 0).toBeLessThan(value.before["remainingTimeMs"] ?? 0);
    expect(value.after["remainingRequests"]).toBe(50);
  });

  it("reserves concurrent waits against the shared wait budget", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      waitBudgetMs: 80,
      code: `await Promise.all([runtime.sleep(50),runtime.sleep(50)]);`,
      executeRequest: async () => ({ data: null }),
    });
    expect(result.isError).toBe(true);
    expect(errorDetail(result)).toMatchObject({ kind: "wait_budget_exceeded", source: "budget" });
    expect(content(result)["termination"]).toMatchObject({ kind: "wait_budget_exceeded" });
    expect(summary(result)["requested"]).toBe(0);
  });

  it("charges real concurrent waits once without allowing reservation bypass", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      waitBudgetMs: 100,
      code: `
        const before = Date.now();
        await Promise.all([runtime.sleep(40), runtime.sleep(40)]);
        const elapsed = Date.now() - before;
        const budget = await runtime.budget();
        return { elapsed, budget };
      `,
      executeRequest: async () => ({ data: null }),
    });
    const value = content(result)["value"] as {
      elapsed: number;
      budget: Record<string, number>;
    };
    expect(result.isError).toBe(false);
    expect(value.elapsed).toBeGreaterThanOrEqual(35);
    expect(value.elapsed).toBeLessThan(1_000);
    expect(value.budget["remainingWaitMs"]).toBeLessThanOrEqual(60);
    expect(summary(result)).toMatchObject({ waits: 2, waitMsReserved: 0 });
  });

  it("keeps host calls bounded for a burst of zero waits", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `await Promise.all(Array.from({ length: 300 }, () => runtime.sleep(0)));`,
      executeRequest: async () => ({ data: null }),
    });
    expect(result.isError).toBe(true);
    expect(errorDetail(result)).toMatchObject({
      kind: /^(?:pending_call|wait_call)_limit_exceeded$/,
    });
  });

  it("reports script output and zero requests after an uncaught guest exception", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `text("partial"); throw new Error("untrusted failure");`,
      executeRequest: async () => ({ data: null }),
    });
    expect(result.isError).toBe(true);
    expect(content(result)["logs"]).toEqual(["partial"]);
    expect(summary(result)).toMatchObject({ requested: 0, notDispatched: 0, unsettled: 0 });
  });

  it("rejects waits beyond the execution deadline without resetting it", async () => {
    let now = 0;
    const wait = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });
    const runtime = new ExecutionRuntime({
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      now: () => now,
      wait,
    });
    try {
      // Worker startup and completed waits consume the same execution deadline.
      now += 1_000;
      await runtime.sleep(2_000);
      expect(runtime.budget().remainingTimeMs).toBe(2_000);
      await expect(runtime.sleep(3_000)).rejects.toMatchObject({
        detail: { kind: "wait_budget_exceeded", source: "budget" },
      });
      expect(wait).toHaveBeenCalledExactlyOnceWith(2_000, runtime.signal);
      expect(runtime.termination).toMatchObject({ kind: "wait_budget_exceeded" });
      expect(runtime.signal.aborted).toBe(true);
    } finally {
      runtime.close();
    }
  });

  it("reports a wait beyond the execution deadline through the sandbox", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      timeoutMs: 5_000,
      code: `await runtime.sleep(6_000);`,
      executeRequest: async () => ({ data: null }),
    });
    expect(result.isError).toBe(true);
    expect(errorDetail(result)).toMatchObject({ kind: "wait_budget_exceeded" });
    expect(content(result)["termination"]).toMatchObject({ kind: "wait_budget_exceeded" });
    expect(summary(result)).toMatchObject({ waits: 0, waitMsReserved: 0, waitMsCompleted: 0 });
  });

  it("applies the total deadline while waiting for a Worker reservation", async () => {
    const pool = new WorkerPool(1);
    const running = runExecuteSandbox({
      instanceName: "fixture",
      code: `while (true) {}`,
      timeoutMs: 120,
      workerPool: pool,
      executeRequest: async () => ({ data: null }),
    });
    const queued = runExecuteSandbox({
      instanceName: "fixture",
      code: `return 1;`,
      timeoutMs: 20,
      workerPool: pool,
      executeRequest: async () => ({ data: null }),
    });
    await waitUntil(() => pool.queuedCount === 1);
    const result = await queued;
    expect(result.isError).toBe(true);
    expect(errorDetail(result)).toMatchObject({
      kind: "timeout",
      source: "sandbox",
      dispatch: "unknown",
      outcome: "unknown",
    });
    expect(await running).toMatchObject({ isError: true });
    await waitUntil(() => pool.activeCount === 0);
    expect(pool.queuedCount).toBe(0);
  });

  it("cancels an in-flight wait and releases the worker without subsequent side effects", async () => {
    const pool = new WorkerPool(1);
    const controller = new AbortController();
    const sleep = vi.spyOn(ExecutionRuntime.prototype, "sleep");
    const request = vi.fn(async () => ({ data: null }));
    const running = runExecuteSandbox({
      instanceName: "fixture",
      code: `await runtime.sleep(30000); await safeline.request({method:"GET",path:"/after"});`,
      executeRequest: request,
      signal: controller.signal,
      workerPool: pool,
      waitBudgetMs: MAX_WAIT_MS,
    });
    try {
      await waitUntil(() => sleep.mock.calls.length === 1);
      controller.abort();
      const result = await running;
      expect(result.isError).toBe(true);
      expect(content(result)["termination"]).toMatchObject({ kind: "aborted" });
      expect(summary(result)).toMatchObject({ waits: 1, requested: 0 });
      await waitUntil(() => pool.activeCount === 0);
    } finally {
      controller.abort();
      await running;
      sleep.mockRestore();
    }
    expect(request).not.toHaveBeenCalled();
    const next = await runExecuteSandbox({
      instanceName: "fixture",
      code: "return 1;",
      executeRequest: request,
      workerPool: pool,
    });
    expect(content(next)["value"]).toBe(1);
  });

  it("terminates zero-wait floods under the bounded host-call budget", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `for (let index=0;index<300;index++) await runtime.sleep(0);`,
      executeRequest: async () => ({ data: null }),
    });
    expect(result.isError).toBe(true);
    expect(errorDetail(result)).toMatchObject({ kind: "wait_call_limit_exceeded" });
  });

  it("keeps the public wait sub-budget default", () => {
    expect(DEFAULT_WAIT_BUDGET_MS).toBe(15_000);
  });
});

describe("request scheduling and execution facts", () => {
  it("requires evidence of non-dispatch before recommending a write replay", () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
      const uncertain = localExecutionError("interrupted", "Interrupted", {
        method,
        outcome: "unknown",
      });
      expect(uncertain.detail).toMatchObject({ dispatch: "unknown", retry: { replay: "unknown" } });
      const rejected = localExecutionError("invalid", "Invalid", { method });
      expect(rejected.detail.retry.replay).toBe("safe");
    }
  });

  it("runs an eight-request Promise.all with four real HTTP slots in FIFO batches", async () => {
    const started: string[] = [];
    const active = new Set<string>();
    let peak = 0;
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `return await Promise.all(Array.from({length:8},(_,index)=>safeline.request({method:"GET",path:"/"+index})));`,
      executeRequest: async (request) => {
        const path = (request as { path: string }).path;
        started.push(path);
        active.add(path);
        peak = Math.max(peak, active.size);
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        active.delete(path);
        return { data: path, rawBytes: 1 };
      },
    });
    expect(result.isError).toBe(false);
    expect(started).toEqual(["/0", "/1", "/2", "/3", "/4", "/5", "/6", "/7"]);
    expect(peak).toBe(4);
    expect(summary(result)).toMatchObject({
      requested: 8,
      dispatched: 8,
      succeeded: 8,
      failed: 0,
      notDispatched: 0,
      unknown: 0,
      unsettled: 0,
    });
  });

  it("retains a completed sibling and distinguishes a local rejection", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `
        text("partial");
        await Promise.all([
          safeline.request({method:"GET",path:"/good"}),
          safeline.request({method:"GET",path:"/denied"}),
        ]);
      `,
      executeRequest: async (request) => {
        const path = (request as { path: string }).path;
        if (path === "/denied") {
          throw localExecutionError("permission_denied", "Denied", {
            source: "local",
            stage: "authorization",
          });
        }
        return { data: { ok: true }, rawBytes: 10 };
      },
    });
    expect(result.isError).toBe(true);
    expect(content(result)["logs"]).toEqual(["partial"]);
    expect(summary(result)).toMatchObject({
      requested: 2,
      dispatched: 1,
      succeeded: 1,
      failed: 1,
      notDispatched: 1,
      unknown: 0,
    });
  });

  it("accounts for each HTTP retry without changing logical request counts", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `await Promise.all([0, 1].map((i) => safeline.request({ method: "GET", path: "/" + i })));`,
      executeRequest: async (_request, _signal, _onBytes, onAttempt) => {
        onAttempt?.(1);
        onAttempt?.(2);
        return { data: null, rawBytes: 1 };
      },
    });
    expect(result.isError).toBe(false);
    expect(content(result)).toMatchObject({ requestCount: 2, httpAttempts: 4 });
    expect(summary(result)).toMatchObject({ requested: 2, dispatched: 2, succeeded: 2 });
  });

  it("bounds request admission while preserving queued execution order", async () => {
    const paths: string[] = [];
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `await Promise.all(Array.from({ length: 50 }, (_, i) => safeline.request({ method: "GET", path: "/" + i })));`,
      executeRequest: async (request) => {
        paths.push((request as { path: string }).path);
        return { data: null, rawBytes: 1 };
      },
    });
    expect(result.isError).toBe(false);
    expect(paths).toHaveLength(50);
    expect(summary(result)).toMatchObject({ requested: 50, succeeded: 50, unsettled: 0 });

    const exceeded = await runExecuteSandbox({
      instanceName: "fixture",
      code: `await Promise.all(Array.from({ length: 51 }, (_, i) => safeline.request({ method: "GET", path: "/" + i })));`,
      executeRequest: async () => ({ data: null }),
    });
    expect(exceeded.isError).toBe(true);
    expect(errorDetail(exceeded)).toMatchObject({ kind: "request_limit_exceeded" });
    expect(content(exceeded)["requestCount"]).toBe(50);
  });

  it("preserves an unknown dispatched write and never replays it", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `await safeline.request({method:"POST",path:"/write",body:{ok:true}});`,
      executeRequest: async () => {
        throw localExecutionError("timeout", "Write response timed out", {
          source: "transport",
          stage: "request",
          dispatch: "dispatched",
          outcome: "unknown",
        });
      },
    });
    expect(result.isError).toBe(true);
    expect(summary(result)).toMatchObject({ requested: 1, dispatched: 1, unknown: 1, failed: 0 });
    expect(errorDetail(result)).toMatchObject({ retry: { replay: "unknown" } });
  });

  it("does not classify uncertain dispatch as a confirmed failure", async () => {
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `await safeline.request({method:"POST",path:"/write"});`,
      executeRequest: async () => {
        throw localExecutionError("connection_failed", "Synthetic uncertain write", {
          source: "transport",
          stage: "request",
          dispatch: "unknown",
          outcome: "unknown",
        });
      },
    });
    expect(result.isError).toBe(true);
    expect(summary(result)).toMatchObject({
      requested: 1,
      dispatched: 0,
      unknownDispatch: 1,
      notDispatched: 0,
      failed: 0,
      unknown: 1,
    });
    expect(errorDetail(result)).toMatchObject({ retry: { replay: "unknown" } });
  });

  it("never marks a response-budget-aborted write safe to replay", async () => {
    let writes = 0;
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      maxCumulativeBytes: 1,
      code: `await safeline.request({method:"POST",path:"/write"});`,
      executeRequest: async (_request, _signal, onBytes, onAttempt) => {
        writes += 1;
        onAttempt?.(1);
        onBytes?.(2);
        return { data: null, rawBytes: 2 };
      },
    });
    expect(result.isError).toBe(true);
    expect(writes).toBe(1);
    expect(errorDetail(result)).toMatchObject({
      kind: "response_budget_exceeded",
      dispatch: "unknown",
      outcome: "unknown",
      retry: { replay: "unknown" },
    });
    expect(summary(result)).toMatchObject({ dispatched: 1, unknown: 1 });
  });

  it("keeps transport connection refusal not dispatched despite attempt callbacks", async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", resolve);
    });
    const address = probe.address();
    if (typeof address !== "object" || address === null) throw new Error("Missing port");
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const config: InstanceConfig = {
      name: "synthetic",
      url: `http://127.0.0.1:${address.port}/`,
      origin: `http://127.0.0.1:${address.port}`,
      tokenEnv: "SAFELINE_TOKEN",
      token: "synthetic",
      permission: "full",
      insecure: false,
    };
    const client = createSafeLineClient(config);
    try {
      const result = await runExecuteSandbox({
        instanceName: "fixture",
        code: `await safeline.request({method:"POST",path:"/write"});`,
        executeRequest: async (_request, signal, onBytes, onAttempt) => {
          const response = await client.request({
            method: "POST",
            path: "/write",
            signal,
            ...(onBytes === undefined ? {} : { onResponseBytes: onBytes }),
            ...(onAttempt === undefined ? {} : { onAttempt }),
          });
          return {
            data: response.data,
            rawBytes: response.rawBytes,
          };
        },
      });
      expect(result.isError).toBe(true);
      expect(errorDetail(result)).toMatchObject({ dispatch: "not-dispatched", outcome: "failure" });
      expect(summary(result)).toMatchObject({
        requested: 1,
        dispatched: 0,
        unknownDispatch: 0,
        notDispatched: 1,
        unknown: 0,
        failed: 1,
      });
    } finally {
      await client.close();
    }
  });

  it("preserves unknown dispatch after a real TLS handshake interruption", async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("Missing port");
    const config: InstanceConfig = {
      name: "synthetic",
      url: `https://127.0.0.1:${address.port}/`,
      origin: `https://127.0.0.1:${address.port}`,
      tokenEnv: "SAFELINE_TOKEN",
      token: "synthetic",
      permission: "full",
      insecure: true,
    };
    const client = createSafeLineClient(config);
    try {
      const result = await runExecuteSandbox({
        instanceName: "fixture",
        code: `await safeline.request({method:"POST",path:"/write"});`,
        executeRequest: async (_request, signal, onBytes, onAttempt) => {
          const response = await client.request({
            method: "POST",
            path: "/write",
            signal,
            ...(onBytes === undefined ? {} : { onResponseBytes: onBytes }),
            ...(onAttempt === undefined ? {} : { onAttempt }),
          });
          return {
            data: response.data,
            rawBytes: response.rawBytes,
          };
        },
      });
      expect(result.isError).toBe(true);
      expect(errorDetail(result)).toMatchObject({ dispatch: "unknown", outcome: "unknown" });
      expect(summary(result)).toMatchObject({
        requested: 1,
        dispatched: 0,
        unknownDispatch: 1,
        notDispatched: 0,
        unknown: 1,
        failed: 0,
      });
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("cancels queued requests without dispatching them", async () => {
    const controller = new AbortController();
    const admitted = vi.spyOn(ExecutionRuntime.prototype, "admitRequest");
    const request = vi.fn(
      async (
        _request: unknown,
        signal: AbortSignal,
        _onBytes?: (delta: number) => void,
        onAttempt?: (attempt: number) => void,
      ) => {
        onAttempt?.(1);
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
        return { data: null };
      },
    );
    const running = runExecuteSandbox({
      instanceName: "fixture",
      code: `await Promise.all(Array.from({length:8},(_,i)=>safeline.request({method:"GET",path:"/"+i})));`,
      executeRequest: request,
      signal: controller.signal,
    });
    try {
      // All eight host messages must be admitted before cancellation can test the queue.
      await waitUntil(() => admitted.mock.calls.length === 8 && request.mock.calls.length === 4);
      controller.abort();
      const result = await running;
      expect(result.isError).toBe(true);
      expect(request).toHaveBeenCalledTimes(4);
      expect(summary(result)).toMatchObject({
        requested: 8,
        dispatched: 0,
        unknownDispatch: 4,
        notDispatched: 4,
        unknown: 4,
        unsettled: 0,
      });
    } finally {
      controller.abort();
      await running;
      admitted.mockRestore();
    }
  });

  it("freezes facts at completion without charging late bytes", async () => {
    let release: (() => void) | undefined;
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      code: `safeline.request({method:"GET",path:"/unawaited"}); return "partial";`,
      executeRequest: async (_request, _signal, _onBytes, onAttempt) => {
        onAttempt?.(1);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { data: null, rawBytes: 20 };
      },
    });
    expect(result.isError).toBe(false);
    expect(content(result)["value"]).toBe("partial");
    expect(summary(result)).toMatchObject({
      requested: 1,
      dispatched: 0,
      unknownDispatch: 1,
      unsettled: 1,
    });
    release?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    expect(summary(result)["requested"]).toBe(1);
  });

  it("returns partial text and redacts the frozen summary on a large failure", async () => {
    const secret = "synthetic-runtime-secret";
    const result = await runExecuteSandbox({
      instanceName: "fixture",
      secrets: [secret],
      code: `
        text("partial-" + "${secret}");
        const large = await safeline.request({ method: "GET", path: "/large" });
        return { large };
      `,
      executeRequest: async () => ({ data: "x".repeat(50_000), rawBytes: 50_000 }),
    });
    expect(result.isError).toBe(false);
    expect(result.text).not.toContain(secret);
    expect(result.text).toContain("partial-[REDACTED]");
    expect(content(result)).toHaveProperty("truncated", true);
    expect(content(result)).toHaveProperty("executionSummary");
  });

  it("keeps multiple worker batches isolated and releases all workers", async () => {
    const pool = new WorkerPool(4);
    for (let batch = 0; batch < 3; batch += 1) {
      const results = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          runExecuteSandbox({
            instanceName: `fixture-${index}`,
            code: `const response = await safeline.request({ method: "GET", path: "/batch" }); return response.data;`,
            executeRequest: async () => ({ data: index, rawBytes: 1 }),
            workerPool: pool,
          }),
        ),
      );
      expect(results.map((result) => content(result)["value"])).toEqual([0, 1, 2, 3]);
    }
    await waitUntil(() => pool.activeCount === 0);
    expect(pool.queuedCount).toBe(0);
  });
});
