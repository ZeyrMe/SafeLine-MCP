import path from "node:path";
import { describe, expect, it } from "vitest";
import { RawStdioServer, SyntheticSafeLineServer, type JsonRpcFrame } from "./helpers/raw-stdio.js";
const CLI = path.resolve(process.cwd(), "dist/cli/index.js");
const REVISIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"];
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  "io.modelcontextprotocol/clientInfo": { name: "chain-e2e", version: "1" },
};
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected record");
  return Object.fromEntries(Object.entries(value));
}
function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Expected array");
  return value.map(object);
}
function body(frame: JsonRpcFrame): Record<string, unknown> {
  expect(frame.error).toBeUndefined();
  const result = object(frame.result);
  const structured = object(result["structuredContent"]);
  const first = list(result["content"])[0];
  expect(first?.["type"]).toBe("text");
  expect(JSON.parse(String(first?.["text"]))).toEqual(structured);
  return structured;
}
function value(frame: JsonRpcFrame): Record<string, unknown> {
  return object(body(frame)["value"]);
}
async function start(codemode: boolean, revision: string, log = "memory") {
  const mock = await SyntheticSafeLineServer.start();
  const child = await RawStdioServer.start({
    label: `chain-${codemode}-${revision}`,
    args: [CLI, `--codemode=${codemode}`, `--log=${log}`, "--url", mock.url, "--permission=full"],
  });
  const modern = revision === "2026-07-28";
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    child.request(method, modern ? { ...params, _meta: META } : params);
  if (modern) expect((await rpc("server/discover")).error).toBeUndefined();
  else {
    expect(
      (
        await rpc("initialize", {
          protocolVersion: revision,
          capabilities: {},
          clientInfo: { name: "chain-test", version: "1" },
        })
      ).error,
    ).toBeUndefined();
    await child.notify("notifications/initialized");
  }
  const tools = list(object((await rpc("tools/list")).result)["tools"]);
  const operation = tools.find((tool) =>
    String(tool["description"]).includes("GET /api/open/events"),
  );
  const query = async (args: Record<string, unknown>) => {
    if (!codemode) return rpc("tools/call", { name: "operation_chain", arguments: args });
    const { action, ...input } = args;
    return rpc("tools/call", {
      name: "execute",
      arguments: { code: `return await chain.${String(action)}(${JSON.stringify(input)});` },
    });
  };
  return {
    child,
    mock,
    tools,
    rpc,
    query,
    read: () =>
      rpc(
        "tools/call",
        codemode
          ? {
              name: "execute",
              arguments: {
                code: "return await safeline.request({method:'GET',path:'/api/open/events'});",
              },
            }
          : { name: operation?.["name"], arguments: {} },
      ),
    close: async () => {
      await child.stop();
      child.assertProtocolClean();
      await mock.close();
    },
  };
}
describe("operation chain raw STDIO parity", () => {
  for (const codemode of [true, false])
    for (const revision of REVISIONS)
      it(`${codemode ? "Code" : "traditional"} ${revision} reads local facts without HTTP`, async () => {
        const f = await start(codemode, revision);
        try {
          if (codemode)
            expect(f.tools.map((tool) => tool["name"]).sort()).toEqual([
              "execute",
              "instances",
              "search",
            ]);
          else expect(f.tools.filter((tool) => tool["name"] === "operation_chain")).toHaveLength(1);
          expect(body(await f.read())["ok"]).toBe(true);
          const before = f.mock.allRequests.length;
          const recent = value(await f.query({ action: "list" }));
          expect(recent["status"]).toBe("available");
          const callId = list(recent["items"])[0]?.["callId"];
          expect(typeof callId).toBe("string");
          const detail = value(await f.query({ action: "read", callId }));
          expect(detail["observedCounts"]).toMatchObject({
            operations: 1,
            httpAttempts: 1,
            approvals: 0,
          });
          expect(list(detail["items"])[0]).toMatchObject({
            dispatch: "dispatched",
            serviceOutcome: "success",
            delivery: codemode ? "bridge_submitted" : "output_submitted",
          });
          const again = value(await f.query({ action: "read", callId }));
          expect(again).toEqual(detail);
          expect(
            value(await f.query({ action: "read", callId: "guessed-other-connection" }))["status"],
          ).toBe("unavailable");
          expect(f.mock.allRequests).toHaveLength(before);
          if (codemode) {
            const result = body(await f.query({ action: "read", callId }));
            expect(result["requestCount"]).toBe(0);
            expect(result["httpAttempts"]).toBe(0);
            expect(result["executionSummary"]).toMatchObject({ requested: 0 });
          }
        } finally {
          await f.close();
        }
      }, 30000);
  it.each([true, false])(
    "off returns unavailable without chain retention (%s)",
    async (codemode) => {
      const f = await start(codemode, "2026-07-28", "off");
      try {
        await f.read();
        const before = f.mock.allRequests.length;
        expect(value(await f.query({ action: "list" }))["status"]).toBe("unavailable");
        expect(f.mock.allRequests).toHaveLength(before);
      } finally {
        await f.close();
      }
    },
  );
  it("modern multiple wire requests retain one logical chain through two approval rounds", async () => {
    const f = await start(true, "2026-07-28");
    try {
      const args = {
        name: "execute",
        arguments: {
          code: "const a=await safeline.request({method:'POST',path:'/api/open/site',body:{domain:'a.synthetic.test'},requestApproval:true});const b=await safeline.request({method:'POST',path:'/api/open/site',body:{domain:'b.synthetic.test'},requestApproval:true});return [a.data,b.data];",
        },
      };
      let response = await f.rpc("tools/call", args);
      let round = object(response.result);
      expect(round["resultType"]).toBe("input_required");
      expect(f.mock.mutationCount).toBe(0);
      const pending = value(await f.query({ action: "list" }));
      const callId = list(pending["items"])[0]?.["callId"];
      expect(typeof callId).toBe("string");
      const pendingDetails = value(await f.query({ action: "read", callId }));
      expect(list(pendingDetails["items"])[0]).toMatchObject({
        dispatch: "unknown",
        serviceOutcome: "unknown",
      });
      for (let i = 0; i < 2; i++) {
        const ids = Object.keys(object(round["inputRequests"]));
        expect(ids).toHaveLength(1);
        response = await f.rpc("tools/call", {
          ...args,
          requestState: round["requestState"],
          inputResponses: {
            [ids[0] ?? "missing"]: { action: "accept", content: { confirm: true } },
          },
        });
        round = object(response.result);
      }
      expect(round["resultType"]).toBe("complete");
      expect(f.mock.mutationCount).toBe(2);
      const count = f.mock.allRequests.length;
      const detail = value(await f.query({ action: "read", callId }));
      expect(detail["observedCounts"]).toMatchObject({
        operations: 2,
        httpAttempts: 2,
        approvals: 2,
      });
      for (const op of list(detail["items"]))
        expect(op).toMatchObject({
          serviceOutcome: "success",
          dispatch: "dispatched",
          approvals: [{ decision: "accepted", consumed: true }],
        });
      expect(f.mock.allRequests).toHaveLength(count);
    } finally {
      await f.close();
    }
  }, 30000);
  it("keeps an observed successful mutation separate from subsequent script failure", async () => {
    const f = await start(true, "2026-07-28");
    try {
      const failed = body(
        await f.rpc("tools/call", {
          name: "execute",
          arguments: {
            code: "await safeline.request({method:'POST',path:'/api/open/site',body:{domain:'partial.synthetic.test'}});throw new Error('synthetic later failure');",
          },
        }),
      );
      expect(failed["ok"]).toBe(false);
      expect(f.mock.mutationCount).toBe(1);
      const recent = value(await f.query({ action: "list" }));
      const callId = list(recent["items"])[0]?.["callId"];
      const detail = value(await f.query({ action: "read", callId }));
      expect(detail["outcome"]).toBe("partial");
      expect(detail["lifecycle"]).toMatchObject({
        callOutcome: "failure",
        output: { submitted: true },
      });
      expect(list(detail["items"])[0]).toMatchObject({
        serviceOutcome: "success",
        dispatch: "dispatched",
      });
      expect(f.mock.mutationCount).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("bounds host query calls and suppresses output resource admission", async () => {
    const f = await start(true, "2026-07-28");
    try {
      await f.read();
      const before = f.mock.allRequests.length;
      const result = body(
        await f.rpc("tools/call", {
          name: "execute",
          arguments: {
            code: "let rejected=0;for(let i=0;i<10;i++){try{await chain.list({});}catch(e){rejected++;}}return {rejected,pad:'a'.repeat(40000)};",
          },
        }),
      );
      expect(object(result["value"])["rejected"]).toBe(2);
      expect(result["resources"]).toBeUndefined();
      expect(f.mock.allRequests).toHaveLength(before);
    } finally {
      await f.close();
    }
  });
});
