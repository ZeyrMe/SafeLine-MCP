import {
  Client,
  type ClientCapabilities,
  type ElicitResult,
  specTypeSchemas,
  withInputRequired,
} from "@modelcontextprotocol/client";
import {
  type CallToolResult,
  InMemoryTransport,
  Server,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { ApprovalChannel, ApprovalForm } from "../../src/approval/contracts.js";
import { parseCliArgs } from "../../src/cli/config.js";
import { isApiExecutionError, localExecutionError } from "../../src/execution/results.js";
import { InstanceManager } from "../../src/instances/manager.js";
import type { RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder } from "../../src/observability/record.js";
import { ApprovalConnection, type ApprovalWork } from "../../src/server/approval.js";
import { operationWork } from "../../src/server/call-lifecycle.js";
import { prepareConnection } from "../../src/server/connection.js";
import { ToolCallTracker } from "../../src/server/tool-call-tracker.js";

const FORM: ApprovalForm = {
  mode: "form",
  message: "Approve the synthetic operation",
  requestedSchema: {
    type: "object",
    properties: {
      confirm: { type: "boolean", title: "Confirm" },
    },
    required: ["confirm"],
  },
};

interface Counts {
  start: number;
  deliver: number;
  abandon: number;
  effect: number;
}

interface PairOptions {
  readonly capabilities?: ClientCapabilities;
  readonly testLogicalTimeoutMs?: number;
  readonly maxJobs?: number;
  readonly decide?: (prompt: number) => ElicitResult | Promise<ElicitResult>;
}

interface Pair {
  readonly client: Client;
  readonly server: Server;
  readonly connection: ApprovalConnection;
  readonly counts: Counts;
  readonly prompts: unknown[];
  readonly channels: ApprovalChannel[];
  close(): Promise<void>;
}

function success(value: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

function failure(reason: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, reason }) }],
    structuredContent: { ok: false, reason },
  };
}

function isAccepted(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly action?: unknown }).action === "accept" &&
    (value as { readonly content?: { readonly confirm?: unknown } }).content?.confirm === true
  );
}

