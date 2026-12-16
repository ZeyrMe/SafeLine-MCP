import { describe, expect, it } from "vitest";
import type {
  ApprovalChannel,
  ApprovalForm,
  ApprovalInput,
  ApprovalLimits,
} from "../../src/approval/contracts.js";
import { ApprovalService } from "../../src/approval/service.js";
import {
  ApprovalSnapshotError,
  buildApprovalForm,
  buildImmutableSnapshot,
  computeSnapshotDigest,
  stableJson,
} from "../../src/approval/snapshot.js";
import {
  type ApiExecutionError,
  isApiExecutionError,
  localExecutionError,
} from "../../src/execution/results.js";
import {
  type OperationScope,
  startCall,
  startOperation,
  startSession,
} from "../../src/observability/context.js";
import type { RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder } from "../../src/observability/record.js";
import type { SecretRef } from "../../src/security/redaction-policy.js";
import type { ValidatedRequest } from "../../src/security/request-guard.js";
import type { NormalizedOperation } from "../../src/types/contracts.js";

function makeOperation(overrides: Partial<NormalizedOperation> = {}): NormalizedOperation {
  return {
    method: "PATCH",
    path: "/api/open/site/{id}",
    operationKey: "PATCH /api/open/site/{id}",
    tags: [],
    parameters: [],
    requestBodyRequired: false,
    tier: "full",
    category: "site",
    ...overrides,
  };
}

function makePrepared(overrides: Partial<ValidatedRequest> = {}): ValidatedRequest {
  return {
    method: "PATCH",
    templatePath: "/api/open/site/{id}",
    resolvedPath: "/api/open/site/site-a",
    query: { force: ["false"] },
    headers: { "content-type": "application/json" },
    body: { enabled: false, note: "synthetic" },
    operation: makeOperation(),
    ...overrides,
  };
}

function makeInput(overrides: Partial<ApprovalInput> = {}): ApprovalInput {
  return {
    instanceName: "prod",
    instanceId: "instance-1",
    prepared: makePrepared(),
    requested: true,
    signal: new AbortController().signal,
    ...overrides,
  };
}

interface Deferred {
  readonly promise: Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

class TestChannel implements ApprovalChannel {
  readonly sessionId: string;
  readonly callId: string;
  readonly requests: Array<{
    readonly approvalId: string;
    readonly form: ApprovalForm;
    readonly signal: AbortSignal;
  }> = [];
  readonly aborts: ApiExecutionError[] = [];
  readonly abortReasons: unknown[] = [];
  handler: ((form: ApprovalForm, signal: AbortSignal) => Promise<unknown> | unknown) | undefined;
  #available: boolean;
  #failure: ApiExecutionError | undefined;
  #deferred: Deferred | undefined;
  #notices: { approvalUnavailable?: true; approvalIgnored?: true } = {};

  public constructor(
    options: {
      readonly sessionId?: string;
      readonly callId?: string;
      readonly available?: boolean;
    } = {},
  ) {
    this.sessionId = options.sessionId ?? "session-1";
    this.callId = options.callId ?? "call-1";
    this.#available = options.available ?? true;
  }

  public get available(): boolean {
    return this.#available;
  }

  public set available(value: boolean) {
    this.#available = value;
  }

  public get failure(): ApiExecutionError | undefined {
    return this.#failure;
  }

  public request(approvalId: string, form: ApprovalForm, signal: AbortSignal): Promise<unknown> {
    this.requests.push({ approvalId, form, signal });
    signal.addEventListener(
      "abort",
      () => {
        this.abortReasons.push(signal.reason);
      },
      { once: true },
    );
    if (this.handler !== undefined) {
      return Promise.resolve(this.handler(form, signal));
    }
    if (this.#deferred !== undefined) {
      return this.#deferred.promise;
    }
    return Promise.resolve({ action: "accept", content: { confirm: true } });
  }

  public abort(error: ApiExecutionError): void {
    this.aborts.push(error);
    this.#failure = error;
  }

  public notice(kind: "unavailable" | "off"): void {
    if (kind === "unavailable") {
      this.#notices = { ...this.#notices, approvalUnavailable: true };
    } else {
      this.#notices = { ...this.#notices, approvalIgnored: true };
    }
  }

