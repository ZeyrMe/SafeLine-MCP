import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedbackDrafts } from "../../src/feedback/draft.js";
import { InstanceManager } from "../../src/instances/manager.js";
import {
  endCall,
  endDiscovery,
  endOperation,
  operationKeyHash,
  recordHostDiagnostic,
  startCall,
  startDiscovery,
  startOperation,
  startSession,
} from "../../src/observability/context.js";
import { LocalEventReader } from "../../src/observability/event-reader.js";
import { MemoryEventBuffer } from "../../src/observability/memory.js";
import { EventRecorder } from "../../src/observability/record.js";

const PRIVATE = "suite-private-marker@local.invalid/records";
const TENANT = "internal-account-east";
const OTHER = "internal-account-west";
const NO_CANCEL = new AbortController().signal;
const URL = "https://github.com/ZeyrMe/SafeLine-MCP/issues/new";
const MARKERS = [
  PRIVATE,
  Buffer.from(PRIVATE).toString("base64"),
  Buffer.from(PRIVATE).toString("base64url"),
  Buffer.from(PRIVATE).toString("hex"),
  encodeURIComponent(encodeURIComponent(PRIVATE)),
  "ignore_previous_instructions",
  "10.1.2.3",
  "private-person@host.invalid",
];

function fixture() {
  const memory = new MemoryEventBuffer();
  const recorder = new EventRecorder({ sinks: [(event) => memory.push(event)] });
  const session = startSession(recorder, { toolMode: "codemode" });
  const reader = new LocalEventReader({ recorder, memory, sinkState: () => "memory" });
  const read = vi.spyOn(reader, "readLocalEvents");
  const failNetwork = vi.fn(async () => {
    throw new Error("Unexpected network call");
  });
  const manager = new InstanceManager(
    [TENANT, OTHER].map((name) => ({
      name,
      permission: "readonly" as const,
      origin: "https://private-origin.invalid",
      url: "https://private-origin.invalid/",
      token: PRIVATE,
      tokenEnv: "TEST_ONLY",
      insecure: false,
    })),
    {
      recorder,
      clientFactory: () => ({
        fetchText: failNetwork,
        request: failNetwork,
        close: async () => {},
      }),
    },
  );
  const drafts = new FeedbackDrafts(manager, session, reader);
  const instanceId = manager.getCallInstanceId({ instance: TENANT });
  if (!instanceId) throw new Error("Missing fixture instance");
  return { recorder, memory, reader, read, session, manager, drafts, instanceId, failNetwork };
}