function scenarioOf(value: unknown): string {
  if (typeof value !== "object" || value === null) {
    return "single";
  }
  const scenario = (value as { readonly scenario?: unknown }).scenario;
  return typeof scenario === "string" ? scenario : "single";
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

async function createPair(options: PairOptions = {}): Promise<Pair> {
  const connection = new ApprovalConnection({
    ...(options.testLogicalTimeoutMs === undefined
      ? {}
      : { testLogicalTimeoutMs: options.testLogicalTimeoutMs }),
    ...(options.maxJobs === undefined ? {} : { maxJobs: options.maxJobs }),
  });
  const counts: Counts = { start: 0, deliver: 0, abandon: 0, effect: 0 };
  const prompts: unknown[] = [];
  const channels: ApprovalChannel[] = [];
  const capabilities = options.capabilities ?? { elicitation: { form: {} } };

  const server = new Server(
    { name: "approval-adapter-test", version: "1.0.0" },
    {
      capabilities: { tools: {} },
      inputRequired: { legacyShim: false },
      requestState: { verify: (state, ctx) => connection.verifyState(state, ctx) },
    },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "approval_probe",
        inputSchema: {
          type: "object",
          properties: { scenario: { type: "string" } },
        },
      },
    ],
  }));

  server.setRequestHandler("tools/call", async (request, ctx) => {
    const scenario = scenarioOf(request.params.arguments);
    const start = async (channel: ApprovalChannel, signal: AbortSignal): Promise<ApprovalWork> => {
      counts.start += 1;
      channels.push(channel);
      const work = (result: CallToolResult): ApprovalWork => ({
        result,
        deliver: () => {
          counts.deliver += 1;
        },
        abandon: () => {
          counts.abandon += 1;
        },
      });
      const approve = async (approvalId: string): Promise<CallToolResult> => {
        try {
          const decision = await channel.request(approvalId, FORM, signal);
          if (!isAccepted(decision)) {
            channel.abort(
              localExecutionError("approval_declined", "Approval was declined", {
                stage: "authorization",
              }),
            );
            return failure("declined");
          }
          counts.effect += 1;
          return success({ ok: true, effect: counts.effect, starts: counts.start });
        } catch (error) {
          if (isApiExecutionError(error)) {
            channel.abort(error);
          }
          return failure("approval-error");
        }
      };

      try {
        let result: CallToolResult;
        if (scenario === "parallel") {
          const results = await Promise.all([approve("first"), approve("second")]);
          result = results.every((entry) => entry.isError !== true)
            ? success({ ok: true, effect: counts.effect, starts: counts.start })
            : failure("approval-failed");
        } else if (scenario === "five") {
          const results = await Promise.all([
            approve("one"),
            approve("two"),
            approve("three"),
            approve("four"),
            approve("five"),
          ]);
          result = results.every((entry) => entry.isError !== true)
            ? success({ ok: true, effect: counts.effect, starts: counts.start })
            : failure("approval-failed");
        } else {
          result = await approve("first");
        }
        return work(result);
      } catch {
        return work(failure("script-failed"));
      }
    };

    return await connection.run(
      server,
      ctx,
      { name: request.params.name, arguments: request.params.arguments },
      start,
    );
  });

  const client = new Client(
    { name: "approval-adapter-client", version: "1.0.0" },
    {
      capabilities,
      inputRequired: { autoFulfill: false },
    },
  );
  client.setRequestHandler("elicitation/create", async (request) => {
    prompts.push(request.params);
    return options.decide === undefined
      ? { action: "accept" as const, content: { confirm: true } }
      : await options.decide(prompts.length - 1);
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    server,
    connection,
    counts,
    prompts,
    channels,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("ApprovalConnection legacy direct adapter", () => {
  it("keeps one start promise and delivers only the final result", async () => {
    const pair = await createPair();
    try {
      const result = await pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "single" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: true, effect: 1, starts: 1 });
      expect(pair.prompts).toHaveLength(1);
      expect(pair.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      await pair.close();
    }
  });

  it("serializes parallel approval requests and preserves keyed identity", async () => {
    const pair = await createPair();
    try {
      const result = await pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "parallel" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: true, effect: 2, starts: 1 });
      expect(pair.prompts).toHaveLength(2);
      expect(pair.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 2 });
    } finally {
      await pair.close();
    }
  });

  it("returns the original error result after a decline and poisons the channel", async () => {
    const pair = await createPair({
      decide: () => ({ action: "decline" }),
    });
    try {
      const original = pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "single" },
      });
      const result = await original;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, reason: "declined" });
      expect(pair.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 0 });
    } finally {
      await pair.close();
    }
  });

  it("gates a legacy form on the 2025-06-18 revision and form capability", async () => {
    const pair = await createPair({
      capabilities: { elicitation: { url: {} } },
    });
    try {
      const result = await pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "single" },
      });
      expect(result.isError).toBe(true);
      expect(pair.prompts).toHaveLength(0);
      expect(pair.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 0 });
    } finally {
      await pair.close();
    }
  });

  it("rejects a fifth pending approval without harming the four admitted", async () => {
    const pair = await createPair();
    try {
      const result = await pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "five" },
      });
      expect(result.isError).toBe(true);
      expect(pair.counts.deliver).toBe(1);
      expect(pair.counts.abandon).toBe(0);
      expect(pair.prompts.length).toBeLessThanOrEqual(1);
    } finally {
      await pair.close();
    }
  });

  it("abandons a held job on close without delivering a fake result", async () => {
    const gate: { release?: (value: ElicitResult) => void } = {};
    const pair = await createPair({
      decide: () =>
        new Promise<ElicitResult>((resolve) => {
          gate.release = resolve;
        }),
    });
    try {
      const pending = pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "single" },
      });
      await waitFor(() => pair.prompts.length === 1, "held elicitation");
      pair.connection.close();
      gate.release?.({ action: "accept", content: { confirm: true } });
      const outcome = await pending.then(
        (result) => ({ kind: "result" as const, result }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      if (outcome.kind === "result") {
        expect(outcome.result.isError).toBe(true);
      }
      await waitFor(() => pair.counts.abandon === 1, "abandon callback");
      expect(pair.counts.deliver).toBe(0);
      expect(pair.counts.abandon).toBe(1);
    } finally {
      await pair.close();
    }
  });

  it("aborts an active logical job with approval_cancelled when the request signal fires", async () => {
    const gate: { release?: (value: ElicitResult) => void } = {};
    const pair = await createPair({
      decide: () =>
        new Promise<ElicitResult>((resolve) => {
          gate.release = resolve;
        }),
    });
    try {
      const controller = new AbortController();
      const pending = pair.client.request(
        {
          method: "tools/call",
          params: {
            name: "approval_probe",
            arguments: { scenario: "single" },
          },
        },
        withInputRequired(specTypeSchemas.CallToolResult),
        { allowInputRequired: true, signal: controller.signal, timeout: 10_000 },
      );
      await waitFor(() => pair.prompts.length === 1, "held elicitation");
      controller.abort(new Error("synthetic client cancel"));
      await expect(pending).rejects.toThrow();
      gate.release?.({ action: "accept", content: { confirm: true } });
      await waitFor(() => pair.counts.abandon === 1, "abandon after active cancel");
      expect(pair.counts.deliver).toBe(0);
      expect(pair.channels[0]?.failure?.detail.kind).toBe("approval_cancelled");
      expect(pair.channels[0]?.failure?.detail).toMatchObject({
        source: "cancellation",
        stage: "request",
        dispatch: "unknown",
        outcome: "unknown",
        retry: { replay: "unknown" },
      });
    } finally {
      await pair.close();
    }
  });

  it("rejects a new job at capacity while leaving the existing job resumable", async () => {
    const gate: { release?: (value: ElicitResult) => void } = {};
    const pair = await createPair({
      maxJobs: 1,
      decide: () =>
        new Promise<ElicitResult>((resolve) => {
          gate.release = resolve;
        }),
    });
    try {
      const first = pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "single" },
      });
      await waitFor(() => pair.prompts.length === 1, "first elicitation");
      const second = await pair.client
        .callTool({
          name: "approval_probe",
          arguments: { scenario: "single" },
        })
        .then(
          (result) => ({ kind: "result" as const, result }),
          (error: unknown) => ({ kind: "error" as const, error }),
        );
      expect(second.kind === "error" || second.result.isError).toBe(true);
      gate.release?.({ action: "accept", content: { confirm: true } });
      const firstResult = await first;
      expect(firstResult.isError).not.toBe(true);
      expect(pair.counts.start).toBe(1);
    } finally {
      await pair.close();
    }
  });

  it("records notices without changing the accepted decision", async () => {
    const pair = await createPair();
    try {
      const result = await pair.client.callTool({
        name: "approval_probe",
        arguments: { scenario: "single" },
      });
      expect(result.isError).not.toBe(true);
      const channel = pair.channels[0];
      expect(channel).toBeDefined();
      channel?.notice("unavailable");
      channel?.notice("off");
      expect(channel?.notices()).toEqual({
        approvalUnavailable: true,
        approvalIgnored: true,
      });
      expect(Object.isFrozen(channel?.notices())).toBe(true);
    } finally {
      await pair.close();
    }
  });
});