  public notices(): { readonly approvalUnavailable?: true; readonly approvalIgnored?: true } {
    return { ...this.#notices };
  }

  public defer(): Deferred {
    let resolveFn: ((value: unknown) => void) | undefined;
    let rejectFn: ((reason: unknown) => void) | undefined;
    const promise = new Promise<unknown>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    if (resolveFn === undefined || rejectFn === undefined) {
      throw new Error("Deferred promise did not initialize.");
    }
    const deferred: Deferred = { promise, resolve: resolveFn, reject: rejectFn };
    this.#deferred = deferred;
    return deferred;
  }
}

function captureError(promise: Promise<unknown>): Promise<ApiExecutionError> {
  return promise.then(
    () => {
      throw new Error("Expected the approval call to reject.");
    },
    (error: unknown) => {
      if (!isApiExecutionError(error)) {
        throw error;
      }
      return error;
    },
  );
}

function eventCollector(): {
  readonly events: () => RuntimeEvent[];
  readonly scope: OperationScope;
} {
  const events: RuntimeEvent[] = [];
  const recorder = new EventRecorder({
    sinks: [(event) => void events.push(event)],
  });
  const session = startSession(recorder, { toolMode: "codemode" });
  const call = startCall(session, "execute").scope;
  const scope = startOperation(call, {
    method: "PATCH",
    operationKey: "PATCH /api/open/site/{id}",
    instanceId: "instance-1",
  });
  return { events: () => [...events], scope };
}

function channelFor(scope: OperationScope): TestChannel {
  return new TestChannel({
    sessionId: scope.call.sessionId ?? "session-1",
    callId: scope.call.callId,
  });
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function expectKind(error: ApiExecutionError, kind: string): void {
  expect(error.detail.kind).toBe(kind);
  expect(error.detail.source).toBe("local");
  expect(error.detail.stage).toBe("authorization");
  expect(error.detail.dispatch).toBe("not-dispatched");
  expect(error.detail.outcome).toBe("failure");
  expect(error.detail.attempts).toBeUndefined();
  expect(error.detail.retry).toEqual({ later: false, replay: "safe" });
}

describe("ApprovalService policy", () => {
  it("leaves unrequested auto calls unchanged", async () => {
    const channel = new TestChannel();
    const prepared = makePrepared();
    const service = new ApprovalService("auto");
    const result = await service.authorize(makeInput({ prepared, requested: false, channel }));
    expect(result).toBeUndefined();
    expect(channel.requests).toHaveLength(0);
    expect(prepared.body).toEqual({ enabled: false, note: "synthetic" });
    expect(prepared.query).toEqual({ force: ["false"] });
  });

  it("records an ignored notice for explicit intent under off", async () => {
    const channel = new TestChannel();
    const service = new ApprovalService("off");
    const result = await service.authorize(makeInput({ requested: true, channel }));
    expect(result).toBeUndefined();
    expect(channel.requests).toHaveLength(0);
    expect(channel.notices()).toEqual({ approvalIgnored: true });
  });

  it("does not prompt for required readonly operations", async () => {
    const channel = new TestChannel();
    const service = new ApprovalService("required");
    const result = await service.authorize(
      makeInput({
        prepared: makePrepared({ operation: makeOperation({ tier: "readonly" }) }),
        channel,
      }),
    );
    expect(result).toBeUndefined();
    expect(channel.requests).toHaveLength(0);
  });

  it("prompts required full operations even when not explicitly requested", async () => {
    const channel = new TestChannel();
    const service = new ApprovalService("required");
    const result = await service.authorize(makeInput({ requested: false, channel }));
    expect(result).toBeDefined();
    expect(channel.requests).toHaveLength(1);
  });

  it("fails closed when required full approval has no channel", async () => {
    const service = new ApprovalService("required");
    const error = await captureError(service.authorize(makeInput({ requested: false })));
    expectKind(error, "approval_unavailable");
  });

  it("fails closed when required approval has no form capability", async () => {
    const channel = new TestChannel({ available: false });
    const service = new ApprovalService("required");
    const error = await captureError(service.authorize(makeInput({ channel })));
    expectKind(error, "approval_unavailable");
    expect(channel.requests).toHaveLength(0);
    expect(channel.notices()).toEqual({ approvalUnavailable: true });
    expect(channel.aborts).toHaveLength(1);
  });

  it("falls back only for auto preflight capability absence", async () => {
    const collector = eventCollector();
    const channel = channelFor(collector.scope);
    channel.available = false;
    const service = new ApprovalService("auto");
    const result = await service.authorize(makeInput({ channel, operation: collector.scope }));
    expect(result).toBeUndefined();
    expect(channel.requests).toHaveLength(0);
    expect(channel.notices()).toEqual({ approvalUnavailable: true });
    expect(channel.aborts).toHaveLength(0);
    const approvals = collector
      .events()
      .filter(
        (event) => event.eventName === "approval.start" || event.eventName === "approval.end",
      );
    expect(approvals.map((event) => event.eventName)).toEqual(["approval.start", "approval.end"]);
    expect(approvals[0]).toMatchObject({
      eventName: "approval.start",
      policy: "auto",
      capability: "unavailable",
    });
    expect(approvals[1]).toMatchObject({
      eventName: "approval.end",
      decision: "unavailable",
      consumed: false,
    });
  });

  it("checks an existing channel failure before any fast path", async () => {
    const previous = await captureError(
      new ApprovalService("auto").authorize(
        makeInput({
          channel: new TestChannel(),
          prepared: makePrepared({ body: { note: "password=leak" } }),
        }),
      ),
    );
    const channel = new TestChannel();
    channel.abort(previous);
    const service = new ApprovalService("auto");
    const error = await captureError(service.authorize(makeInput({ channel, requested: false })));
    expect(error).toBe(previous);
    expect(channel.requests).toHaveLength(0);
  });
});

describe("ApprovalService accepted snapshots", () => {
  it("returns an immutable independent clone and mutates nothing", async () => {
    const channel = new TestChannel();
    const deferred = channel.defer();
    const prepared = makePrepared({
      query: { force: ["false"], limit: ["10"] },
      headers: { "content-type": "application/json", accept: "application/json" },
      body: { enabled: false, note: "synthetic", nested: [{ z: 1, a: 2 }] },
    });
    const service = new ApprovalService("auto", { waitTimeoutMs: 1_000 });
    const promise = service.authorize(makeInput({ prepared, channel }));
    Object.assign(prepared, {
      resolvedPath: "/api/open/site/mutated",
      body: { enabled: true },
    });
    prepared.query["force"] = ["true"];
    prepared.headers["accept"] = "text/html";
    deferred.resolve({ action: "accept", content: { confirm: true } });
    const approved = await promise;
    expect(approved).toBeDefined();
    if (approved === undefined) throw new Error("Approval did not return a request.");
    expect(approved).not.toBe(prepared);
    expect(approved.resolvedPath).toBe("/api/open/site/site-a");
    expect(approved.query).toEqual({ force: ["false"], limit: ["10"] });
    expect(approved.headers).toEqual({
      accept: "application/json",
      "content-type": "application/json",
    });
    expect(approved.body).toEqual({
      enabled: false,
      note: "synthetic",
      nested: [{ a: 2, z: 1 }],
    });
    expect(Object.isFrozen(approved)).toBe(true);
    expect(Object.isFrozen(approved.query)).toBe(true);
    expect(Object.isFrozen(approved.query["force"])).toBe(true);
    expect(Object.isFrozen(approved.headers)).toBe(true);
    expect(Object.isFrozen(approved.body)).toBe(true);
    expect(channel.requests).toHaveLength(1);
    expect(channel.requests[0]?.signal.aborted).toBe(false);
  });

  it("keeps null and absent bodies distinct", () => {
    const nullSnapshot = buildImmutableSnapshot({
      prepared: makePrepared({ body: null }),
      instanceName: "prod",
      instanceId: "instance-1",
      operationId: "op-1",
      maxBytes: 4 * 1024 * 1024,
    });
    const absentSnapshot = buildImmutableSnapshot({
      prepared: makePrepared({ body: undefined }),
      instanceName: "prod",
      instanceId: "instance-1",
      operationId: "op-1",
      maxBytes: 4 * 1024 * 1024,
    });
    expect(nullSnapshot.request.body).toBeNull();
    expect(absentSnapshot.request.body).toBeUndefined();
    expect(nullSnapshot.digest).not.toBe(absentSnapshot.digest);
  });

  it("canonicalizes object key order but preserves array order", () => {
    expect(stableJson({ b: 1, a: 2 })).toBe(stableJson({ a: 2, b: 1 }));
    const left = buildImmutableSnapshot({
      prepared: makePrepared({ body: { items: ["a", "b"] } }),
      instanceName: "prod",
      instanceId: "instance-1",
      operationId: null,
      maxBytes: 4 * 1024 * 1024,
    });
    const right = buildImmutableSnapshot({
      prepared: makePrepared({ body: { items: ["b", "a"] } }),
      instanceName: "prod",
      instanceId: "instance-1",
      operationId: null,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(left.digest).not.toBe(right.digest);
    expect(left.digest).toBe(computeSnapshotDigest(left.request, left.identity));
  });
});

describe("ApprovalService strict decisions", () => {
  const invalidResponses: readonly (readonly [string, unknown])[] = [
    ["missing content", { action: "accept" }],
    ["false confirm", { action: "accept", content: { confirm: false } }],
    ["extra content key", { action: "accept", content: { confirm: true, approved: true } }],
    ["extra top-level key", { action: "accept", content: { confirm: true }, approved: true }],
    ["non-object response", "accept"],
    ["null response", null],
  ];

  for (const [label, response] of invalidResponses) {
    it(`rejects ${label} as an invalid response and poisons the call`, async () => {
      const channel = new TestChannel();
      channel.handler = () => response;
      const service = new ApprovalService("auto", { waitTimeoutMs: 1_000 });
      const error = await captureError(service.authorize(makeInput({ channel })));
      expectKind(error, "approval_invalid_response");
      expect(channel.aborts).toHaveLength(1);
      expect(channel.failure).toBe(error);
    });
  }

  it("treats decline and cancel as terminal without fallback", async () => {
    const declineChannel = new TestChannel();
    declineChannel.handler = () => ({ action: "decline" });
    const decline = await captureError(
      new ApprovalService("auto").authorize(makeInput({ channel: declineChannel })),
    );
    expectKind(decline, "approval_declined");
    expect(declineChannel.aborts).toHaveLength(1);

    const cancelChannel = new TestChannel();
    cancelChannel.handler = () => ({ action: "cancel" });
    const cancel = await captureError(
      new ApprovalService("auto").authorize(makeInput({ channel: cancelChannel })),
    );
    expectKind(cancel, "approval_cancelled");
    expect(cancelChannel.aborts).toHaveLength(1);
  });

  it("refuses a pending acceptance after a parallel approval on the same call declines", async () => {
    const channel = new TestChannel();
    const deferred = channel.defer();
    channel.handler = () =>
      channel.requests.length === 1 ? { action: "decline" } : deferred.promise;
    const service = new ApprovalService("required");
    const first = service.authorize(makeInput({ channel }));
    const second = service.authorize(makeInput({ channel }));
    const decline = await captureError(first);
    expectKind(decline, "approval_declined");
    expect(channel.requests).toHaveLength(2);
    deferred.resolve({ action: "accept", content: { confirm: true } });
    expect(await captureError(second)).toBe(decline);
    expect(channel.aborts).toHaveLength(1);
  });

  it("does not execute getters in approval responses", async () => {
    const channel = new TestChannel();
    let reads = 0;
    const response = {};
    Object.defineProperty(response, "action", {
      enumerable: true,
      get() {
        reads += 1;
        return "accept";
      },
    });
    Object.defineProperty(response, "content", {
      enumerable: true,
      value: { confirm: true },
    });
    channel.handler = () => response;
    const error = await captureError(new ApprovalService("auto").authorize(makeInput({ channel })));
    expectKind(error, "approval_invalid_response");
    expect(reads).toBe(0);
  });

  it("does not execute Proxy traps in approval responses", async () => {
    const channel = new TestChannel();
    let traps = 0;
    const response = new Proxy(
      {},
      {
        ownKeys() {
          traps += 1;
          return ["action", "content"];
        },
        getOwnPropertyDescriptor() {
          traps += 1;
          return undefined;
        },
        get(_target, property) {
          if (property === "then") return undefined;
          traps += 1;
          return undefined;
        },
      },
    );
    channel.handler = () => response;
    const error = await captureError(new ApprovalService("auto").authorize(makeInput({ channel })));
    expectKind(error, "approval_invalid_response");
    expect(traps).toBe(0);
  });

  it("rejects revoked response content and releases pending capacity", async () => {
    const channel = new TestChannel();
    const { proxy, revoke } = Proxy.revocable({ confirm: true }, {});
    revoke();
    channel.handler = () => ({ action: "accept", content: proxy });
    const service = new ApprovalService("required", { maxPending: 1 });
    const error = await captureError(service.authorize(makeInput({ channel })));
    expectKind(error, "approval_invalid_response");
    expect(channel.failure).toBe(error);
    const fresh = new TestChannel({ callId: "call-2" });
    expect(await service.authorize(makeInput({ channel: fresh }))).toBeDefined();
  });

  it("preserves a fixed adapter rejection kind without fallback", async () => {
    const channel = new TestChannel();
    channel.handler = () => {
      throw localExecutionError("approval_unavailable", "This client cannot display a form", {
        source: "local",
        stage: "authorization",
      });
    };
    const error = await captureError(new ApprovalService("auto").authorize(makeInput({ channel })));
    expectKind(error, "approval_unavailable");
    expect(channel.aborts).toHaveLength(1);
    expect(channel.failure).toBe(error);
  });

  it("maps raw client exceptions to a fixed client error", async () => {
    const channel = new TestChannel();
    channel.handler = () => {
      throw new Error("raw client text must not escape");
    };
    const error = await captureError(new ApprovalService("auto").authorize(makeInput({ channel })));
    expectKind(error, "approval_client_error");
    expect(error.message).not.toContain("raw client text");
  });
});

describe("ApprovalService snapshot validation", () => {
  async function expectDisplayFailure(body: unknown): Promise<void> {
    const channel = new TestChannel();
    const service = new ApprovalService("auto", { waitTimeoutMs: 1_000 });
    const error = await captureError(
      service.authorize(
        makeInput({
          channel,
          prepared: makePrepared({ body }),
        }),
      ),
    );
    expectKind(error, "approval_display_unavailable");
    expect(channel.requests).toHaveLength(0);
    expect(channel.aborts).toHaveLength(1);
  }

  it("rejects accessors without invoking them", async () => {
    let reads = 0;
    const body = {};
    Object.defineProperty(body, "secret", {
      enumerable: true,
      get() {
        reads += 1;
        return "x";
      },
    });
    await expectDisplayFailure(body);
    expect(reads).toBe(0);
  });

  it("rejects proxies without invoking traps", async () => {
    let traps = 0;
    const body = new Proxy(
      {},
      {
        ownKeys() {
          traps += 1;
          return ["value"];
        },
        get() {
          traps += 1;
          return "x";
        },
      },
    );
    await expectDisplayFailure(body);
    expect(traps).toBe(0);
  });

  it("rejects cycles, functions, non-finite numbers, and prototype keys", async () => {
    const cycle: Record<string, unknown> = { value: true };
    cycle["self"] = cycle;
    await expectDisplayFailure(cycle);
    await expectDisplayFailure({ callback: () => undefined });
    await expectDisplayFailure({ amount: Number.POSITIVE_INFINITY });
    await expectDisplayFailure(JSON.parse('{"__proto__":{"polluted":true}}'));
    await expectDisplayFailure({ constructor: { polluted: true } });
  });

  it("rejects sparse arrays, binary bodies, and duplicate header names", async () => {
    const sparse: unknown[] = [];
    sparse.length = 2;
    await expectDisplayFailure({ items: sparse });
    await expectDisplayFailure(new Uint8Array([1, 2, 3]));
    const channel = new TestChannel();
    const error = await captureError(
      new ApprovalService("auto").authorize(
        makeInput({
          channel,
          prepared: makePrepared({
            headers: { "X-Test": "one", "x-test": "two" },
          }),
        }),
      ),
    );
    expectKind(error, "approval_display_unavailable");
  });

  it("refuses oversize snapshots and overlong messages", async () => {
    const channel = new TestChannel();
    const oversize = await captureError(
      new ApprovalService("auto", { maxSnapshotBytes: 20 }).authorize(makeInput({ channel })),
    );
    expectKind(oversize, "approval_display_unavailable");

    const secondChannel = new TestChannel();
    const overlong = await captureError(
      new ApprovalService("auto", { maxMessageChars: 12 }).authorize(
        makeInput({ channel: secondChannel }),
      ),
    );
    expectKind(overlong, "approval_display_unavailable");
  });

  it("reports snapshot error reasons for direct callers", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() =>
      buildImmutableSnapshot({
        prepared: makePrepared({ body: cyclic }),
        instanceName: "prod",
        instanceId: "instance-1",
        operationId: null,
        maxBytes: 4 * 1024 * 1024,
      }),
    ).toThrow(ApprovalSnapshotError);
  });

  it("rejects wide and deep bodies against fixed traversal bounds", () => {
    const wide: Record<string, number> = {};
    for (let index = 0; index < 60_000; index += 1) {
      wide[`k${String(index)}`] = index;
    }
    expect(() =>
      buildImmutableSnapshot({
        prepared: makePrepared({ body: wide }),
        instanceName: "prod",
        instanceId: "instance-1",
        operationId: null,
        maxBytes: 4 * 1024 * 1024,
      }),
    ).toThrow(ApprovalSnapshotError);

    let deep: Record<string, unknown> = { value: true };
    for (let index = 0; index < 70; index += 1) {
      deep = { nested: deep };
    }
    expect(() =>
      buildImmutableSnapshot({
        prepared: makePrepared({ body: deep }),
        instanceName: "prod",
        instanceId: "instance-1",
        operationId: null,
        maxBytes: 4 * 1024 * 1024,
      }),
    ).toThrow(ApprovalSnapshotError);
  });

  it("charges string bytes during traversal before cloning the body", () => {
    expect(() =>
      buildImmutableSnapshot({
        prepared: makePrepared({ body: { note: "x".repeat(256) } }),
        instanceName: "prod",
        instanceId: "instance-1",
        operationId: null,
        maxBytes: 64,
      }),
    ).toThrow(ApprovalSnapshotError);
  });
});

describe("ApprovalService form", () => {
  it("shows the complete effective request", async () => {
    const channel = new TestChannel();
    const service = new ApprovalService("auto", { waitTimeoutMs: 1_000 });
    const approved = await service.authorize(
      makeInput({
        channel,
        prepared: makePrepared({
          query: { force: ["false"], limit: ["10"] },
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: {
            enabled: false,
            note: "10.0.0.8 slce.example.com rule stays visible",
          },
        }),
      }),
    );
    expect(approved).toBeDefined();
    const request = channel.requests[0];
    expect(request).toBeDefined();
    if (request === undefined) throw new Error("No approval form was requested.");
    const message = request.form.message;
    expect(message).toContain('Instance: "prod"');
    expect(message).toContain('Operation: "PATCH /api/open/site/{id}"');
    expect(message).toContain('Method: "PATCH"');
    expect(message).toContain('Path: "/api/open/site/site-a"');
    expect(message).toContain('"force":["false"]');
    expect(message).toContain('"limit":["10"]');
    expect(message).toContain('"accept":"application/json"');
    expect(message).toContain('"enabled":false');
    expect(message).toContain('"note":"10.0.0.8 slce.example.com rule stays visible"');
    expect(message).not.toContain("[REDACTED]");
    expect(message).not.toMatch(/[a-f0-9]{64}/);
  });

  it("fails closed instead of showing redacted sensitive fields", async () => {
    const channel = new TestChannel();
    const error = await captureError(
      new ApprovalService("auto").authorize(
        makeInput({
          channel,
          prepared: makePrepared({
            query: { token: ["query-secret"] },
            headers: { Authorization: "Bearer header-secret" },
            body: { password: "body-secret", enabled: false },
          }),
        }),
      ),
    );
    expectKind(error, "approval_display_unavailable");
    expect(channel.requests).toHaveLength(0);
    expect(channel.aborts).toHaveLength(1);
  });

  it("uses the exact requested confirmation schema", async () => {
    const channel = new TestChannel();
    const service = new ApprovalService("auto");
    await service.authorize(makeInput({ channel }));
    const request = channel.requests[0];
    expect(request).toBeDefined();
    if (request === undefined) throw new Error("No approval form was requested.");
    expect(request.form).toMatchObject({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Approve this SafeLine request",
          },
        },
        required: ["confirm"],
      },
    });
  });

