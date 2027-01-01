import { CodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { describe, expect, it, vi } from "vitest";
import type { FormattedOutput } from "../../src/codemode/output.js";
import { DEFAULT_OUTPUT_MAX_CHARS } from "../../src/codemode/output.js";
import {
  getExecuteDeclarations,
  getSearchDeclarations,
  MAX_CODE_BYTES,
  runExecuteSandbox,
  runSearchSandbox,
  WorkerPool,
} from "../../src/codemode/sandbox.js";
import { localExecutionError } from "../../src/execution/results.js";
import { buildOpenApiIndex } from "../../src/openapi/converter.js";
import { ResourceStore } from "../../src/resources/store.js";
import { RequestGuardError, validateAndPrepareRequest } from "../../src/security/request-guard.js";
import { resolveWhitelistTier } from "../../src/security/whitelist.js";
import type {
  ApiCatalog,
  ApiOperation,
  SanitizedSchemaDocument,
} from "../../src/types/contracts.js";

const schemaDocument: SanitizedSchemaDocument = {
  instance: "prod",
  permission: "readonly",
  totalOperations: 3,
  operations: [
    {
      method: "GET",
      path: "/api/status",
      summary: "Instance status",
      tags: ["system"],
      category: "system",
      tier: "readonly",
      parameters: [],
      requestBodyRequired: false,
    },
    {
      method: "GET",
      path: "/api/events",
      summary: "List events",
      tags: ["events"],
      category: "events",
      tier: "readonly",
      parameters: [],
      requestBodyRequired: false,
    },
    {
      method: "POST",
      path: "/api/events",
      summary: "Create event",
      tags: ["events"],
      category: "events",
      tier: "full",
      parameters: [],
      requestBodyRequired: true,
    },
  ],
};

function contentOf(result: FormattedOutput): Record<string, unknown> {
  return result.structuredContent;
}

function errorOf(result: FormattedOutput): Record<string, unknown> {
  const error = contentOf(result)["error"];
  return typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
}

function errorKind(result: FormattedOutput): string | undefined {
  const kind = errorOf(result)["kind"];
  return typeof kind === "string" ? kind : undefined;
}

function errorMessage(result: FormattedOutput): string {
  const message = errorOf(result)["message"];
  return typeof message === "string" ? message : "";
}

async function waitForActiveCount(
  pool: WorkerPool,
  expected: number,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pool.activeCount === expected) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  expect(pool.activeCount).toBe(expected);
}