describe("ApprovalConnection state hooks", () => {
  it("rejects invalid opaque state grammar and unknown state without consuming", async () => {
    const pair = await createPair();
    try {
      const ctx = {
        mcpReq: {
          method: "tools/call",
          envelope: {},
        },
      } as unknown as ServerContext;
      expect(() => pair.connection.verifyState("not-a-state", ctx)).toThrow(
        "Invalid or expired approval state",
      );
      const unknown = "A".repeat(43);
      expect(() => pair.connection.verifyState(unknown, ctx)).toThrow(
        "Invalid or expired approval state",
      );
    } finally {
      await pair.close();
    }
  });

  it("rejects unexpected approval input on non-approval tools", async () => {
    const pair = await createPair();
    try {
      const base = {
        mcpReq: {
          method: "tools/call",
          requestState: () => undefined,
          inputResponses: undefined,
          droppedInputResponseKeys: undefined,
        },
      } as unknown as ServerContext;
      const withState = {
        ...base,
        mcpReq: { ...base.mcpReq, requestState: () => "state" },
      } as ServerContext;
      expect(() => pair.connection.rejectUnexpectedInput(withState)).toThrow(
        "not valid for this tool",
      );
      const withResponses = {
        ...base,
        mcpReq: { ...base.mcpReq, inputResponses: { first: {} } },
      } as ServerContext;
      expect(() => pair.connection.rejectUnexpectedInput(withResponses)).toThrow(
        "not valid for this tool",
      );
      const withDropped = {
        ...base,
        mcpReq: { ...base.mcpReq, droppedInputResponseKeys: [] },
      } as ServerContext;
      expect(() => pair.connection.rejectUnexpectedInput(withDropped)).toThrow(
        "not valid for this tool",
      );
      expect(() => pair.connection.rejectUnexpectedInput(base)).not.toThrow();
    } finally {
      await pair.close();
    }
  });
});