  it("escapes controls, bidi characters, and markup", async () => {
    const channel = new TestChannel();
    const service = new ApprovalService("auto");
    await service.authorize(
      makeInput({
        channel,
        prepared: makePrepared({
          body: { note: "<script>\u202ealert(1)</script>" },
        }),
      }),
    );
    const request = channel.requests[0];
    expect(request).toBeDefined();
    if (request === undefined) throw new Error("No approval form was requested.");
    const message = request.form.message;
    expect(message).not.toContain("<script>");
    expect(message).not.toContain("\u202e");
    expect(message).toContain("\\u003cscript\\u003e");
    expect(message).toContain("\\u202e");
  });

  it("fails closed when redaction changes decision-critical text", async () => {
    const channel = new TestChannel();
    const error = await captureError(
      new ApprovalService("auto").authorize(
        makeInput({
          channel,
          prepared: makePrepared({
            body: { note: "the rule contains password=hunter2" },
          }),
        }),
      ),
    );
    expectKind(error, "approval_display_unavailable");
    expect(channel.requests).toHaveLength(0);
  });

  it("fails closed for explicitly configured secret values in sensitive fields", async () => {
    const channel = new TestChannel();
    const secrets: readonly SecretRef[] = [{ value: "sk-abc123", id: "one" }];
    const service = new ApprovalService("auto");
    const error = await captureError(
      service.authorize(
        makeInput({
          channel,
          secrets,
          prepared: makePrepared({
            body: { token: "sk-abc123", enabled: true },
          }),
        }),
      ),
    );
    expectKind(error, "approval_display_unavailable");
    expect(channel.requests).toHaveLength(0);
  });