describe("search sandbox", () => {
  it("preserves credential-named schema definitions but redacts annotation values", async () => {
    const operation = schemaDocument.operations[0];
    if (operation === undefined) throw new Error("Missing operation fixture");
    const properties = { password: { type: "string" }, token: false, cookie: true };
    const result = await runSearchSandbox({
      instanceName: "prod",
      operation: () => ({
        ...operation,
        responseSchema: {
          properties,
          examples: [{ properties: { token: "annotation-canary" } }],
        },
      }),
      code: 'return (await safeline.operation("GET", "/api/status")).responseSchema;',
    });
    expect(result.isError).toBe(false);
    expect(contentOf(result)["value"]).toEqual({
      properties,
      examples: [{ properties: { token: "[REDACTED]" } }],
    });
  });

  it("exposes catalog, operation, and schema globals without request access", async () => {
    const result = await runSearchSandbox({
      instanceName: schemaDocument.instance,
      schemaDocument,
      code: `
        const catalog = await safeline.catalog({ method: "get", limit: 1 });
        const operation = await safeline.operation("get", "/api/events");
        const schema = await safeline.schema();
        const paths = schema.operations
          .filter((entry) => entry.method === "GET")
          .map((entry) => entry.path);
        return {
          instance: schema.instance,
          totalOperations: schema.totalOperations,
          getPaths: paths,
          catalogOperations: catalog.operations.map((entry) => entry.path),
          catalogLimit: catalog.limit,
          operationSummary: operation?.summary,
          hasRequest: "request" in safeline,
          members: Object.keys(safeline).sort(),
        };
      `,
    });

    expect(result.isError).toBe(false);
    const value = contentOf(result)["value"] as Record<string, unknown>;
    expect(value["instance"]).toBe("prod");
    expect(value["totalOperations"]).toBe(3);
    expect(value["getPaths"]).toEqual(["/api/status", "/api/events"]);
    expect(value["catalogOperations"]).toEqual(["/api/status"]);
    expect(value["catalogLimit"]).toBe(1);
    expect(value["operationSummary"]).toBe("List events");
    expect(value["hasRequest"]).toBe(false);
    expect(value["members"]).toEqual([
      "capabilities",
      "catalog",
      "example",
      "find",
      "operation",
      "schema",
    ]);
  });

  it("declares all search globals and rejects unknown catalog filters", async () => {
    const unknown = await runSearchSandbox({
      instanceName: schemaDocument.instance,
      schemaDocument,
      code: `
        try {
          await safeline.catalog({ nope: true });
          return "unexpected";
        } catch (error) {
          return error.message;
        }
      `,
    });
    expect(unknown.isError).toBe(false);
    expect(contentOf(unknown)["value"]).toContain("Unknown safeline.catalog filter key: nope");
    expect(contentOf(unknown)["value"]).toContain(
      "allowed keys are query, path, category, tag, method, tier, offset, limit",
    );

    const declarations = getSearchDeclarations();
    expect(declarations).toContain("safeline");
    expect(declarations).toContain("catalog");
    expect(declarations).toContain("operation");
    expect(declarations).toContain("schema");
    expect(declarations).not.toMatch(/request\(/);
  });
});

describe("execute sandbox", () => {
  it("keeps caller source separate from the fixed QuickJS bootstrap", async () => {
    const start = vi.spyOn(CodemodeSandbox.prototype, "start");
    const executeRequest = vi.fn(async () => ({ data: "ok", httpAttempts: 1 }));
    const options = {
      instanceName: "prod",
      readContext: async () => ({ operation: () => null }),
      executeRequest,
    };
    try {
      const code = `"use strict";
        const safeline = globalThis.safeline;
        const empty = load("scriptBody") === undefined;
        store("scriptBody", "local");
        const raw = await safeline.request({ method: "GET", path: "/api/status" });
        return [empty, load("scriptBody"), raw.data, Object.isFrozen(safeline), typeof process];
        // caller-script-marker`.padEnd(MAX_CODE_BYTES);
      const success = await runExecuteSandbox({ ...options, code });
      expect(contentOf(success)["value"]).toEqual([true, "local", "ok", true, "undefined"]);
      const invalid = await runExecuteSandbox({ ...options, code: "return (" });
      expect(invalid.isError).toBe(true);
      expect(executeRequest).toHaveBeenCalledTimes(1);
      const [first, second] = start.mock.calls;
      expect(first?.[0]).toBe(second?.[0]);
      expect(first?.[0]).not.toContain("caller-script-marker");
      expect(first?.[1].store).toEqual({ scriptBody: code });
    } finally {
      start.mockRestore();
    }
  });

  it("preserves host facts when the guest result exhausts the node budget", async () => {
    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        await safeline.request({ method: "GET", path: "/api/status" });
        console.log("complete");
        return Array(100000).fill(0);
      `,
      executeRequest: async () => ({ data: null, httpAttempts: 1 }),
    });
    expect(contentOf(result)).toMatchObject({
      ok: true,
      requestCount: 1,
      httpAttempts: 1,
      executionSummary: { requested: 1, succeeded: 1 },
      logs: ["complete"],
      truncated: true,
      normalizationLoss: ["node-budget"],
    });
  });

  it("checks media after failed and successful reads without republishing chunks", async () => {
    const store = new ResourceStore();
    try {
      const resources = { instance: "prod", session: store.createSession(() => true) };
      const transaction = resources.session.reserve("prod", [
        { path: "/value", kind: "text", mimeType: "text/plain", bytes: Buffer.from("stored") },
      ]);
      const uri = transaction.references[0]?.uri;
      if (uri === undefined) throw new Error("Missing resource fixture");
      transaction.commit([uri]);
      const run = (read: string) =>
        runExecuteSandbox({
          instanceName: "prod",
          resourceRead: resources,
          outputResources: resources,
          code: `
            ${read}
            const response = await safeline.request({ method: "GET", path: "/api/status" });
            return response.data;
          `,
          executeRequest: async () => ({ data: `data:application/zip;base64,${"A".repeat(3000)}` }),
        });
      const failed = await run("try { await artifact.read({}); } catch {}");
      expect(contentOf(failed)).toMatchObject({
        ok: true,
        value: "[Resource omitted]",
        recovery: "unavailable",
        requestCount: 1,
      });
      const success = await run(`await artifact.read({ uri: ${JSON.stringify(uri)} });`);
      expect(errorKind(success)).toBe("resource_read_output_limit");
      expect(contentOf(success)["requestCount"]).toBe(1);
      expect(success.text).not.toContain("data:application/zip");
      expect(store.stats().entries).toBe(1);
    } finally {
      store.close();
    }
  });

  it("supports sequential and concurrent requests", async () => {
    const seenPaths: string[] = [];
    const executeRequest = async (request: unknown) => {
      const parsed = request as { path: string };
      seenPaths.push(parsed.path);
      return { data: { path: parsed.path, answered: true } };
    };

    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        const first = await safeline.request({ method: "GET", path: "/api/one" });
        const rest = await Promise.all([
          safeline.request({ method: "GET", path: "/api/two" }),
          safeline.request({ method: "GET", path: "/api/three" }),
        ]);
        return [first.data.path, ...rest.map((item) => item.data.path)];
      `,
      executeRequest,
    });

    expect(result.isError).toBe(false);
    expect(contentOf(result)["value"]).toEqual(["/api/one", "/api/two", "/api/three"]);
    expect(contentOf(result)["requestCount"]).toBe(3);
    expect([...seenPaths].sort()).toEqual(["/api/one", "/api/three", "/api/two"]);
  });

  it("propagates request errors into the script", async () => {
    const executeRequest = async (): Promise<{ data: unknown }> => {
      throw new Error("upstream exploded");
    };

    const caught = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        try {
          await safeline.request({ method: "GET", path: "/api/fail" });
          return "unexpected";
        } catch (error) {
          return error.message;
        }
      `,
      executeRequest,
    });

    expect(caught.isError).toBe(false);
    expect(contentOf(caught)["value"]).toBe("upstream exploded");

    const uncaught = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        await safeline.request({ method: "GET", path: "/api/fail" });
        return "unexpected";
      `,
      executeRequest,
    });

    expect(uncaught.isError).toBe(true);
    expect(errorMessage(uncaught)).toContain("upstream exploded");
  });

  it("provides a guest catch with the sanitized structured host failure", async () => {
    const secret = "synthetic-guest-secret-wmijpmdo";
    const executeRequest = async (): Promise<{ data: unknown }> => {
      throw localExecutionError("permission_denied", `Operation denied with ${secret}`, {
        instance: "prod",
        method: "GET",
        path: "/api/events",
      });
    };

    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        try {
          await safeline.request({ method: "GET", path: "/api/events" });
          return "unexpected";
        } catch (error) {
          return { message: error.message, detail: error.detail };
        }
      `,
      executeRequest,
      secrets: [secret],
    });

    expect(result.isError).toBe(false);
    expect(contentOf(result)["value"]).toEqual({
      message: "Operation denied with [REDACTED]",
      detail: {
        kind: "permission_denied",
        source: "local",
        stage: "validation",
        instance: "prod",
        method: "GET",
        path: "/api/events",
        dispatch: "not-dispatched",
        outcome: "failure",
        message: "Operation denied with [REDACTED]",
        retry: { later: false, replay: "safe" },
      },
    });
    expect(result.text).not.toContain(secret);
  });

  it("retains trusted host detail for an uncaught host failure", async () => {
    const executeRequest = async (): Promise<{ data: unknown }> => {
      throw localExecutionError("invalid_query", "Query parameter is not supported", {
        instance: "prod",
        method: "GET",
        path: "/api/events",
      });
    };

    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        await safeline.request({ method: "GET", path: "/api/events" });
        return "unexpected";
      `,
      executeRequest,
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toEqual({
      kind: "invalid_query",
      message: "Query parameter is not supported",
      detail: {
        kind: "invalid_query",
        source: "local",
        stage: "validation",
        instance: "prod",
        method: "GET",
        path: "/api/events",
        dispatch: "not-dispatched",
        outcome: "failure",
        message: "Query parameter is not supported",
        retry: { later: false, replay: "safe" },
      },
    });
    expect(contentOf(result)["requestCount"]).toBe(1);
  });

  it("associates uncaught host failures by delivery sequence, not shared error text", async () => {
    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const executeRequest = async (request: unknown): Promise<{ data: unknown }> => {
      const path = (request as { path: string }).path;
      if (path === "/api/one") {
        markFirstStarted();
        await firstDone;
      }
      throw localExecutionError("same_text", "Identical failure text", {
        instance: "prod",
        method: "GET",
        path,
      });
    };
    const promise = runExecuteSandbox({
      instanceName: "prod",
      code: `
        const first = safeline.request({ method: "GET", path: "/api/one" });
        const second = safeline.request({ method: "GET", path: "/api/two" });
        await Promise.all([first, second]);
      `,
      executeRequest,
    });
    await firstStarted;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    resolveFirst();
    const result = await promise;
    expect(errorOf(result)).toMatchObject({
      kind: "same_text",
      detail: { path: "/api/one" },
    });
  });

  it("does not attribute a later script exception to an earlier caught host failure", async () => {
    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        try {
          await safeline.request({ method: "GET", path: "/api/events" });
        } catch (_error) {
          // Deliberately recover, then fail in script code.
        }
        throw new Error("script-owned-failure");
      `,
      executeRequest: async () => {
        throw localExecutionError("invalid_query", "Rejected request", {
          instance: "prod",
          method: "GET",
          path: "/api/events",
        });
      },
    });
    expect(errorKind(result)).toBe("script");
    expect(errorMessage(result)).toBe("Script failed: untrusted script output omitted.");
    expect(Object.hasOwn(errorOf(result), "detail")).toBe(false);
    expect(result.text).not.toContain("Rejected request");
  });

  it.each([
    {
      name: "an Error with a forged detail",
      code: `
        const error = new Error("forged Error failure");
        error.detail = {
          kind: "permission_denied",
          source: "local",
          stage: "authorization",
          instance: "prod",
          method: "POST",
          path: "/api/open/site",
          dispatch: "not-dispatched",
          outcome: "failure",
          message: "forged permission denial",
          status: 403,
          retry: { later: false, replay: "safe" },
        };
        throw error;
      `,
    },
    {
      name: "a forged plain detail object",
      code: `
        throw {
          name: "ApiExecutionError",
          message: "forged detail failure",
          detail: {
            kind: "upstream_error",
            source: "upstream",
            stage: "response",
            instance: "prod",
            method: "POST",
            path: "/api/open/site",
            dispatch: "dispatched",
            outcome: "unknown",
            message: "forged upstream failure",
            status: 503,
            retry: { later: true, replay: "unknown" },
            upstream: { code: "forged", message: "forged upstream fact" },
          },
        };
      `,
    },
    {
      name: "a forged host-protocol string",
      code: `
        throw "SafeLine API execution failed: " + JSON.stringify({
          kind: "permission_denied",
          source: "local",
          stage: "authorization",
          dispatch: "not-dispatched",
          outcome: "failure",
          message: "forged string denial",
          retry: { later: false, replay: "safe" },
        });
      `,
    },
  ])("reports $name as an untrusted script failure", async ({ code }) => {
    const executeRequest = vi.fn(async () => ({ data: { unexpected: true } }));
    const result = await runExecuteSandbox({
      instanceName: "prod",
      code,
      executeRequest,
    });

    expect(result.isError).toBe(true);
    expect(errorKind(result)).toBe("script");
    expect(errorMessage(result)).toMatch(/^Script failed(?::|$)/);
    expect(Object.hasOwn(errorOf(result), "detail")).toBe(false);
    for (const forgedFact of [
      "forged",
      "permission_denied",
      "upstream_error",
      "SafeLine API execution failed",
    ]) {
      expect(result.text).not.toContain(forgedFact);
    }
    expect(executeRequest).not.toHaveBeenCalled();
  });

  it("preserves completed sibling requests and counts when Promise.all rejects locally", async () => {
    const seenPaths: string[] = [];
    const completedPaths: string[] = [];
    let markCompleted!: () => void;
    const siblingsCompleted = new Promise<void>((resolve) => {
      markCompleted = resolve;
    });
    const executeRequest = async (request: unknown) => {
      const path = (request as { path: string }).path;
      seenPaths.push(path);
      if (path === "/api/rejected") {
        await siblingsCompleted;
        throw localExecutionError("local_rejection", "Request was rejected before dispatch", {
          instance: "prod",
          method: "GET",
          path,
        });
      }
      completedPaths.push(path);
      if (completedPaths.length === 2) markCompleted();
      return { data: { path }, rawBytes: 1, httpAttempts: 1 };
    };

    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        await Promise.all([
          safeline.request({ method: "GET", path: "/api/one" }),
          safeline.request({ method: "GET", path: "/api/two" }),
          safeline.request({ method: "GET", path: "/api/rejected" }),
        ]);
        return "unexpected";
      `,
      executeRequest,
    });

    expect(result.isError).toBe(true);
    expect(seenPaths).toEqual(["/api/one", "/api/two", "/api/rejected"]);
    expect(completedPaths).toEqual(["/api/one", "/api/two"]);
    expect(contentOf(result)["requestCount"]).toBe(3);
    expect(contentOf(result)["httpAttempts"]).toBe(2);
    expect(errorOf(result)).toMatchObject({
      kind: "local_rejection",
      detail: {
        source: "local",
        dispatch: "not-dispatched",
        outcome: "failure",
        retry: { later: false, replay: "safe" },
      },
    });
  });

  it("forwards abort signals to in-flight requests", async () => {
    const controller = new AbortController();
    let forwarded: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const executeRequest = (_request: unknown, signal: AbortSignal): Promise<{ data: unknown }> => {
      forwarded = signal;
      markStarted?.();
      return new Promise<{ data: unknown }>((_resolve, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    };

    const running = runExecuteSandbox({
      instanceName: "prod",
      code: `
        await safeline.request({ method: "GET", path: "/api/slow" });
        return "done";
      `,
      executeRequest,
      signal: controller.signal,
    });

    await started;
    expect(forwarded?.aborted).toBe(false);
    controller.abort();

    const result = await running;
    expect(result.isError).toBe(true);
    expect(errorKind(result)).toBe("aborted");
    expect(forwarded?.aborted).toBe(true);
  });

  it("declares request and bounded runtime globals", () => {
    const declarations = getExecuteDeclarations();
    expect(declarations).toContain("safeline");
    expect(declarations).toContain("request");
    expect(declarations).toContain("headers?: Record<string, unknown>");
    expect(declarations).toContain("query?: Record<string, unknown>");
    expect(declarations).toContain("Do not JSON.stringify");
    expect(declarations).toContain("runtime");
    expect(declarations).toContain("sleep");
    expect(declarations).toContain("budget");
    expect(declarations).not.toContain("schema");
  });

  it("passes typed guest headers to the guard for validation and single encoding", async () => {
    const parameters = [
      { in: "query", name: "filter", schema: { type: "string" } },
      { in: "header", name: "X-Count", schema: { type: "integer" } },
      { in: "header", name: "X-Ids", schema: { type: "array", items: { type: "integer" } } },
      { in: "header", name: "X-Flags", explode: true, schema: { type: "object" } },
      {
        in: "header",
        name: "X-Options",
        content: { "application/json": { schema: { type: "object" } } },
      },
    ];
    const index = await buildOpenApiIndex(
      { openapi: "3.1.0", paths: { "/api/open/site": { get: { parameters } } } },
      { resolveTier: resolveWhitelistTier },
    );
    const rejected: string[] = [];
    const result = await runExecuteSandbox({
      instanceName: "test",
      code: `
        const send = headers => safeline.request({
          method: "GET", path: "/api/open/site", query: { filter: "a&b" }, headers
        });
        const options = { ids: [1, 2] };
        const response = await send({
          "X-Count": 2, "X-Ids": [1, 2], "X-Flags": { active: true }, "X-Options": options
        });
        for (const headers of [
          { "X-Options": JSON.stringify(options) }, { "X-Unknown": true },
          { "X-SLCE-API-TOKEN": "dummy" }, { Authorization: "dummy" }
        ]) {
          try { await send(headers); } catch { continue; }
          throw new Error("Unexpectedly accepted header");
        }
        return response.data;
      `,
      executeRequest: async (request) => {
        try {
          const { query, headers } = validateAndPrepareRequest({
            request,
            index,
            permission: "readonly",
            allowedTierCheck: resolveWhitelistTier,
          });
          return { data: { query, headers } };
        } catch (error) {
          if (error instanceof RequestGuardError) rejected.push(error.code);
          throw error;
        }
      },
    });
    expect(contentOf(result)["value"]).toEqual({
      query: { filter: ["a%26b"] },
      headers: {
        "X-Count": "2",
        "X-Ids": "1,2",
        "X-Flags": "active=true",
        "X-Options": '{"ids":[1,2]}',
      },
    });
    expect(rejected).toEqual([
      "SCHEMA_VALIDATION_FAILED",
      "SCHEMA_VALIDATION_FAILED",
      "FORBIDDEN_HEADER",
      "FORBIDDEN_HEADER",
    ]);
  });

  it("aborts a late-settling host request and releases the slot", async () => {
    const pool = new WorkerPool(1);
    let requestCount = 0;
    let resolveLate: ((value: { data: unknown }) => void) | undefined;
    let forwarded: AbortSignal | undefined;
    const executeRequest = async (_request: unknown, signal: AbortSignal) => {
      requestCount += 1;
      forwarded = signal;
      if (requestCount === 1) {
        return new Promise<{ data: unknown }>((resolve, reject) => {
          resolveLate = resolve;
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return { data: { second: true } };
    };

    const timedOut = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        await safeline.request({ method: "GET", path: "/api/late" });
        return "done";
      `,
      executeRequest,
      timeoutMs: 150,
      workerPool: pool,
    });

    expect(errorKind(timedOut)).toBe("timeout");
    expect(requestCount).toBe(1);
    expect(forwarded?.aborted).toBe(true);
    expect(pool.queuedCount).toBe(0);
    resolveLate?.({ data: { ignored: true } });
    await waitForActiveCount(pool, 0);
    expect(requestCount).toBe(1);

    // Also test a truly late-resolving host promise that ignores signal.aborted
    let resolveIgnoredAbort: ((value: { data: unknown }) => void) | undefined;
    const lateResult = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        await safeline.request({ method: "GET", path: "/api/ignore-abort" });
        return "unreachable";
      `,
      executeRequest: () =>
        new Promise<{ data: unknown }>((resolve) => {
          resolveIgnoredAbort = resolve;
        }),
      timeoutMs: 120,
      workerPool: pool,
    });
    expect(errorKind(lateResult)).toBe("timeout");
    resolveIgnoredAbort?.({ data: { late: true } });
    await waitForActiveCount(pool, 0);

    const second = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        const response = await safeline.request({ method: "GET", path: "/api/next" });
        return response.data;
      `,
      executeRequest,
      workerPool: pool,
    });

    expect(second.isError).toBe(false);
    expect(contentOf(second)["value"]).toEqual({ second: true });
    expect(contentOf(second)["requestCount"]).toBe(1);
    expect(requestCount).toBe(2);
    await waitForActiveCount(pool, 0);
  });

  it("rejects code larger than 64 KiB", async () => {
    const code = "x".repeat(MAX_CODE_BYTES + 1);
    await expect(
      runSearchSandbox({
        instanceName: "prod",
        schemaDocument,
        code,
      }),
    ).rejects.toThrow(/maximum is 65536 bytes/);

    await expect(
      runExecuteSandbox({
        instanceName: "prod",
        code,
        executeRequest: async () => ({ data: null }),
      }),
    ).rejects.toThrow(/maximum is 65536 bytes/);
  });
});

describe("execute limits", () => {
  it("rejects more than 50 requests", async () => {
    const executeRequest = async () => ({ data: { ok: true } });
    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        for (let index = 0; index < 51; index += 1) {
          await safeline.request({ method: "GET", path: "/api/" + index });
        }
        return "done";
      `,
      executeRequest,
    });

    expect(result.isError).toBe(true);
    expect(contentOf(result)["requestCount"]).toBe(50);
    expect(errorMessage(result)).toContain("Request limit exceeded");
  });

  it("queues requests above 4 without exceeding concurrency", async () => {
    const executeRequest = async (request: unknown) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
      return { data: request };
    };

    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        const responses = await Promise.all(
          Array.from({ length: 5 }, (_, index) =>
            safeline.request({ method: "GET", path: "/api/" + index }),
          ),
        );
        return responses.length;
      `,
      executeRequest,
    });

    expect(result.isError).toBe(false);
    expect(contentOf(result)["requestCount"]).toBe(5);
    expect(contentOf(result)["value"]).toBe(5);
  });

  it("enforces the cumulative response byte budget", async () => {
    const executeRequest = async () => ({ data: { payload: "x" }, rawBytes: 60 });
    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        await safeline.request({ method: "GET", path: "/api/one" });
        await safeline.request({ method: "GET", path: "/api/two" });
        return "done";
      `,
      executeRequest,
      maxCumulativeBytes: 100,
    });

    expect(result.isError).toBe(true);
    expect(contentOf(result)["requestCount"]).toBe(2);
    expect(errorMessage(result)).toContain("Cumulative response size limit exceeded");
  });

  it("counts only rawBytes toward the cumulative budget", async () => {
    const executeRequest = async () => ({ data: { payload: "x" }, rawBytes: 10, wireBytes: 1_000 });
    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        const first = await safeline.request({ method: "GET", path: "/api/one" });
        const second = await safeline.request({ method: "GET", path: "/api/two" });
        return [first.data.payload, second.data.payload];
      `,
      executeRequest,
      maxCumulativeBytes: 25,
    });

    expect(result.isError).toBe(false);
    expect(contentOf(result)["requestCount"]).toBe(2);
  });

  it("charges streamed bytes from failing requests toward the 16 MiB cumulative budget", async () => {
    const executeRequest = async (
      _request: unknown,
      _signal: AbortSignal,
      onResponseBytes?: (delta: number) => void,
    ) => {
      onResponseBytes?.(60);
      throw new Error("SafeLine returned business error (failed)");
    };

    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        let caught = 0;
        for (let i = 0; i < 3; i += 1) {
          try {
            await safeline.request({ method: "GET", path: "/api/fail-" + i });
          } catch {
            caught += 1;
          }
        }
        return caught;
      `,
      executeRequest,
      maxCumulativeBytes: 100,
    });

    expect(result.isError).toBe(true);
    expect(errorMessage(result)).toContain("Cumulative response size limit exceeded");
  });

  it("queues the fifth concurrent sandbox and releases slots after exit", async () => {
    const pool = new WorkerPool(4);
    const running = Array.from({ length: 5 }, () =>
      runSearchSandbox({
        instanceName: "prod",
        schemaDocument,
        code: "while (true) {}",
        timeoutMs: 1_000,
        workerPool: pool,
      }),
    );

    await vi.waitFor(() => {
      expect(pool.activeCount).toBe(4);
      expect(pool.queuedCount).toBe(1);
    });
    const runs = await Promise.all(running);

    expect(runs.map((run) => errorKind(run))).toEqual([
      "timeout",
      "timeout",
      "timeout",
      "timeout",
      "timeout",
    ]);

    expect(pool.queuedCount).toBe(0);
    await waitForActiveCount(pool, 0);
  });
});

