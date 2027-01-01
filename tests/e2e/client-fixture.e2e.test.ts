import path from "node:path";
import { describe, expect, it } from "vitest";
import { type JsonRpcFrame, RawStdioServer } from "./helpers/raw-stdio.js";

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a fixture record");
  }
  return Object.fromEntries(Object.entries(value));
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Expected a fixture list");
  return value.map(record);
}

function body(frame: JsonRpcFrame) {
  expect(frame.error).toBeUndefined();
  const result = record(frame.result);
  const structured = record(result["structuredContent"]);
  expect(JSON.parse(String(records(result["content"])[0]?.["text"]))).toEqual(structured);
  return structured;
}

describe.each(["codemode", "conventional"])("offline client fixture (%s)", (mode) => {
  const codeMode = mode === "codemode";
  it.each(["decline", "accept", "unsupported"])(
    "counts upstream calls for %s",
    async (decision) => {
      const child = await RawStdioServer.start({
        label: `fixture-${mode}-${decision}`,
        args: [path.resolve("scripts/client-fixture.mjs"), mode],
      });
      try {
        const opening = await child.request("initialize", {
          protocolVersion: "2025-11-25",
          clientInfo: { name: "fixture-test", version: "1" },
          capabilities: decision === "unsupported" ? {} : { elicitation: { form: {} } },
        });
        expect(opening.result).toMatchObject({
          protocolVersion: "2025-11-25",
          capabilities: { resources: {} },
        });
        await child.notify("notifications/initialized");
        const tools = records(record((await child.request("tools/list")).result)["tools"]);
        expect(tools).toHaveLength(codeMode ? 3 : 7);
        const operation = (method: string, route: string, args: Record<string, unknown>) => {
          const target = tools.find((tool) =>
            String(tool["description"]).includes(`${method} ${route}`),
          );
          return codeMode
            ? {
                name: "execute",
                arguments: {
                  code: `return (await safeline.request(${JSON.stringify({ method, path: route, ...args })})).data;`,
                },
              }
            : { name: target?.["name"], arguments: args };
        };
        const call = async (params: object) => body(await child.request("tools/call", params));
        const local = async (name: string, helper: string, args: Record<string, unknown>) => {
          const params = codeMode
            ? {
                name: "execute",
                arguments: { code: `return await ${helper}(${JSON.stringify(args)});` },
              }
            : {
                name,
                arguments:
                  name === "operation_chain" ? { action: helper.split(".")[1], ...args } : args,
              };
          const result = await call(params);
          expect(result["ok"]).toBe(true);
          return record(result["value"] ?? result);
        };
        if (decision === "decline") {
          expect(await call({ name: "instances", arguments: {} })).toMatchObject({
            instances: [
              { name: "fixture", status: "ready", permission: "full", availableOperations: 3 },
            ],
          });
          const events = (page: number) =>
            call(operation("GET", "/api/open/events", { query: { page } }));
          if (codeMode) {
            expect(
              await call({
                name: "search",
                arguments: {
                  code: 'return (await safeline.find({query:"攻击记录"})).operations[0].path;',
                },
              }),
            ).toMatchObject({ value: "/api/open/events" });
            expect(
              await call({
                name: "execute",
                arguments: { code: "return await safeline.events.list({page:1});" },
              }),
            ).toMatchObject({
              requestCount: 1,
              value: { kind: "collection", total: 1, items: [{ id: 101 }] },
            });
          }
          expect(await events(1)).toMatchObject({
            value: { data: { total: 1, nodes: [{ id: 101 }] } },
          });
          const sites = await call(operation("GET", "/api/open/site", {}));
          const resources = records(sites["resources"]);
          expect(resources).toMatchObject([{ bytes: 8208, mimeType: "text/plain" }]);
          const uri = resources[0]?.["uri"];
          expect(
            await local("artifacts_read", "artifact.read", { uri, offset: 8192, length: 16 }),
          ).toMatchObject({
            data: "RklYVFVSRS1FTkQtNzM5MQ==",
            nextOffset: 8208,
            eof: true,
          });
          expect(await events(500)).toMatchObject({ ok: false, error: { kind: "business-error" } });
          const listed = await local("operation_chain", "chain.list", { limit: 1 });
          const callId = records(listed["items"])[0]?.["callId"];
          expect(typeof callId).toBe("string");
          expect(await local("operation_chain", "chain.read", { callId })).toMatchObject({
            outcome: "failed",
            observedCounts: { httpAttempts: 1, dispatched: 1 },
            items: [{ serviceOutcome: "business_error" }],
          });
          const draft = (args: object) =>
            local("feedback", "feedback.draft", { kind: "bug", ...args });
          expect(await draft({})).toMatchObject({ diagnostics: { status: "not_requested" } });
          const optedIn = await draft({ diagnostics: { callId } });
          expect(optedIn).toMatchObject({ diagnostics: { status: "available" } });
          const published = JSON.stringify(optedIn["draft"]);
          expect(published).not.toContain(String(callId));
          expect(published).not.toMatch(/fixture_business_failure|\/api\/open/);
        }

        const pending = child.startRequest(
          "tools/call",
          operation("POST", "/api/open/site", { body: { domain: "fixture.test" } }),
        );
        if (decision !== "unsupported") {
          const form = await child.waitForFrame((frame) => frame.method === "elicitation/create");
          if (form.id === undefined) throw new Error("Missing fixture Form id");
          const message = record(form.params)["message"];
          expect(message).toContain('Operation: "POST /api/open/site"');
          expect(message).toContain('Body: {"domain":"fixture.test"}');
          await child.reply(
            form.id,
            decision === "accept"
              ? { action: "accept", content: { confirm: true } }
              : { action: "decline" },
          );
        }
        const result = body(await pending.response);
        if (decision === "accept") {
          expect(result).toMatchObject({
            ok: true,
            httpAttempts: 1,
            value: { data: { simulated: true } },
          });
        } else {
          expect(result).toMatchObject({
            ok: false,
            error: {
              kind: decision === "decline" ? "approval_declined" : "approval_unavailable",
              detail: { dispatch: "not-dispatched" },
            },
          });
        }
        child.closeStdin();
        expect((await child.waitForExit()).code).toBe(0);
        child.assertProtocolClean();
        const counts = {
          discovery: 1,
          eventsGET: decision === "decline" ? (codeMode ? 3 : 2) : 0,
          siteGET: decision === "decline" ? 1 : 0,
          simulatedPOST: decision === "accept" ? 1 : 0,
        };
        expect(child.stderrText.trim()).toBe(`client-fixture ${JSON.stringify(counts)}`);
      } finally {
        await child.stop();
      }
    },
  );
});
