import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ApprovalChannel,
  ApprovalMode,
  ApprovalNotices,
} from "../../src/approval/contracts.js";
import { ApprovalService } from "../../src/approval/service.js";
import { InstanceManager } from "../../src/instances/manager.js";
import type { InstanceConfig, SafeLineClient } from "../../src/types/contracts.js";

const swagger = JSON.stringify({
  swagger: "2.0",
  info: { title: "Synthetic approval", version: "1" },
  basePath: "/api",
  paths: {
    "/open/site": {
      get: { responses: { 200: { description: "OK" } } },
      post: {
        parameters: [
          {
            in: "body",
            name: "body",
            required: true,
            schema: {
              type: "object",
              required: ["name"],
              properties: { name: { type: "string" } },
            },
          },
        ],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/auth/login": { post: { responses: { 200: { description: "OK" } } } },
    "/unclassified": { post: { responses: { 200: { description: "OK" } } } },
  },
});

async function setup(mode: ApprovalMode, permission: "full" | "readonly" = "full") {
  const config: InstanceConfig = {
    name: "synthetic",
    url: "https://waf.example.test/",
    origin: "https://waf.example.test",
    tokenEnv: "SYNTHETIC_TOKEN",
    token: "{{SECRET_approvalfixture}}",
    permission,
    insecure: false,
  };
  const dispatch = vi.fn<SafeLineClient["request"]>(async () => ({
    status: 200,
    data: { ok: true },
    rawBytes: 11,
    headers: {},
    contentType: "application/json",
  }));
  const manager = new InstanceManager([config], {
    approval: mode,
    clientFactory: () => ({
      fetchText: async () => ({ status: 200, contentType: "application/json", text: swagger }),
      request: dispatch,
      close: async () => undefined,
    }),
  });
  await manager.initializeAll();
  return { manager, dispatch };
}

function channel(
  available: boolean,
  answer: () => Promise<unknown> = async () => ({ action: "accept", content: { confirm: true } }),
) {
  const controller = new AbortController();
  let failure: ApprovalChannel["failure"];
  let notices: ApprovalNotices = {};
  const request = vi.fn(answer);
  const context: ApprovalChannel = {
    sessionId: "synthetic-session",
    callId: "synthetic-call",
    available,
    get failure() {
      return failure;
    },
    request,
    abort(error) {
      failure ??= error;
      controller.abort(error);
    },
    notice(kind) {
      notices = {
        ...notices,
        ...(kind === "off" ? { approvalIgnored: true } : { approvalUnavailable: true }),
      };
    },
    notices: () => notices,
  };
  return { context, controller, request };
}

function invoke(manager: InstanceManager, context: ReturnType<typeof channel>, request: unknown) {
  return manager.executeRequest(
    "synthetic",
    request,
    context.controller.signal,
    undefined,
    undefined,
    undefined,
    context.context,
  );
}

afterEach(() => vi.restoreAllMocks());

describe("shared manager approval boundary", () => {
  it.each(["readonly", "denied", "unknown", "invalid", "instance"])(
    "rejects %s before asking or dispatching",
    async (kind) => {
      const { manager, dispatch } = await setup(
        "required",
        kind === "readonly" ? "readonly" : "full",
      );
      const ctx = channel(true);
      const path =
        kind === "denied"
          ? "/api/open/auth/login"
          : kind === "unknown"
            ? "/api/unclassified"
            : "/api/open/site";
      const request = {
        method: "POST",
        path,
        body: kind === "invalid" ? {} : { name: "site-a" },
        requestApproval: true,
      };
      try {
        const result =
          kind === "instance"
            ? manager.executeRequest(
                "missing",
                request,
                undefined,
                undefined,
                undefined,
                undefined,
                ctx.context,
              )
            : invoke(manager, ctx, request);
        await expect(result).rejects.toThrow();
        expect(ctx.request).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        await manager.close();
      }
    },
  );

  it("required leaves authorized readonly requests unprompted", async () => {
    const { manager, dispatch } = await setup("required", "readonly");
    const ctx = channel(false);
    try {
      await invoke(manager, ctx, { method: "GET", path: "/api/open/site" });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(ctx.request).not.toHaveBeenCalled();
    } finally {
      await manager.close();
    }
  });

  it.each([undefined, false])(
    "required cannot be disabled with intent %s",
    async (requestApproval) => {
      const { manager, dispatch } = await setup("required");
      const ctx = channel(true);
      try {
        await invoke(manager, ctx, {
          method: "POST",
          path: "/api/open/site",
          body: { name: "site-a" },
          ...(requestApproval === undefined ? {} : { requestApproval }),
        });
        expect(ctx.request).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        await manager.close();
      }
    },
  );

  it.each(["off", "auto"] as const)("%s preserves no-intent wire fields", async (mode) => {
    const { manager, dispatch } = await setup(mode);
    const ctx = channel(true);
    try {
      await invoke(manager, ctx, {
        method: "POST",
        path: "/api/open/site",
        body: { name: "site-a" },
      });
      expect(ctx.request).not.toHaveBeenCalled();
      expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
        method: "POST",
        path: "/api/open/site",
        body: { name: "site-a" },
      });
      expect(dispatch.mock.calls[0]?.[0]).not.toHaveProperty("requestApproval");
    } finally {
      await manager.close();
    }
  });

  it("auto only degrades before asking and reports that fact", async () => {
    const { manager, dispatch } = await setup("auto");
    const ctx = channel(false);
    try {
      await invoke(manager, ctx, {
        method: "POST",
        path: "/api/open/site",
        body: { name: "site-a" },
        requestApproval: true,
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(ctx.context.notices()).toEqual({ approvalUnavailable: true });
    } finally {
      await manager.close();
    }
  });

  it("does not fall back after a declared handler fails with -32601", async () => {
    const { manager, dispatch } = await setup("auto");
    const ctx = channel(true, async () => {
      throw Object.assign(new Error("untrusted credential"), { code: -32601 });
    });
    try {
      await expect(
        invoke(manager, ctx, {
          method: "POST",
          path: "/api/open/site",
          body: { name: "site-a" },
          requestApproval: true,
        }),
      ).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
      await expect(
        invoke(manager, ctx, { method: "POST", path: "/api/open/site", body: { name: "site-a" } }),
      ).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await manager.close();
    }
  });

  it("dispatches the approved snapshot even when caller mutates the original while waiting", async () => {
    const { manager, dispatch } = await setup("required");
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<unknown>();
    const ctx = channel(true, async () => {
      entered.resolve();
      return answer.promise;
    });
    const body = { name: "site-a" };
    try {
      const result = invoke(manager, ctx, { method: "POST", path: "/api/open/site", body });
      await entered.promise;
      body.name = "site-b";
      answer.resolve({ action: "accept", content: { confirm: true } });
      await result;
      expect(dispatch.mock.calls[0]?.[0].body).toEqual({ name: "site-a" });
    } finally {
      await manager.close();
    }
  });

  it("checks cancellation again in the post-approval dispatch window", async () => {
    const { manager, dispatch } = await setup("required");
    const ctx = channel(true);
    vi.spyOn(ApprovalService.prototype, "authorize").mockImplementation(async (input) => {
      queueMicrotask(() => ctx.controller.abort());
      return input.prepared;
    });
    try {
      await expect(
        invoke(manager, ctx, { method: "POST", path: "/api/open/site", body: { name: "site-a" } }),
      ).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await manager.close();
    }
  });
});