describe("worker pool", () => {
  it("reserves synchronously and releases idempotently", async () => {
    const pool = new WorkerPool(2);
    const releaseFirst = pool.acquire();
    const releaseSecond = pool.acquire();

    expect(pool.activeCount).toBe(2);
    expect(() => pool.acquire()).toThrow(/exhausted/);

    releaseFirst();
    releaseFirst();
    expect(pool.activeCount).toBe(1);

    releaseSecond();
    expect(pool.activeCount).toBe(0);

    const reserved = await pool.reserve();
    expect(reserved.claimed).toBe(true);
    expect(pool.activeCount).toBe(1);
    reserved.release();
    reserved.release();
    expect(pool.activeCount).toBe(0);
  });

  it("queues back-to-back reservations and transfers slots in FIFO order", async () => {
    const pool = new WorkerPool(2);
    const first = await pool.reserve();
    const second = await pool.reserve();
    const thirdPromise = pool.reserve();
    const fourthPromise = pool.reserve();
    const fifthPromise = pool.reserve();
    const sixthPromise = pool.reserve();
    expect(pool.activeCount).toBe(2);
    expect(pool.queuedCount).toBe(4);

    first.release();
    await vi.waitFor(() => {
      expect(pool.activeCount).toBe(2);
      expect(pool.queuedCount).toBe(3);
    });
    const third = await thirdPromise;
    expect(third.claimed).toBe(true);

    second.release();
    await vi.waitFor(() => {
      expect(pool.activeCount).toBe(2);
      expect(pool.queuedCount).toBe(2);
    });
    const fourth = await fourthPromise;
    expect(fourth.claimed).toBe(true);

    third.release();
    await vi.waitFor(() => {
      expect(pool.queuedCount).toBe(1);
      expect(pool.activeCount).toBe(2);
    });
    const fifth = await fifthPromise;
    expect(fifth.claimed).toBe(true);

    fourth.release();
    await vi.waitFor(() => {
      expect(pool.queuedCount).toBe(0);
      expect(pool.activeCount).toBe(2);
    });
    const sixth = await sixthPromise;
    expect(sixth.claimed).toBe(true);

    fifth.release();
    sixth.release();
    expect(pool.queuedCount).toBe(0);
    expect(pool.activeCount).toBe(0);
  });

  it("rejects a queue that exceeds its bound", async () => {
    const pool = new WorkerPool(1, { maxQueueLength: 1 });
    const first = await pool.reserve();
    const queued = pool.reserve();
    const overflow = pool.reserve();
    expect(pool.queuedCount).toBe(1);
    await expect(overflow).rejects.toThrow(/Worker pool queue full/);
    expect(pool.queuedCount).toBe(1);

    first.release();
    const granted = await queued;
    expect(granted.claimed).toBe(true);
    expect(pool.activeCount).toBe(1);
    expect(pool.queuedCount).toBe(0);

    granted.release();
    granted.release();
    expect(pool.activeCount).toBe(0);
    expect(pool.queuedCount).toBe(0);
  });

  it("times out a queued reservation without leaking its slot", async () => {
    const pool = new WorkerPool(1, { waitTimeoutMs: 10 });
    const held = await pool.reserve();
    const timedOut = pool.reserve();
    await expect(timedOut).rejects.toThrow(/wait timed out/);
    expect(pool.queuedCount).toBe(0);
    expect(pool.activeCount).toBe(1);
    held.release();
    expect(pool.activeCount).toBe(0);
  });

  it("aborts a queued reservation before it launches a worker", async () => {
    const pool = new WorkerPool(1);
    await pool.reserve();
    const controller = new AbortController();
    const queued = pool.reserve({ signal: controller.signal });
    expect(pool.queuedCount).toBe(1);
    controller.abort();
    await expect(queued).rejects.toThrow(/aborted while queued/);
    expect(pool.queuedCount).toBe(0);
    expect(pool.activeCount).toBe(1);
  });

  it("rejects a late worker launch after its slot has been reassigned", async () => {
    const pool = new WorkerPool(1);
    const first = await pool.reserve();
    const queued = pool.reserve();
    first.release();
    const next = await queued;

    expect(first.claimed).toBe(false);
    expect(() => first.claim()).toThrow(/reservation/i);
    expect(first.workerAcquired).toBe(false);
    first.release();
    expect(pool.activeCount).toBe(1);
    const onExit = next.claim();
    expect(next.workerAcquired).toBe(true);
    onExit();
    expect(pool.activeCount).toBe(0);
  });

  it("does not start a cancelled worker when WASM loads after the next worker starts", async () => {
    const pool = new WorkerPool(1);
    const controller = new AbortController();
    const first = await pool.reserve({ signal: controller.signal });
    const wasm = await loadQuickJSWasm();
    const delayedWasm = Promise.withResolvers<typeof wasm>();
    const lateAttempt = Promise.withResolvers<void>();
    const firstStarted = vi.fn();
    const firstSandbox = new CodemodeSandbox({
      wasm: delayedWasm.promise,
      acquireWorker: () => {
        lateAttempt.resolve();
        return first.claim();
      },
      onWorkerStarted: firstStarted,
    });
    const cancelled = firstSandbox.execute("return 1;", { signal: controller.signal });
    const queued = pool.reserve();
    controller.abort();
    await expect(cancelled).resolves.toMatchObject({ ok: false, error: { kind: "aborted" } });
    await firstSandbox.close();
    first.release();

    const next = await queued;
    const finishNext = Promise.withResolvers<number>();
    const nextExit = Promise.withResolvers<void>();
    const nextSandbox = new CodemodeSandbox({
      wasm,
      acquireWorker: () => next.claim(),
      onWorkerStarted: (exited) => {
        nextExit.resolve(exited);
        delayedWasm.resolve(wasm);
      },
      globals: [{ name: "finish", execute: () => finishNext.promise }],
    });
    const running = nextSandbox.execute("return await finish();");
    try {
      await lateAttempt.promise;
      expect(firstStarted).not.toHaveBeenCalled();
      expect(first.workerAcquired).toBe(false);
      expect(next.workerAcquired).toBe(true);
      expect(next.claimed).toBe(true);
      expect(pool.activeCount).toBe(1);
      finishNext.resolve(2);
      await expect(running).resolves.toMatchObject({ ok: true, value: 2 });
      await nextExit.promise;
      expect(pool.activeCount).toBe(0);
    } finally {
      await nextSandbox.close();
    }
  });

  it("rejects a worker launch cancelled before the host releases the slot", async () => {
    const pool = new WorkerPool(1);
    const controller = new AbortController();
    const active = await pool.reserve({ signal: controller.signal });
    expect(active.claimed).toBe(true);
    controller.abort();
    expect(() => active.claim()).toThrow(/aborted/i);
    expect(active.workerAcquired).toBe(false);
    active.release();
    active.release();
    expect(pool.activeCount).toBe(0);
    expect(pool.queuedCount).toBe(0);
  });

  it("keeps a claimed slot until worker exit even after cancellation", async () => {
    const pool = new WorkerPool(1);
    const controller = new AbortController();
    const active = await pool.reserve({ signal: controller.signal });
    const onExit = active.claim();
    expect(() => active.claim()).toThrow(/reservation/i);
    const queued = pool.reserve();
    controller.abort();
    expect(pool.activeCount).toBe(1);
    expect(pool.queuedCount).toBe(1);

    onExit();
    const next = await queued;
    onExit();
    active.release();
    expect(pool.activeCount).toBe(1);
    next.release();
    expect(pool.activeCount).toBe(0);
  });

  it("releases a transferred slot exactly once", async () => {
    const pool = new WorkerPool(1);
    const held = await pool.reserve();
    const queued = pool.reserve();
    held.release();
    const granted = await queued;
    expect(granted.claimed).toBe(true);
    expect(pool.activeCount).toBe(1);

    granted.release();
    granted.release();
    expect(pool.activeCount).toBe(0);
  });

  it("releases a slot when a worker exits abnormally", async () => {
    const pool = new WorkerPool(1);
    const oom = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: `
        const chunks = [];
        while (true) {
          chunks.push(new Array(1_000_000).fill("x"));
        }
      `,
      workerPool: pool,
      timeoutMs: 2_000,
    });
    expect(oom.isError).toBe(true);
    await waitForActiveCount(pool, 0);

    // Also verify immediate release if execution aborts before worker launch
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: "return 1;",
      workerPool: pool,
      signal: preAborted.signal,
    });
    expect(abortedRes.isError).toBe(true);
    expect(abortedRes.termination).toEqual({
      kind: "aborted",
      source: "cancellation",
      stage: "request",
    });
    expect(pool.activeCount).toBe(0);

    const recovery = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: "return 2;",
      workerPool: pool,
      timeoutMs: 1_000,
    });
    expect(recovery.isError).toBe(false);
    expect(contentOf(recovery)["value"]).toBe(2);
    await waitForActiveCount(pool, 0);
  });

  it("validates pool and reservation bounds", () => {
    expect(() => new WorkerPool(1, { maxQueueLength: -1 })).toThrow(/non-negative integer/);
    expect(() => new WorkerPool(1, { waitTimeoutMs: -1 })).toThrow(/finite non-negative/);
  });

  it("rejects invalid pool sizes", () => {
    expect(() => new WorkerPool(0)).toThrow(/positive integer/);
  });
});