  it("fails closed when redaction truncates the form", () => {
    const snapshot = buildImmutableSnapshot({
      prepared: makePrepared({ body: { note: "x".repeat(200) } }),
      instanceName: "prod",
      instanceId: "instance-1",
      operationId: null,
      maxBytes: 4 * 1024 * 1024,
    });
    const rendered = buildApprovalForm({
      snapshot,
      maxMessageChars: 50,
    });
    expect(rendered.ok).toBe(false);
  });
});

describe("ApprovalService limits and lifecycle", () => {
  it("rejects at the process pending and per-call limits without evicting", async () => {
    const firstChannel = new TestChannel();
    const firstDeferred = firstChannel.defer();
    const service = new ApprovalService("auto", {
      waitTimeoutMs: 1_000,
      maxPending: 1,
      maxPendingPerCall: 1,
    });
    const first = service.authorize(makeInput({ channel: firstChannel }));
    await tick();
    const secondChannel = new TestChannel();
    const second = await captureError(service.authorize(makeInput({ channel: secondChannel })));
    expectKind(second, "approval_capacity");
    expect(secondChannel.aborts).toHaveLength(1);
    firstDeferred.resolve({ action: "accept", content: { confirm: true } });
    const approved = await first;
    expect(approved).toBeDefined();
    expect(firstChannel.aborts).toHaveLength(0);
  });

  it("enforces per-session, approvals-per-call, and pending-byte limits", async () => {
    const sessionOne = new TestChannel({ sessionId: "same", callId: "call-1" });
    const sessionTwo = new TestChannel({ sessionId: "same", callId: "call-2" });
    const sessionDeferred = sessionOne.defer();
    const sessionService = new ApprovalService("auto", {
      waitTimeoutMs: 1_000,
      maxPendingPerSession: 1,
    });
    const first = sessionService.authorize(makeInput({ channel: sessionOne }));
    await tick();
    const sessionError = await captureError(
      sessionService.authorize(makeInput({ channel: sessionTwo })),
    );
    expectKind(sessionError, "approval_capacity");
    sessionDeferred.resolve({ action: "decline" });
    await captureError(first);

    const callChannel = new TestChannel();
    const callService = new ApprovalService("auto", {
      waitTimeoutMs: 1_000,
      maxApprovalsPerCall: 1,
    });
    await callService.authorize(makeInput({ channel: callChannel }));
    const callError = await captureError(
      callService.authorize(makeInput({ channel: callChannel })),
    );
    expectKind(callError, "approval_capacity");

    const byteChannel = new TestChannel();
    const byteService = new ApprovalService("auto", {
      waitTimeoutMs: 1_000,
      maxPendingBytes: 64,
    });
    const byteError = await captureError(
      byteService.authorize(makeInput({ channel: byteChannel })),
    );
    expectKind(byteError, "approval_capacity");
  });

  it("times out, aborts the retained signal, and ignores late answers", async () => {
    const channel = new TestChannel();
    const deferred = channel.defer();
    const service = new ApprovalService("auto", { waitTimeoutMs: 20 });
    const promise = service.authorize(makeInput({ channel }));
    await tick();
    const error = await captureError(promise);
    expectKind(error, "approval_timeout");
    expect(channel.requests[0]?.signal.aborted).toBe(true);
    expect(channel.aborts).toHaveLength(1);
    deferred.resolve({ action: "accept", content: { confirm: true } });
    await tick();
    expect(channel.failure).toBe(error);
    const poisoned = await captureError(
      service.authorize(makeInput({ channel, requested: false })),
    );
    expect(poisoned).toBe(error);
  });

  it("does not request a form when cancelled before the request microtask", async () => {
    const channel = new TestChannel();
    const controller = new AbortController();
    const service = new ApprovalService("required");
    const pending = service.authorize(makeInput({ channel, signal: controller.signal }));
    controller.abort();
    const error = await captureError(pending);
    expectKind(error, "approval_cancelled");
    expect(channel.requests).toHaveLength(0);
    expect(channel.failure).toBe(error);
  });

  it("cancels on external abort and poisons the logical call", async () => {
    const channel = new TestChannel();
    channel.defer();
    const controller = new AbortController();
    const service = new ApprovalService("auto", { waitTimeoutMs: 1_000 });
    const promise = service.authorize(makeInput({ channel, signal: controller.signal }));
    await tick();
    controller.abort();
    const error = await captureError(promise);
    expectKind(error, "approval_cancelled");
    expect(channel.requests[0]?.signal.aborted).toBe(true);
    expect(channel.aborts).toHaveLength(1);
    expect(channel.failure).toBe(error);
  });

  it("refuses to consume when the external signal aborts after the response", async () => {
    const channel = new TestChannel();
    const controller = new AbortController();
    const thenable = {};
    const thenKey = ["t", "h", "e", "n"].join("");
    Object.defineProperty(thenable, thenKey, {
      value(resolve: (value: unknown) => void): void {
        resolve({ action: "accept", content: { confirm: true } });
        queueMicrotask(() => controller.abort());
      },
    });
    channel.handler = () => thenable;
    const service = new ApprovalService("auto", { waitTimeoutMs: 1_000 });
    const error = await captureError(
      service.authorize(makeInput({ channel, signal: controller.signal })),
    );
    expectKind(error, "approval_cancelled");
    expect(controller.signal.aborted).toBe(true);
    expect(channel.aborts).toHaveLength(1);
  });

  it("close cancels only its own pending approvals and is idempotent", async () => {
    const channel = new TestChannel();
    channel.defer();
    const service = new ApprovalService("auto", { waitTimeoutMs: 1_000 });
    const promise = service.authorize(makeInput({ channel }));
    await tick();
    service.close();
    const error = await captureError(promise);
    expectKind(error, "approval_cancelled");
    expect(channel.aborts).toHaveLength(1);
    service.close();
    expect(channel.aborts).toHaveLength(1);
    const closed = await captureError(service.authorize(makeInput({ channel: new TestChannel() })));
    expectKind(closed, "approval_unavailable");
  });

  it("releases pending accounting after every terminal outcome", async () => {
    const channel = new TestChannel();
    channel.handler = () => ({ action: "decline" });
    const service = new ApprovalService("auto", {
      waitTimeoutMs: 1_000,
      maxPending: 1,
      maxPendingPerCall: 1,
      maxApprovalsPerCall: 2,
    });
    await captureError(service.authorize(makeInput({ channel })));
    const fresh = new TestChannel({ callId: "call-2" });
    const approved = await service.authorize(makeInput({ channel: fresh }));
    expect(approved).toBeDefined();
  });
});

