import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type JsonRpcFrame, RawStdioServer, SyntheticSafeLineServer } from "./helpers/raw-stdio.js";

type Mode = "codemode" | "conventional";
const revisions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"] as const;
const meta = (capabilities: unknown) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": capabilities,
  "io.modelcontextprotocol/clientInfo": { name: "independent-confirmation-fixture", version: "1" },
});

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected JSON object");
  return value as Record<string, unknown>;
}

async function open(
  mode: Mode,
  revision: string,
  policy = "required",
  capabilities: unknown = { elicitation: {} },
  logDir?: string,
) {
  const upstream = await SyntheticSafeLineServer.start();
  const child = await RawStdioServer.start({
    label: "independent-confirmation",
    args: [
      path.resolve("dist/cli/index.js"),
      "--url",
      upstream.url,
      "--permission=full",
      `--approval=${policy}`,
      `--codemode=${String(mode === "codemode")}`,
      ...(logDir === undefined ? [] : ["--log=file", "--log-dir", logDir]),
    ],
  });
  const envelope = revision === "2026-07-28" ? { _meta: meta(capabilities) } : {};
  try {
    const opening = await child.request(
      revision === "2026-07-28" ? "server/discover" : "initialize",
      revision === "2026-07-28"
        ? envelope
        : {
            protocolVersion: revision,
            capabilities,
            clientInfo: { name: "independent-confirmation-fixture", version: "1" },
          },
    );
    expect(opening.error).toBeUndefined();
    if (revision !== "2026-07-28") await child.notify("notifications/initialized");
    const tools = record((await child.request("tools/list", envelope)).result)["tools"];
    if (!Array.isArray(tools)) throw new Error("Missing tools");
    const tool = tools
      .map(record)
      .find((entry) => String(entry["description"]).includes("POST /api/open/site"));
    const name = mode === "codemode" ? "execute" : tool?.["name"];
    if (typeof name !== "string") throw new Error("Missing operation tool");
    const params = (domain = "approved.test", intent?: unknown) => ({
      ...envelope,
      name,
      arguments:
        mode === "conventional"
          ? { body: { domain }, ...(intent === undefined ? {} : { requestApproval: intent }) }
          : {
              code: `return (await safeline.request(${JSON.stringify({ method: "POST", path: "/api/open/site", body: { domain }, ...(intent === undefined ? {} : { requestApproval: intent }) })})).data;`,
            },
    });
    const startResume = (
      initial: JsonRpcFrame,
      original: Record<string, unknown>,
      response: unknown,
    ) => {
      const intermediate = record(initial.result);
      const forms = record(intermediate["inputRequests"]);
      const keys = Object.keys(forms);
      expect(keys).toHaveLength(1);
      const key = keys[0];
      if (key === undefined) throw new Error("Missing form key");
      return child.startRequest("tools/call", {
        ...original,
        requestState: intermediate["requestState"],
        inputResponses: { [key]: response },
      });
    };
    return {
      child,
      upstream,
      envelope,
      params,
      startResume,
      resume: (...args: Parameters<typeof startResume>) => startResume(...args).response,
      close: async () => {
        try {
          await child.stop();
        } finally {
          await upstream.close();
        }
      },
    };
  } catch (error) {
    try {
      await child.stop();
    } finally {
      await upstream.close();
    }
    throw error;
  }
}