const DIRECT_CAPABILITIES = { elicitation: { form: {} } };
const ACCEPT = { action: "accept" as const, content: { confirm: true as const } };

interface ManualRound {
  readonly requestState: string;
  readonly approvalId: string;
}

interface DirectPair {
  readonly connection: ApprovalConnection;
  readonly counts: Counts;
  readonly channels: ApprovalChannel[];
  run(
    ctx: ServerContext,
    options?: {
      readonly scenario?: string;
      readonly name?: string;
      readonly args?: unknown;
    },
  ): Promise<unknown>;
  finishIdle(): void;
  close(): void;
}

function requireRound(value: unknown): ManualRound {
  const record = asRecord(value, "input_required result");
  if (record["resultType"] !== "input_required") {
    throw new Error(`Unexpected manual round result: ${JSON.stringify(record).slice(0, 800)}`);
  }
  const requestState = record["requestState"];
  if (typeof requestState !== "string") {
    throw new Error("input_required result is missing requestState");
  }
  const requests = asRecord(record["inputRequests"], "inputRequests");
  const ids = Object.keys(requests);
  expect(ids).toHaveLength(1);
  const approvalId = ids[0];
  if (approvalId === undefined) {
    throw new Error("input_required result is missing an approval identifier");
  }
  return { requestState, approvalId };
}

function directServer(): Server {
  return {
    getNegotiatedProtocolVersion: () => "2026-07-28",
    getClientCapabilities: () => DIRECT_CAPABILITIES,
  } as unknown as Server;
}

function directContext(
  options: {
    readonly state?: string;
    readonly responses?: Record<string, unknown>;
    readonly dropped?: readonly string[];
    readonly signal?: AbortSignal;
    readonly sessionId?: string;
    readonly capabilities?: unknown;
    readonly method?: string;
  } = {},
): ServerContext {
  return {
    sessionId: options.sessionId ?? "direct-session",
    mcpReq: {
      method: options.method ?? "tools/call",
      envelope: {
        "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? DIRECT_CAPABILITIES,
      },
      requestState: () => options.state,
      ...(options.responses === undefined ? {} : { inputResponses: options.responses }),
      ...(options.dropped === undefined ? {} : { droppedInputResponseKeys: [...options.dropped] }),
      signal: options.signal ?? new AbortController().signal,
      send: async () => {
        throw new Error("unexpected legacy send in a modern test");
      },
    },
  } as unknown as ServerContext;
}

function createDirect(options: { readonly testLogicalTimeoutMs?: number } = {}): DirectPair {
  const connection = new ApprovalConnection(options);
  const server = directServer();
  const counts: Counts = { start: 0, deliver: 0, abandon: 0, effect: 0 };
  const channels: ApprovalChannel[] = [];
  let finishIdle: (() => void) | undefined;
  const idleGate = new Promise<void>((resolve) => {
    finishIdle = resolve;
  });

  return {
    connection,
    counts,
    channels,
    async run(ctx, runOptions = {}) {
      const scenario = runOptions.scenario ?? "single";
      const identity = {
        name: runOptions.name ?? "approval_probe",
        arguments: runOptions.args ?? { scenario },
      };
      return await connection.run(server, ctx, identity, async (channel, signal) => {
        counts.start += 1;
        channels.push(channel);
        const work = (result: CallToolResult): ApprovalWork => ({
          result,
          deliver: () => {
            counts.deliver += 1;
          },
          abandon: () => {
            counts.abandon += 1;
          },
        });
        const partial = (): CallToolResult => ({
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                reason: "approval-error",
                priorEffect: counts.effect,
              }),
            },
          ],
          structuredContent: {
            ok: false,
            reason: "approval-error",
            priorEffect: counts.effect,
          },
        });
        try {
          if (scenario === "partial") {
            counts.effect += 1;
          }
          const decision = await channel.request("first", FORM, signal);
          if (!isAccepted(decision)) {
            channel.abort(
              localExecutionError("approval_declined", "Approval was declined", {
                stage: "authorization",
              }),
            );
            return work(failure("declined"));
          }
          counts.effect += 1;
          if (scenario === "idle") {
            await idleGate;
          }
          return work(success({ ok: true, effect: counts.effect, starts: counts.start }));
        } catch (error) {
          if (isApiExecutionError(error)) {
            channel.abort(error);
          }
          return work(partial());
        }
      });
    },
    finishIdle() {
      finishIdle?.();
    },
    close() {
      finishIdle?.();
      connection.close();
    },
  };
}