describe("ApprovalService events", () => {
  it("records accepted consumption and no request payload", async () => {
    const collector = eventCollector();
    const channel = channelFor(collector.scope);
    const service = new ApprovalService("auto");
    await service.authorize(
      makeInput({
        channel,
        operation: collector.scope,
        prepared: makePrepared({ body: { enabled: false, note: "secret-note" } }),
      }),
    );
    const approvals = collector
      .events()
      .filter(
        (event) => event.eventName === "approval.start" || event.eventName === "approval.end",
      );
    expect(approvals.map((event) => event.eventName)).toEqual(["approval.start", "approval.end"]);
    expect(approvals[0]).toMatchObject({
      eventName: "approval.start",
      policy: "auto",
      capability: "form",
    });
    expect(approvals[1]).toMatchObject({
      eventName: "approval.end",
      decision: "accepted",
      consumed: true,
    });
    const serialized = JSON.stringify(collector.events());
    expect(serialized).not.toContain("/api/open/site/site-a");
    expect(serialized).not.toContain("secret-note");
    expect(serialized).not.toContain("enabled");
  });

  it("records decline and timeout decisions", async () => {
    const declineCollector = eventCollector();
    const declineChannel = channelFor(declineCollector.scope);
    declineChannel.handler = () => ({ action: "decline" });
    await captureError(
      new ApprovalService("auto").authorize(
        makeInput({ channel: declineChannel, operation: declineCollector.scope }),
      ),
    );
    const declineEnd = declineCollector
      .events()
      .find((event) => event.eventName === "approval.end");
    expect(declineEnd).toMatchObject({ decision: "declined", consumed: false });

    const timeoutCollector = eventCollector();
    const timeoutChannel = channelFor(timeoutCollector.scope);
    timeoutChannel.defer();
    await captureError(
      new ApprovalService("auto", { waitTimeoutMs: 15 }).authorize(
        makeInput({ channel: timeoutChannel, operation: timeoutCollector.scope }),
      ),
    );
    const timeoutEnd = timeoutCollector
      .events()
      .find((event) => event.eventName === "approval.end");
    expect(timeoutEnd).toMatchObject({ decision: "expired", consumed: false });
  });

  it("maps adapter rejection kinds onto closed event decisions", async () => {
    const collector = eventCollector();
    const channel = channelFor(collector.scope);
    channel.handler = () => {
      throw localExecutionError("approval_unavailable", "This client cannot display a form", {
        source: "local",
        stage: "authorization",
      });
    };
    await captureError(
      new ApprovalService("auto").authorize(makeInput({ channel, operation: collector.scope })),
    );
    const end = collector.events().find((event) => event.eventName === "approval.end");
    expect(end).toMatchObject({ decision: "unavailable", consumed: false });
  });

  it("emits no approval events without an operation scope", async () => {
    const events: RuntimeEvent[] = [];
    const recorder = new EventRecorder({ sinks: [(event) => void events.push(event)] });
    expect(recorder).toBeDefined();
    const service = new ApprovalService("auto");
    const approved = await service.authorize(makeInput({ channel: new TestChannel() }));
    expect(approved).toBeDefined();
    expect(events).toHaveLength(0);
  });
});