describe("sandbox isolation", () => {
  it.each([
    ["search", "catalog"],
    ["execute", "request"],
  ])("allows local tools and console bindings in %s", async (mode, member) => {
    const options = {
      instanceName: "prod",
      code: `
        const tools = Object.keys(safeline);
        const console = globalThis.console;
        console.log("guest");
        return tools;
      `,
    };
    const result =
      mode === "search"
        ? await runSearchSandbox(options)
        : await runExecuteSandbox({ ...options, executeRequest: async () => ({ data: null }) });

    expect(result.isError).toBe(false);
    expect(contentOf(result)["value"]).toContain(member);
    expect(contentOf(result)["logs"]).toEqual(["guest"]);
  });

  it("hides Node and web globals", async () => {
    const probes = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: `
        return {
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          wasm: typeof WebAssembly,
        };
      `,
    });

    expect(contentOf(probes)["value"]).toEqual({
      process: "undefined",
      require: "undefined",
      fetch: "undefined",
      wasm: "undefined",
    });

    for (const name of ["process", "require", "fetch", "WebAssembly"]) {
      const direct = await runSearchSandbox({
        instanceName: "prod",
        schemaDocument,
        code: `return ${name};`,
      });
      expect(direct.isError).toBe(true);
      expect(errorMessage(direct)).toContain(`${name} is not defined`);
    }
  });

  it("times out infinite loops", async () => {
    const started = Date.now();
    const result = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: "while (true) {}",
      timeoutMs: 250,
    });

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.isError).toBe(true);
    expect(errorKind(result)).toBe("timeout");
    expect(result.termination).toEqual({
      kind: "timeout",
      source: "sandbox",
      stage: "script",
    });
  });

  it("fails allocations beyond the memory limit", async () => {
    const result = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: `
        const chunks = [];
        while (true) {
          chunks.push(new Array(1_000_000).fill("x"));
        }
      `,
    });

    expect(result.isError).toBe(true);
    expect(errorKind(result)).toBe("script");
    expect(errorMessage(result).toLowerCase()).toContain("out of memory");
  });

  it("settles cleanly when the script leaves a pending promise", async () => {
    const result = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: "new Promise(() => {}); return 7;",
      timeoutMs: 2_000,
    });

    expect(result.isError).toBe(false);
    expect(contentOf(result)["value"]).toBe(7);
  });

  it("does not leak store values between calls", async () => {
    const first = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: 'store("cache", { hits: 1 }); return "stored";',
    });
    expect(contentOf(first)["value"]).toBe("stored");

    const second = await runSearchSandbox({
      instanceName: "prod",
      schemaDocument,
      code: 'return load("cache") ?? "missing";',
    });
    expect(contentOf(second)["value"]).toBe("missing");
  });
});