async function expectAbandonedCall(
  logDir: string,
  tool: string,
  applied: boolean,
  privateValues: readonly string[],
) {
  const files = (await readdir(logDir)).filter((file) => file.endsWith(".jsonl"));
  expect(files).toHaveLength(1);
  const file = files[0];
  if (file === undefined) throw new Error("Missing approval diagnostics");
  const log = await readFile(path.join(logDir, file), "utf8");
  for (const value of privateValues) expect(log).not.toContain(value);
  expect(log).not.toMatch(
    /requestState|inputResponses|requestedSchema|safeline\.request|\/api\/open/,
  );
  const events = log
    .trim()
    .split("\n")
    .map((line) => record(JSON.parse(line)));
  const named = (name: string) => events.filter((event) => event["eventName"] === name);
  const single = (name: string) => {
    const matches = named(name);
    expect(matches, name).toHaveLength(1);
    return record(matches[0]);
  };
  expect(events.at(-1)).toBe(single("process.end"));
  expect(named("output.end")).toHaveLength(0);
  const session = single("session.negotiated");
  const start = single("call.start");
  const callId = start["callId"];
  expect(callId).toBeTypeOf("string");
  expect(start).toMatchObject({ tool, parentId: session["eventId"] });
  expect(single("call.end")).toMatchObject({
    tool,
    callId,
    parentId: start["eventId"],
    outcome: "cancelled",
    isError: true,
  });
  const operation = single("operation.start");
  expect(operation).toMatchObject({ callId, method: "POST", parentId: start["eventId"] });
  const operationId = operation["operationId"];
  const approval = single("approval.start");
  expect(approval).toMatchObject({ callId, operationId, parentId: operation["eventId"] });
  expect(single("approval.end")).toMatchObject({
    callId,
    operationId,
    approvalId: approval["approvalId"],
    parentId: approval["eventId"],
    consumed: applied,
    decision: applied ? "accepted" : "cancelled",
  });
  expect(named("http.attempt.start")).toHaveLength(applied ? 1 : 0);
  expect(named("http.attempt.end")).toHaveLength(applied ? 1 : 0);
  expect(single("operation.end")).toMatchObject({
    callId,
    operationId,
    parentId: operation["eventId"],
    dispatch: applied ? expect.stringMatching(/^(dispatched|unknown)$/) : "not-dispatched",
    outcome: applied ? "unknown" : "failure",
    httpAttempts: applied ? 1 : 0,
  });
}

const affirmative = { action: "accept", content: { confirm: true } };