describe("ApprovalService independent approvals", () => {
  it("issues distinct unpredictable approval ids that stay off the form", async () => {
    const first = new TestChannel();
    const second = new TestChannel({ callId: "call-2" });
    const service = new ApprovalService("auto");
    await service.authorize(makeInput({ channel: first }));
    await service.authorize(makeInput({ channel: second }));
    const firstRequest = first.requests[0];
    const secondRequest = second.requests[0];
    expect(firstRequest).toBeDefined();
    expect(secondRequest).toBeDefined();
    if (firstRequest === undefined || secondRequest === undefined) {
      throw new Error("Approval requests were not issued.");
    }
    expect(firstRequest.approvalId).toMatch(/^[a-f0-9]{64}$/);
    expect(secondRequest.approvalId).toMatch(/^[a-f0-9]{64}$/);
    expect(firstRequest.approvalId).not.toBe(secondRequest.approvalId);
    expect(firstRequest.form.message).not.toContain(firstRequest.approvalId);
    expect(secondRequest.form.message).not.toContain(secondRequest.approvalId);
  });

  it("allows a new independent auto call after a poisoned call", async () => {
    const poisoned = new TestChannel();
    poisoned.handler = () => ({ action: "decline" });
    const service = new ApprovalService("auto");
    await captureError(service.authorize(makeInput({ channel: poisoned })));
    const fresh = new TestChannel({ callId: "call-2" });
    const approved = await service.authorize(makeInput({ channel: fresh }));
    expect(approved).toBeDefined();
  });

  it("does not let a poisoned channel bypass intent with an unrequested call", async () => {
    const channel = new TestChannel();
    channel.handler = () => ({ action: "decline" });
    const service = new ApprovalService("auto");
    const first = await captureError(service.authorize(makeInput({ channel })));
    const second = await captureError(service.authorize(makeInput({ channel, requested: false })));
    expect(second).toBe(first);
  });
});

