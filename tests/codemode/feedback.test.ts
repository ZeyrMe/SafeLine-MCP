import { describe, expect, it, vi } from "vitest";
import {
  getExecuteDeclarations,
  getSearchDeclarations,
  runExecuteSandbox,
  runSearchSandbox,
} from "../../src/codemode/sandbox.js";
import { ResourceStore } from "../../src/resources/store.js";

const draft = {
  kind: "bug",
  draft: { title: "Local draft", body: "Review before posting · 手动提交" },
  guidance: "Review and submit manually.",
  issueUrl: "https://github.com/ZeyrMe/SafeLine-MCP/issues/new",
  diagnostics: { status: "partial" },
};
const options = {
  instanceName: "prod",
  executeRequest: async () => ({ data: null }),
  feedbackDraft: async () => draft,
};

describe("execute-only feedback drafts", () => {
  it("documents local manual review and keeps feedback out of search and unconfigured runs", async () => {
    expect(getSearchDeclarations()).not.toContain("feedback");
    const declarations = getExecuteDeclarations();
    expect(declarations).toContain("feedback.draft");
    expect(declarations).toContain("compatibility");
    expect(declarations).toContain("enhancement");
    expect(declarations).toContain("not_requested");
    expect(declarations).toMatch(/manual/i);
    const probe = { instanceName: "prod", code: "return typeof feedback;" };
    const search = await runSearchSandbox(probe);
    const execute = await runExecuteSandbox({ ...probe, executeRequest: options.executeRequest });
    expect(search.structuredContent["value"]).toBe("undefined");
    expect(execute.structuredContent["value"]).toBe("undefined");
  });

  it("passes only the requested selection and charges host calls and UTF-8 bytes without HTTP", async () => {
    const input = { kind: "bug", diagnostics: { area: "transport", callId: "example" } };
    const feedbackDraft = vi.fn(options.feedbackDraft);
    const executeRequest = vi.fn(options.executeRequest);
    const result = await runExecuteSandbox({
      ...options,
      feedbackDraft,
      executeRequest,
      code: `
        const before = await runtime.budget();
        const result = await feedback.draft(${JSON.stringify(input)});
        const after = await runtime.budget();
        return { result, bytes: before.remainingResponseBytes - after.remainingResponseBytes,
          calls: before.remainingHostCalls - after.remainingHostCalls, methods: Object.keys(feedback) };
      `,
    });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      requestCount: 0,
      httpAttempts: 0,
      value: {
        result: draft,
        bytes: Buffer.byteLength(JSON.stringify(draft)),
        calls: 2,
        methods: ["draft"],
      },
    });
    expect(feedbackDraft).toHaveBeenCalledWith(input, expect.any(AbortSignal));
    expect(executeRequest).not.toHaveBeenCalled();
  });

  it("rejects guest instance overrides before invoking the host", async () => {
    const feedbackDraft = vi.fn(options.feedbackDraft);
    const result = await runExecuteSandbox({
      ...options,
      feedbackDraft,
      code: `return await feedback.draft({kind: "bug", instance: "another"});`,
    });
    expect(result.isError).toBe(true);
    expect(feedbackDraft).not.toHaveBeenCalled();
  });

  it("skips resource storage only when the draft function is invoked", async () => {
    const store = new ResourceStore();
    const session = store.createSession((name) => name === "prod");
    try {
      const outputResources = { instance: "prod", session };
      const projection = `return { padding: "a".repeat(40000) };`;
      const result = await runExecuteSandbox({
        ...options,
        outputResources,
        code: `await feedback.draft({kind: "bug"}); ${projection}`,
      });
      expect(result.structuredContent).toMatchObject({ ok: true, truncated: true });
      expect(result.structuredContent["resources"]).toBeUndefined();
      expect(store.stats()).toMatchObject({ entries: 0, reservedEntries: 0 });
      const control = await runExecuteSandbox({ ...options, outputResources, code: projection });
      expect(control.structuredContent["resources"]).toBeDefined();
      expect(store.stats().entries).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  it("caps four drafts separately from the eight shared chain list/read calls", async () => {
    const feedbackDraft = vi.fn(options.feedbackDraft);
    const chainQuery = vi.fn(async () => ({}));
    const result = await runExecuteSandbox({
      ...options,
      feedbackDraft,
      chainQuery,
      code: `
        for (let index = 0; index < 4; index++) {
          await chain.list({}); await chain.read({callId: "example"});
          await feedback.draft({kind: "bug"});
        }
        return [await feedback.draft({kind: "bug"}).catch(error => error.detail.kind),
          await chain.list({}).catch(error => error.detail.kind)];
      `,
    });
    expect(result.structuredContent["value"]).toEqual([
      "feedback_draft_limit",
      "chain_query_limit",
    ]);
    expect(feedbackDraft).toHaveBeenCalledTimes(4);
    expect(chainQuery).toHaveBeenCalledTimes(8);
    expect(chainQuery).toHaveBeenCalledWith(
      { action: "read", callId: "example" },
      expect.any(AbortSignal),
    );
  });

  it("limits cumulative draft response bytes independently of the execution budget", async () => {
    const result = await runExecuteSandbox({
      ...options,
      feedbackDraft: async () => ({
        ...draft,
        draft: { ...draft.draft, body: "x".repeat(90 * 1024) },
      }),
      code: `
        const received = [];
        for (let index = 0; index < 3; index++) {
          received.push(await feedback.draft({kind: "bug"}).then(result => result.kind, error => error.detail.kind));
        }
        return received;
      `,
    });
    expect(result.structuredContent["value"]).toEqual(["bug", "bug", "feedback_draft_limit"]);
  });

  it("allows at most two pending drafts", async () => {
    const held = Promise.withResolvers<void>();
    const feedbackDraft = vi.fn(async () => {
      await held.promise;
      return draft;
    });
    const result = await runExecuteSandbox({
      ...options,
      feedbackDraft,
      chainQuery: async () => {
        held.resolve();
        return {};
      },
      code: `
        const drafts = Array.from({length: 3}, () => feedback.draft({kind: "bug"})
          .then(result => result.kind, error => error.detail.kind));
        await chain.list({});
        return await Promise.all(drafts);
      `,
    });
    expect(result.structuredContent["value"]).toEqual(["bug", "bug", "feedback_draft_limit"]);
    expect(feedbackDraft).toHaveBeenCalledTimes(2);
  });

  it("enforces the cumulative execution byte budget even if the guest catches the error", async () => {
    const result = await runExecuteSandbox({
      ...options,
      maxCumulativeBytes: Buffer.byteLength(JSON.stringify(draft)) - 1,
      code: `return await feedback.draft({kind: "bug"}).catch(() => "caught");`,
    });
    expect(result.structuredContent).toMatchObject({
      ok: false,
      termination: { kind: "response_budget_exceeded" },
    });
  });

  it("forwards cancellation to a pending local draft", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const running = runExecuteSandbox({
      ...options,
      signal: controller.signal,
      feedbackDraft: async (_input, signal) => {
        started.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return draft;
      },
      code: `return await feedback.draft({kind: "bug"});`,
    });
    const forwarded = await Promise.race([started.promise, running.then(() => undefined)]);
    controller.abort();
    expect((await running).isError).toBe(true);
    expect(forwarded?.aborted).toBe(true);
  });
});