describe("ApprovalConnection modern requestState lifecycle", () => {
  it("isolates probes and records each call once even when the delivery observer throws", async () => {
    const events: RuntimeEvent[] = [];
    const recorder = new EventRecorder({ sinks: [(event) => void events.push(event)] });
    const config = parseCliArgs(["--url", "https://fixture.invalid"], {
      SAFELINE_TOKEN: "fixture",
    });
    const manager = new InstanceManager(config.instances, { recorder });
    const callTracker = new ToolCallTracker();
    const deliveries: string[] = [];
    const works: ApprovalWork[] = [];
    function open(mode: "codemode" | "conventional") {
      const connection = prepareConnection(manager, { callTracker }, mode);
      const server = new Server(connection.identity, connection.settings);
      const host = connection.attach(server);
      const run = (ctx: ServerContext) =>
        host.calls.run(() =>
          host.runOperation(
            ctx,
            { name: "execute", arguments: {} },
            () => failure("rejected"),
            async (call, channel, signal) => {
              const accepted = await channel
                .request("first", FORM, signal)
                .then(isAccepted, () => false);
              const result = accepted ? success({ ok: true }) : failure("closed");
              const work = operationWork(call, result, {
                observeDelivery: (delivery) => {
                  deliveries.push(delivery);
                  throw new Error("Delivery observer failed");
                },
              });
              works.push(work);
              return work;
            },
          ),
        );
      return { server, run, verify: connection.settings.requestState.verify };
    }
    const probe = open("codemode");
    const live = open("conventional");
    try {
      const first = requireRound(await probe.run(directContext()));
      const second = requireRound(await live.run(directContext()));
      expect(events.map((event) => event.eventName)).toEqual(["call.start", "call.start"]);
      expect(() => live.verify(first.requestState, directContext())).toThrow(/Invalid or expired/);
      probe.server.onclose?.();
      expect(() => probe.verify(first.requestState, directContext())).toThrow(/Invalid or expired/);
      expect(live.verify(second.requestState, directContext())).toBe(second.requestState);
      await waitFor(() => deliveries.length === 1, "probe abandonment");
      const answer = directContext({
        state: second.requestState,
        responses: { [second.approvalId]: ACCEPT },
      });
      await expect(live.run(answer)).resolves.toEqual(success({ ok: true }));
      for (const work of works) {
        work.deliver();
        work.abandon();
      }
      expect(deliveries).toEqual(["response_discarded", "output_submitted"]);
      expect(events).toMatchObject([
        { eventName: "call.start" },
        { eventName: "call.start" },
        { eventName: "call.end", callId: events[0]?.callId, outcome: "cancelled" },
        { eventName: "output.end", callId: events[1]?.callId },
        { eventName: "call.end", callId: events[1]?.callId, outcome: "success" },
      ]);

      const pending = requireRound(await live.run(directContext()));
      const cancelled = directContext({
        state: pending.requestState,
        responses: { [pending.approvalId]: ACCEPT },
        signal: AbortSignal.abort(),
      });
      await expect(live.run(cancelled)).resolves.toEqual(failure("rejected"));
      await waitFor(() => deliveries.length === 3, "cancelled continuation");
      expect(deliveries[2]).toBe("response_discarded");
      expect(events.slice(5)).toMatchObject([
        { eventName: "call.start" },
        { eventName: "call.end", callId: events[5]?.callId, outcome: "cancelled" },
      ]);
    } finally {
      probe.server.onclose?.();
      live.server.onclose?.();
      await callTracker.close();
      await manager.close();
    }
  });

  it("never starts a cancelled call or accepts a cancelled continuation", async () => {
    const direct = createDirect();
    try {
      const signal = AbortSignal.abort();
      await expect(direct.run(directContext({ signal }))).rejects.toMatchObject({
        detail: { kind: "approval_cancelled", dispatch: "not-dispatched" },
      });
      expect(direct.counts.start).toBe(0);
      const round = requireRound(await direct.run(directContext()));
      const answer = { state: round.requestState, responses: { [round.approvalId]: ACCEPT } };
      await expect(direct.run(directContext({ ...answer, signal }))).rejects.toMatchObject({
        detail: { kind: "approval_cancelled" },
      });
      await expect(direct.run(directContext(answer))).rejects.toThrow(/Invalid or expired/);
      await waitFor(() => direct.counts.abandon === 1, "cancelled continuation");
      expect(direct.counts).toEqual({ start: 1, deliver: 0, abandon: 1, effect: 0 });
    } finally {
      direct.close();
    }
  });

  it("drains held work on connection close before finishing process shutdown", async () => {
    const callTracker = new ToolCallTracker();
    const connection = new ApprovalConnection({ callTracker });
    const cleanup = Promise.withResolvers<void>();
    const events: string[] = [];
    const identity = { name: "execute", arguments: {} };
    const first = await connection.run(
      directServer(),
      directContext(),
      identity,
      async (channel, signal) => {
        await channel.request("first", FORM, signal).catch(() => undefined);
        await cleanup.promise;
        return {
          result: failure("closed"),
          deliver: () => events.push("deliver"),
          abandon: () => events.push("abandon"),
        };
      },
    );
    requireRound(first);
    connection.close();
    const closing = callTracker.close().then(() => events.push("process.end"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    cleanup.resolve();
    await closing;
    expect(events).toEqual(["abandon", "process.end"]);
  });

  it("keeps the original summary and never recommends replay after an approved write times out", async () => {
    const connection = new ApprovalConnection({ testLogicalTimeoutMs: 100 });
    const identity = { name: "execute", arguments: {} };
    const events: string[] = [];
    const run = (context: ServerContext) =>
      connection.run(directServer(), context, identity, async (channel, signal) => {
        await channel.request("first", FORM, signal);
        events.push("POST");
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        const detail = isApiExecutionError(signal.reason) ? signal.reason.detail : undefined;
        return {
          result: { ...failure("expired"), structuredContent: { httpAttempts: 1, detail } },
          deliver: () => events.push("deliver"),
          abandon: () => events.push("abandon"),
        };
      });
    try {
      const round = requireRound(await run(directContext()));
      const final = await run(
        directContext({
          state: round.requestState,
          responses: { [round.approvalId]: ACCEPT },
        }),
      );
      expect(final).toMatchObject({
        isError: true,
        structuredContent: {
          httpAttempts: 1,
          detail: {
            kind: "timeout",
            stage: "request",
            dispatch: "unknown",
            outcome: "unknown",
            retry: { replay: "unknown" },
          },
        },
      });
      expect(events).toEqual(["POST", "deliver"]);
    } finally {
      connection.close();
    }
  });

  it("resumes one held job and delivers only its final result", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext()));
      expect(direct.counts).toMatchObject({ start: 1, deliver: 0, abandon: 0, effect: 0 });

      const final = (await direct.run(
        directContext({
          state: round.requestState,
          responses: { [round.approvalId]: ACCEPT },
        }),
      )) as CallToolResult;
      expect(final.isError).not.toBe(true);
      expect(final.structuredContent).toMatchObject({ ok: true, effect: 1, starts: 1 });
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("queues a host callback while the handler is idle without a live context", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext(), { scenario: "idle" }));
      const channel = direct.channels[0];
      if (channel === undefined) {
        throw new Error("approval channel was not created");
      }

      const queued = channel.request("second", FORM, new AbortController().signal);
      const next = requireRound(
        await direct.run(
          directContext({
            state: round.requestState,
            responses: { [round.approvalId]: ACCEPT },
          }),
          { scenario: "idle" },
        ),
      );
      const finalPromise = direct.run(
        directContext({
          state: next.requestState,
          responses: { [next.approvalId]: ACCEPT },
        }),
        { scenario: "idle" },
      );
      await expect(queued).resolves.toMatchObject(ACCEPT);
      direct.finishIdle();
      const final = (await finalPromise) as CallToolResult;
      expect(final.isError).not.toBe(true);
      expect(final.structuredContent).toMatchObject({ ok: true, effect: 1, starts: 1 });
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("does not consume the original state when verification rejects", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext()));
      expect(() => direct.connection.verifyState("A".repeat(43), directContext())).toThrow(
        /Invalid or expired approval state/,
      );
      expect(() =>
        direct.connection.verifyState(round.requestState, directContext({ method: "tools/list" })),
      ).toThrow(/Invalid or expired approval state/);
      expect(direct.counts).toMatchObject({ start: 1, deliver: 0, abandon: 0, effect: 0 });

      const final = (await direct.run(
        directContext({
          state: round.requestState,
          responses: { [round.approvalId]: ACCEPT },
        }),
      )) as CallToolResult;
      expect(final.structuredContent).toMatchObject({ ok: true, effect: 1, starts: 1 });
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("binds a held round to the tool, arguments, and session", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext()));
      const resume = {
        state: round.requestState,
        responses: { [round.approvalId]: ACCEPT },
      };
      await expect(direct.run(directContext(resume), { name: "other_tool" })).rejects.toThrow(
        /Invalid or expired approval state/,
      );
      await expect(
        direct.run(directContext(resume), { args: { scenario: "changed" } }),
      ).rejects.toThrow(/Invalid or expired approval state/);
      await expect(
        direct.run(directContext({ ...resume, sessionId: "other-session" })),
      ).rejects.toThrow(/Invalid or expired approval state/);
      expect(direct.counts).toMatchObject({ start: 1, deliver: 0, abandon: 0, effect: 0 });

      const final = (await direct.run(directContext(resume))) as CallToolResult;
      expect(final.structuredContent).toMatchObject({ ok: true, effect: 1, starts: 1 });
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("rejects replay of a consumed state without delivering again", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext()));
      const resume = {
        state: round.requestState,
        responses: { [round.approvalId]: ACCEPT },
      };
      expect(((await direct.run(directContext(resume))) as CallToolResult).isError).not.toBe(true);

      await expect(direct.run(directContext(resume))).rejects.toThrow(
        /Invalid or expired approval state/,
      );
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("delivers the original summary when responses contain an unexpected key", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext(), { scenario: "partial" }));
      const final = (await direct.run(
        directContext({
          state: round.requestState,
          responses: {
            [round.approvalId]: ACCEPT,
            unexpected: { action: "decline" },
          },
        }),
        { scenario: "partial" },
      )) as CallToolResult;
      expect(final.isError).toBe(true);
      expect(final.structuredContent).toMatchObject({
        ok: false,
        reason: "approval-error",
        priorEffect: 1,
      });
      expect(direct.channels[0]?.failure?.detail.kind).toBe("approval_invalid_response");
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("delivers the original summary when the SDK dropped a response key", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext(), { scenario: "partial" }));
      const final = (await direct.run(
        directContext({
          state: round.requestState,
          responses: { [round.approvalId]: ACCEPT },
          dropped: ["unexpected"],
        }),
        { scenario: "partial" },
      )) as CallToolResult;
      expect(final.isError).toBe(true);
      expect(final.structuredContent).toMatchObject({
        ok: false,
        reason: "approval-error",
        priorEffect: 1,
      });
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("delivers the original summary when the required response is missing", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext(), { scenario: "partial" }));
      const final = (await direct.run(directContext({ state: round.requestState, responses: {} }), {
        scenario: "partial",
      })) as CallToolResult;
      expect(final.isError).toBe(true);
      expect(final.structuredContent).toMatchObject({
        ok: false,
        reason: "approval-error",
        priorEffect: 1,
      });
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("delivers the original summary when an accept does not confirm", async () => {
    const direct = createDirect();
    try {
      const round = requireRound(await direct.run(directContext(), { scenario: "partial" }));
      const final = (await direct.run(
        directContext({
          state: round.requestState,
          responses: {
            [round.approvalId]: { action: "accept", content: { confirm: false } },
          },
        }),
        { scenario: "partial" },
      )) as CallToolResult;
      expect(final.isError).toBe(true);
      expect(final.structuredContent).toMatchObject({
        ok: false,
        reason: "approval-error",
        priorEffect: 1,
      });
      expect(direct.counts).toMatchObject({ start: 1, deliver: 1, abandon: 0, effect: 1 });
    } finally {
      direct.close();
    }
  });

  it("expires an idle held round into abandon without delivery", async () => {
    const direct = createDirect({ testLogicalTimeoutMs: 20 });
    try {
      const round = requireRound(await direct.run(directContext()));
      await waitFor(() => direct.counts.abandon === 1, "abandon after logical timeout");
      await expect(
        direct.run(
          directContext({
            state: round.requestState,
            responses: { [round.approvalId]: ACCEPT },
          }),
        ),
      ).rejects.toThrow(/Invalid or expired approval state/);
      expect(direct.counts).toMatchObject({ start: 1, deliver: 0, abandon: 1, effect: 0 });
    } finally {
      direct.close();
    }
  });
});