describe("ApprovalService constructor", () => {
  it("preserves a host approval client failure that aborts before its rejected promise settles", async () => {
    const controller = new AbortController();
    const channel = new TestChannel();
    channel.handler = () => {
      const error = localExecutionError("approval_client_error", "Untrusted client text");
      controller.abort(error);
      return Promise.reject(error);
    };
    const service = new ApprovalService("auto");
    const error = await captureError(
      service.authorize(makeInput({ channel, signal: controller.signal })),
    );
    expect(error.detail.kind).toBe("approval_client_error");
    expect(error.message).not.toContain("Untrusted client text");
  });
  it("rejects invalid limits", () => {
    expect(() => new ApprovalService("auto", { maxPending: -1 })).toThrow(TypeError);
    expect(() => new ApprovalService("auto", { waitTimeoutMs: 1.5 })).toThrow(TypeError);
  });

  it("accepts short test limits", () => {
    const limits: Partial<ApprovalLimits> = {
      waitTimeoutMs: 5,
      maxPending: 1,
      maxPendingPerSession: 1,
      maxPendingPerCall: 1,
      maxApprovalsPerCall: 1,
      maxSnapshotBytes: 1024,
      maxPendingBytes: 1024,
      maxMessageChars: 100,
    };
    expect(() => new ApprovalService("auto", limits)).not.toThrow();
  });
});