describe("sandbox output truncation", () => {
  it("truncates large returned arrays while preserving metadata", async () => {
    const executeRequest = async () => ({ data: { ok: true } });
    const result = await runExecuteSandbox({
      instanceName: "prod",
      code: `
        return {
          data: Array.from({ length: 1_500 }, (_, index) => ({
            id: index,
            name: "row-" + index,
            payload: "p".repeat(80),
          })),
          total: 1_500,
          page: 3,
          page_size: 500,
          has_more: true,
        };
      `,
      executeRequest,
    });

    expect(result.text.length).toBeLessThanOrEqual(DEFAULT_OUTPUT_MAX_CHARS);
    const content = contentOf(result);
    expect(content["instance"]).toBe("prod");
    expect(content["mode"]).toBe("execute");
    expect(content["ok"]).toBe(true);
    expect(content["truncated"]).toBe(true);

    const value = content["value"] as Record<string, unknown>;
    expect(value["total"]).toBe(1_500);
    expect(value["page"]).toBe(3);
    expect(value["page_size"]).toBe(500);
    expect(value["has_more"]).toBe(true);

    expect(value["data"]).toBeDefined();

    const info = content["truncationInfo"] as {
      originalChars: number;
      finalChars: number;
      reason: string;
    };
    expect(info.originalChars).toBeGreaterThan(DEFAULT_OUTPUT_MAX_CHARS);
    expect(info.finalChars).toBe(result.text.length);
  });

  it("terminally blocks further requests when cumulative response budget is exceeded even if caught", async () => {
    let hostCalls = 0;
    const executeRequest = async () => {
      hostCalls += 1;
      return { data: { chunk: "x".repeat(100) }, rawBytes: 600 };
    };

    const result = await runExecuteSandbox({
      instanceName: "prod",
      maxCumulativeBytes: 1_000,
      code: `
        let caught = 0;
        for (let i = 0; i < 10; i++) {
          try {
            await safeline.request({ method: "GET", path: "/api/open/site" });
          } catch (err) {
            caught += 1;
          }
        }
        return { caught };
      `,
      executeRequest,
    });

    // Call 1 (600B) succeeds, Call 2 (1200B > 1000B) exceeds budget and locks further calls.
    // Calls 3..10 must NEVER reach host executeRequest.
    expect(hostCalls).toBe(2);
    expect(result.isError).toBe(true);
  });
});

describe("search callbacks", () => {
  it("uses caller-provided catalog and operation callbacks", async () => {
    const catalog: ApiCatalog = {
      instance: "custom",
      permission: "full",
      totalOperations: 1,
      matchedOperations: 1,
      offset: 0,
      limit: 1,
      hasMore: false,
      operations: [],
    };
    const operation: ApiOperation = {
      method: "POST",
      path: "/api/custom",
      summary: "Custom operation",
      tags: [],
      category: "custom",
      tier: "full",
      parameters: [],
      requestBodyRequired: false,
    };
    const result = await runSearchSandbox({
      instanceName: "custom",
      schemaDocument,
      code: `
        const listed = await safeline.catalog({ method: "POST" });
        const detail = await safeline.operation("POST", "/api/custom");
        return { listed, detail };
      `,
      catalog: (filter) => ({
        ...catalog,
        operations: filter?.method === "POST" ? catalog.operations : [],
      }),
      operation: (method, path) => (method === "POST" && path === "/api/custom" ? operation : null),
    });

    expect(result.isError).toBe(false);
    expect(contentOf(result)["value"]).toEqual({
      listed: catalog,
      detail: operation,
    });
  });
});