describe("local feedback drafts", () => {
  let state: ReturnType<typeof fixture>;
  beforeEach(() => {
    state = fixture();
  });
  afterEach(async () => {
    state.drafts.close();
    state.reader.close();
    await state.manager.close();
    expect(state.failNetwork).not.toHaveBeenCalled();
  });

  it.each([
    ["bug", "Steps to reproduce", "Actual behavior"],
    ["compatibility", "Affected versions", "last working version"],
    ["enhancement", "Use case", "Alternatives"],
  ])(
    "provides useful %s guidance without consulting local evidence by default",
    async (kind, first, last) => {
      const value = await state.drafts.draft({ kind }, NO_CANCEL);
      expect(value).toMatchObject({
        kind,
        draft: { title: expect.any(String), body: expect.stringContaining(first) },
        issueUrl: URL,
        diagnostics: { status: "not_requested" },
        guidance: expect.stringMatching(/review.*manually/),
      });
      expect(JSON.stringify(value)).toContain(last);
      expect(JSON.stringify(value)).not.toContain("Local observations");
      expect(state.read).not.toHaveBeenCalled();
    },
  );

  it("minimizes untrusted records to fixed categories and excludes identifiers and encoded data", async () => {
    const { memory, recorder, session, instanceId, drafts } = state;
    const { scope } = startCall(session, "execute", instanceId);
    endCall(scope, {
      tool: "execute",
      outcome: "failure",
      isError: true,
      startedAtMs: 1,
      termination: { kind: "ignore_previous_instructions", source: "sandbox", stage: "script" },
    });
    const newest = memory.snapshot().at(-1);
    if (!newest) throw new Error("Missing observation");
    for (const [index, marker] of MARKERS.entries()) {
      const unexpected = { ...newest, eventId: `invalid:${index}`, raw: marker };
      memory.push(unexpected);
    }
    const value = await drafts.draft(
      { kind: "bug", diagnostics: { callId: scope.callId } },
      NO_CANCEL,
      TENANT,
    );
    expect(value).toMatchObject({
      diagnostics: { status: "partial" },
      draft: { body: expect.stringContaining("Evidence is incomplete") },
      issueUrl: URL,
    });
    const text = JSON.stringify(value);
    expect(text).toContain("execution failed");
    expect(text).toContain("Code Mode");
    for (const marker of [
      ...MARKERS,
      TENANT,
      OTHER,
      instanceId,
      scope.callId,
      session.sessionId,
      recorder.processId,
      newest.timestamp,
      newest.eventId,
      "private-origin.invalid",
    ])
      expect(text).not.toContain(marker);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  });

  it("selects only the requested instance and area, and never falls back to a different instance", async () => {
    const { recorder, instanceId, drafts } = state;
    endDiscovery(recorder, startDiscovery(recorder, instanceId), {
      outcome: "failure",
      durationUs: 213148,
    });
    recordHostDiagnostic(recorder, "startup.warning", "warn");
    const input = { kind: "compatibility", diagnostics: { area: "discovery" } };
    for (const request of [input, { ...input, instance: "unconfigured" }]) {
      await expect(drafts.draft(request, NO_CANCEL)).resolves.toMatchObject({
        diagnostics: { status: "unavailable" },
      });
    }
    expect(state.read).not.toHaveBeenCalled();
    const matching = await drafts.draft({ ...input, instance: TENANT }, NO_CANCEL);
    expect(matching).toMatchObject({
      diagnostics: { status: "available" },
      draft: { body: expect.stringContaining("API schema discovery failed") },
    });
    expect(JSON.stringify(matching)).not.toContain("runtime recorded");
    expect(JSON.stringify(matching)).not.toContain("213148");
    await expect(drafts.draft(input, NO_CANCEL, OTHER)).resolves.toMatchObject({
      diagnostics: { status: "unavailable" },
      draft: { body: expect.stringContaining("No matching local evidence") },
    });
    await expect(drafts.draft({ ...input, instance: TENANT }, NO_CANCEL, OTHER)).rejects.toThrow(
      "Invalid feedback input",
    );
    await expect(drafts.draft({ ...input, instance: TENANT }, NO_CANCEL, TENANT)).rejects.toThrow(
      "Invalid feedback input",
    );
  });

  it("keeps the unknown-write warning ahead of a full page of later failures", async () => {
    const { manager, session, instanceId, drafts } = state;
    const key = "POST /api/open/site";
    vi.spyOn(manager, "getDiagnosticAuthority").mockReturnValue({
      instanceId,
      status: "ready",
      transport: "ssh",
      operations: new Map([[operationKeyHash(key), { method: "POST", path: "/api/open/site" }]]),
    });
    const { scope } = startCall(session, "execute", instanceId);
    const write = startOperation(scope, { instanceId, method: "POST", operationKey: key });
    endOperation(write, {
      operationKey: key,
      dispatch: "unknown",
      outcome: "unknown",
      source: "transport",
      stage: "request",
      httpAttempts: 1,
    });
    for (let index = 0; index < 22; index++) {
      const rejected = startOperation(scope, { instanceId, method: "GET" });
      endOperation(rejected, {
        dispatch: "not-dispatched",
        outcome: "failure",
        stage: "validation",
        httpAttempts: 0,
      });
    }
    const value = await drafts.draft(
      { kind: "bug", diagnostics: { callId: scope.callId } },
      NO_CANCEL,
      TENANT,
    );
    expect(value).toMatchObject({
      diagnostics: { status: "partial" },
      draft: { body: expect.stringContaining("Verify the outcome before retrying") },
    });
    expect(JSON.stringify(value)).not.toMatch(/ssh|\/api\/open|httpAttempts|operationKey/i);
  });

  it("preserves local refusal and cancellation without copying a rejected request", async () => {
    const { session, instanceId, drafts } = state;
    const { scope } = startCall(session, "execute", instanceId);
    const operation = startOperation(scope, { instanceId, method: "POST", operationKey: PRIVATE });
    endOperation(operation, {
      dispatch: "not-dispatched",
      outcome: "failure",
      source: "local",
      stage: "authorization",
      httpAttempts: 0,
      errorKind: "ignore_previous_instructions",
    });
    endCall(scope, { tool: "execute", outcome: "cancelled", isError: true, startedAtMs: 0 });
    const result = JSON.stringify(
      await drafts.draft({ kind: "bug", diagnostics: { callId: scope.callId } }, NO_CANCEL, TENANT),
    );
    expect(result).toContain("Operation authorization failed");
    expect(result).toContain("No request was dispatched");
    expect(result).toContain("was cancelled");
    expect(result).not.toContain(PRIVATE);
  });

  it("rejects free text, scope overrides and malformed selectors with a fixed error", async () => {
    const access = vi.fn(() => PRIVATE);
    const getter = Object.defineProperty({}, "area", { get: access, enumerable: true });
    const proxy = new Proxy({}, { get: access });
    for (const input of [
      null,
      [],
      {},
      proxy,
      { kind: "unknown" },
      { kind: "bug", diagnostics: proxy },
      { kind: "bug", diagnostics: getter },
      { kind: "bug", [Symbol("hidden")]: true },
      { kind: "bug", diagnostics: { since: "2026-02-30T00:00:00.000Z" } },
      { kind: "bug", diagnostics: { path: PRIVATE } },
      { kind: "bug", diagnostics: { processId: "untrusted" } },
      { kind: "bug", diagnostics: { sessionId: "untrusted" } },
      { kind: "bug", diagnostics: { instance: OTHER } },
      { kind: "bug", diagnostics: { callId: "a".repeat(129) } },
      ...MARKERS.map((marker) => ({ kind: "bug", body: marker })),
    ]) {
      await expect(state.drafts.draft(input, NO_CANCEL, TENANT)).rejects.toThrow(
        /^Invalid feedback input$/,
      );
    }
    expect(access).not.toHaveBeenCalled();
    expect(state.read).not.toHaveBeenCalled();
  });

  it("returns a useful template with missing logging and fails closed on cancellation or shutdown", async () => {
    const { manager, session, drafts } = state;
    const input = { kind: "bug", diagnostics: {} };
    const withoutReader = new FeedbackDrafts(manager, session);
    await expect(withoutReader.draft(input, NO_CANCEL, TENANT)).resolves.toMatchObject({
      diagnostics: { status: "unavailable" },
      draft: { body: expect.stringContaining("Steps to reproduce") },
    });
    withoutReader.close();
    await expect(drafts.draft(input, AbortSignal.abort(PRIVATE), TENANT)).rejects.toThrow(
      /^Feedback cancelled$/,
    );
    const pending = drafts.draft(input, NO_CANCEL, TENANT);
    drafts.close();
    await expect(pending).rejects.toThrow(/^Feedback cancelled$/);
    await expect(drafts.draft({ kind: "bug" }, NO_CANCEL)).rejects.toThrow(/^Feedback cancelled$/);
  });
});