describe("independent real CLI approval boundary", () => {
  for (const mode of ["codemode", "conventional"] as const) {
    for (const scenario of ["modern EOF", "legacy cancel", "modern continuation cancel"] as const) {
      it(`${mode} drains one abandoned approval before process.end on ${scenario}`, async () => {
        const root = await mkdtemp(path.join(homedir(), ".safeline-approval-"));
        const logDir = path.join(root, "logs");
        const revision = scenario === "legacy cancel" ? "2025-11-25" : "2026-07-28";
        const applied = scenario === "modern continuation cancel";
        const domain = applied ? "pending-write.test" : "private-approval.test";
        const reason = "private-approval-cancel-reason";
        let ctx: Awaited<ReturnType<typeof open>> | undefined;
        try {
          ctx = await open(mode, revision, "required", undefined, logDir);
          const original = ctx.params(domain);
          const privateValues = [ctx.child.token, domain, reason];
          let cancelledId: number | undefined;
          if (scenario === "legacy cancel") {
            const pending = ctx.child.startRequest("tools/call", original);
            void pending.response.catch(() => undefined);
            const form = await ctx.child.waitForFrame(
              (frame) => frame.method === "elicitation/create",
            );
            expect(form.id).toBeDefined();
            expect(JSON.stringify(form.params)).toContain(domain);
            cancelledId = pending.id;
            await ctx.child.sendCancellation(pending.id, reason);
            await ctx.child.waitForFrame(
              (frame) =>
                frame.method === "notifications/cancelled" &&
                record(frame.params)["requestId"] === form.id,
            );
          } else {
            const first = await ctx.child.request("tools/call", original);
            const round = record(first.result);
            expect(round["resultType"]).toBe("input_required");
            const state = round["requestState"];
            if (typeof state !== "string" || !state) throw new Error("Missing approval state");
            privateValues.push(state);
            expect(ctx.upstream.apiRequests).toHaveLength(0);
            if (applied) {
              const pending = ctx.startResume(first, original, affirmative);
              void pending.response.catch(() => undefined);
              const mutation = await ctx.upstream.waitForMutation();
              cancelledId = pending.id;
              await ctx.child.notify("notifications/cancelled", {
                ...ctx.envelope,
                requestId: pending.id,
                reason,
              });
              await ctx.upstream.waitForApiAbort(mutation);
            }
          }
          ctx.child.closeStdin();
          expect(await ctx.child.waitForExit()).toEqual({ code: 0, signal: null });
          ctx.child.assertProtocolClean();
          if (cancelledId !== undefined) expect(ctx.child.hasResponseFor(cancelledId)).toBe(false);
          expect(ctx.upstream.apiRequests).toHaveLength(applied ? 1 : 0);
          expect(ctx.upstream.mutationCount).toBe(applied ? 1 : 0);
          await expectAbandonedCall(logDir, original.name, applied, privateValues);
        } finally {
          try {
            await ctx?.close();
          } finally {
            await rm(root, { recursive: true, force: true, maxRetries: 3 });
          }
        }
      });
    }

    for (const revision of revisions) {
      it(`${mode} ${revision} gates by normative revision and uses the actual operation`, async () => {
        const ctx = await open(mode, revision);
        try {
          const original = ctx.params();
          if (revision < "2025-06-18") {
            const result = await ctx.child.request("tools/call", original);
            expect(record(result.result)["isError"]).toBe(true);
            expect(ctx.upstream.mutationCount).toBe(0);
            expect(
              ctx.child.stdoutFrames.some((frame) => frame.method === "elicitation/create"),
            ).toBe(false);
          } else if (revision === "2026-07-28") {
            const first = await ctx.child.request("tools/call", original);
            expect(record(first.result)["resultType"]).toBe("input_required");
            expect(ctx.upstream.mutationCount).toBe(0);
            const state = record(first.result)["requestState"];
            expect(typeof state).toBe("string");
            expect(String(state)).not.toContain("approved");
            const result = await ctx.resume(first, original, affirmative);
            expect(result.id).not.toBe(first.id);
            expect(record(result.result)["isError"]).not.toBe(true);
            expect(ctx.upstream.mutationCount).toBe(1);
          } else {
            const pending = ctx.child.startRequest("tools/call", original);
            const form = await ctx.child.waitForFrame(
              (frame) => frame.method === "elicitation/create",
            );
            expect(ctx.upstream.mutationCount).toBe(0);
            expect(JSON.stringify(form.params)).toContain("approved.test");
            if (form.id === undefined) throw new Error("Missing elicitation ID");
            await ctx.child.reply(form.id, affirmative);
            expect(record((await pending.response).result)["isError"]).not.toBe(true);
            expect(ctx.upstream.mutationCount).toBe(1);
          }
          ctx.child.assertProtocolClean();
        } finally {
          await ctx.close();
        }
      });
    }

    it.each([
      { action: "accept" },
      { action: "accept", content: {} },
      { action: "accept", content: { confirm: false } },
      { action: "accept", content: { confirm: true, futureWrites: true } },
      { action: "decline" },
      { action: "cancel" },
    ])(`${mode} rejects nonaffirmative modern response %j with zero dispatch`, async (response) => {
      const ctx = await open(mode, "2026-07-28", "auto");
      try {
        const original = ctx.params("unconfirmed.test", true);
        const first = await ctx.child.request("tools/call", original);
        const result = await ctx.resume(first, original, response);
        expect(result.error !== undefined || record(result.result)["isError"] === true).toBe(true);
        expect(ctx.upstream.mutationCount).toBe(0);
        ctx.child.assertProtocolClean();
      } finally {
        await ctx.close();
      }
    });

    it(`${mode} treats a falsely advertised legacy handler as a failure, not fallback`, async () => {
      const ctx = await open(mode, "2025-11-25", "auto");
      try {
        const pending = ctx.child.startRequest("tools/call", ctx.params("unconfirmed.test", true));
        const form = await ctx.child.waitForFrame((frame) => frame.method === "elicitation/create");
        if (form.id === undefined) throw new Error("Missing elicitation ID");
        await ctx.child.replyError(form.id, -32601, "Synthetic missing handler");
        const result = await pending.response;
        expect(record(result.result)["isError"]).toBe(true);
        expect(ctx.upstream.mutationCount).toBe(0);
        expect(JSON.stringify(result)).toContain("approval_client_error");
        ctx.child.assertProtocolClean();
      } finally {
        await ctx.close();
      }
    });

    it(`${mode} discloses preflight auto degradation and off ignored intent`, async () => {
      for (const policy of ["auto", "off"]) {
        const ctx = await open(mode, "2026-07-28", policy, {});
        try {
          const result = record(
            (await ctx.child.request("tools/call", ctx.params("no-form.test", true))).result,
          );
          expect(result["isError"]).not.toBe(true);
          expect(
            record(result["structuredContent"])[
              policy === "auto" ? "approvalUnavailable" : "approvalIgnored"
            ],
          ).toBe(true);
          expect(ctx.upstream.mutationCount).toBe(1);
          expect(result["inputRequests"]).toBeUndefined();
          ctx.child.assertProtocolClean();
        } finally {
          await ctx.close();
        }
      }
    });

    it(`${mode} refuses forms whose decision data contains encoded registered secrets`, async () => {
      const ctx = await open(mode, "2026-07-28");
      try {
        for (const value of [
          ctx.child.token,
          Buffer.from(ctx.child.token).toString("base64"),
          Buffer.from(ctx.child.token).toString("hex"),
          encodeURIComponent(encodeURIComponent(ctx.child.token)),
        ]) {
          const result = await ctx.child.request("tools/call", ctx.params(value));
          expect(record(result.result)["isError"]).toBe(true);
          expect(JSON.stringify(result)).toContain("approval_display_unavailable");
        }
        expect(ctx.upstream.mutationCount).toBe(0);
        ctx.child.assertProtocolClean();
      } finally {
        await ctx.close();
      }
    });

    it(`${mode} atomically claims one continuation and rejects replay and substitution`, async () => {
      const ctx = await open(mode, "2026-07-28");
      try {
        const original = ctx.params("original.test");
        const first = await ctx.child.request("tools/call", original);
        const changed = await ctx.resume(first, ctx.params("substituted.test"), affirmative);
        expect(changed.error !== undefined || record(changed.result)["isError"] === true).toBe(
          true,
        );
        expect(ctx.upstream.mutationCount).toBe(0);
        const results = await Promise.all([
          ctx.resume(first, original, affirmative),
          ctx.resume(first, original, affirmative),
        ]);
        expect(
          results.filter(
            (frame) => frame.error === undefined && record(frame.result)["isError"] !== true,
          ),
        ).toHaveLength(1);
        expect(ctx.upstream.mutationCount).toBe(1);
        const replay = await ctx.resume(first, original, affirmative);
        expect(replay.error !== undefined || record(replay.result)["isError"] === true).toBe(true);
        expect(ctx.upstream.mutationCount).toBe(1);
        ctx.child.assertProtocolClean();
      } finally {
        await ctx.close();
      }
    });
  }

  it("keeps A→B→C and parallel approval operations in their original Code Mode job", async () => {
    for (const parallel of [false, true]) {
      const ctx = await open("codemode", "2026-07-28", "auto");
      try {
        const request = (domain: string, requestApproval = true) =>
          JSON.stringify({
            method: "POST",
            path: "/api/open/site",
            body: { domain },
            requestApproval,
          });
        const code = parallel
          ? `const both=await Promise.all([safeline.request(${request("B.test")}),safeline.request(${request("D.test")})]);return await safeline.request(${request("C.test", false)});`
          : `const a=await safeline.request(${request("A.test", false)});const b=await safeline.request(${request("B.test")});return await safeline.request(${request("C.test", false)});`;
        const original = { ...ctx.envelope, name: "execute", arguments: { code } };
        let result = await ctx.child.request("tools/call", original);
        expect(ctx.upstream.mutationCount).toBe(parallel ? 0 : 1);
        result = await ctx.resume(result, original, affirmative);
        if (parallel) {
          expect(record(result.result)["resultType"]).toBe("input_required");
          await ctx.upstream.waitForMutation();
          expect(ctx.upstream.mutationCount).toBe(1);
          result = await ctx.resume(result, original, affirmative);
        }
        expect(record(result.result)["isError"]).not.toBe(true);
        expect(ctx.upstream.mutationCount).toBe(3);
        expect(
          record(record(result.result)["structuredContent"])["executionSummary"],
        ).toMatchObject({ requested: 3, succeeded: 3 });
        ctx.child.assertProtocolClean();
      } finally {
        await ctx.close();
      }
    }
  });
});
