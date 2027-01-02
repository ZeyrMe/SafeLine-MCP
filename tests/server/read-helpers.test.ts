import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InstanceManager } from "../../src/instances/manager.js";
import { createSafeLineMcpServer } from "../../src/server/mcp-server.js";
import type { SafeLineClient } from "../../src/types/contracts.js";

const token = "synthetic-read-helper-secret";
function get(parameters: unknown[] = [], schema?: unknown) {
  return { get: { parameters, responses: { 200: { description: "OK", schema } } } };
}
function envelope(key: string) {
  return {
    allOf: [
      { type: "object", properties: { data: {}, err: { type: "string" } } },
      {
        type: "object",
        properties: {
          data: {
            type: "object",
            properties: {
              [key]: { type: "array", items: { type: "object" } },
              total: { type: "integer" },
            },
          },
        },
      },
    ],
  };
}
const paging = [
  { name: "page", in: "query", type: "integer", minimum: 1, required: true },
  { name: "page_size", in: "query", type: "integer", minimum: 1, maximum: 10, required: true },
];
const basic = { "/stat/basic/attack": get() };
const current = {
  "/open/cert": get([], envelope("nodes")),
  "/stat/advance/attack": get(),
  "/open/events": get(paging, envelope("nodes")),
  "/open/site": {
    ...get([], envelope("data")),
    post: {
      parameters: [{ in: "body", name: "body", schema: { type: "object" }, required: true }],
      responses: { 200: { description: "Created" } },
    },
  },
  "/open/site/{id}": get([{ in: "path", name: "id", type: "integer", required: true }]),
  "/open/skynet/rule": get(),
  "/open/system/arch": get(),
  "/open/system": get(),
  "/open/unknown": get(),
};
const versions: Record<string, unknown> = {
  legacy: basic,
  filtered: {
    "/open/site": get([{ in: "query", name: "group", type: "integer", required: true }]),
  },
  openapi: {
    "/api/open/events": {
      get: {
        parameters: paging.map(({ name, in: location, required, ...schema }) => ({
          name,
          in: location,
          required,
          schema,
        })),
        responses: {
          200: {
            description: "Events",
            content: { "application/json": { schema: envelope("nodes") } },
          },
        },
      },
    },
  },
  current,
  mixed: { ...current, ...basic },
  changed: {
    "/open/events": get(
      paging.map((p) => ({ ...p, minimum: 0 })),
      envelope("items"),
    ),
    "/open/site": get([{ in: "header", name: "X-Count", type: "integer", required: true }]),
    "/open/site/{id}": get([{ in: "path", name: "id", type: "string", required: true }]),
  },
  uncertain: {
    "/open/events": get(paging, {
      allOf: [
        envelope("nodes"),
        { properties: { data: { properties: { total: { type: "string" } } } } },
      ],
    }),
  },
};
const calls: { instance: string; path: string; page?: string | undefined }[] = [];
let responses: unknown[] = [];
const manager = new InstanceManager(
  Object.keys(versions).map((name) => ({
    name,
    permission: name === "mixed" ? "full" : "readonly",
    url: "https://waf.example/",
    origin: "https://waf.example",
    token,
    tokenEnv: "SAFELINE_TOKEN",
    insecure: false,
  })),
  {
    clientFactory: ({ name }): SafeLineClient => ({
      async fetchText() {
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({
            ...(name === "openapi" ? { openapi: "3.0.3" } : { swagger: "2.0", basePath: "/api" }),
            info: { title: "Test", version: "same" },
            paths: versions[name],
          }),
        };
      },
      async request({ path, query, onAttempt }) {
        onAttempt?.(1);
        calls.push({ instance: name, path, page: query?.["page"]?.[0] });
        const data = responses.shift();
        if (data instanceof Error) throw data;
        return { status: 200, contentType: "application/json", headers: {}, data, rawBytes: 128 };
      },
      async close() {},
    }),
  },
);
const client = new Client({ name: "read-compatibility", version: "1" });
const server = createSafeLineMcpServer(manager, { codemode: true });
beforeAll(async () => {
  await manager.initializeAll();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
});
afterAll(async () => {
  await client.close();
  await server.close();
  await manager.close();
});
beforeEach(() => {
  calls.length = 0;
  responses = [];
});
async function call(instance: string, code: string, name = "execute") {
  const result = await client.callTool({ name, arguments: { instance, code } });
  expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
  return result.structuredContent as Record<string, unknown>;
}

describe("instance-specific reads through the Code Mode MCP client", () => {
  it("runs the published examples against each instance's actual contract", async () => {
    const { tools } = await client.listTools();
    function example(name: string) {
      const description = tools.find((tool) => tool.name === name)?.description;
      const code = description?.match(/Example: `([^`]+)`/)?.[1];
      if (!code) throw new Error(`Missing example for ${name}`);
      return code;
    }
    const search = example("search");
    const execute = example("execute");
    expect(await call("current", search, "search")).toMatchObject({
      value: { request: { method: "GET", path: "/api/open/cert" }, validated: true },
    });
    expect(await call("legacy", search, "search")).toMatchObject({ value: null });
    expect(
      await call(
        "current",
        'return (await safeline.find({query:"快到期的证书"})).operations[0].path',
        "search",
      ),
    ).toMatchObject({ value: "/api/open/cert" });
    expect(await call("filtered", execute)).toMatchObject({
      value: { available: true, required: ["query.group"] },
      requestCount: 0,
    });
    for (const instance of ["legacy", "changed"]) {
      expect(await call(instance, execute)).toMatchObject({
        value: { available: false },
        requestCount: 0,
      });
    }
    expect(calls).toHaveLength(0);
    responses = [
      { data: { data: [{ id: 1 }], total: 3 } },
      { data: { data: [{ id: 1 }] } },
      { data: { data: [], total: 0 } },
      { data: { other: [], total: 0 } },
    ];
    for (const value of [
      { total: 3, received: 1 },
      { received: 1 },
      { total: 0, received: 0 },
      { kind: "unrecognized" },
    ]) {
      const result = await call("current", execute);
      expect(result["value"]).toEqual(value);
      expect(result["httpAttempts"]).toBe(1);
    }
    expect(calls).toHaveLength(4);
  });

  it.each(["search", "execute"])(
    "suggests a body for an uncalled arrow in %s without running it",
    async (name) => {
      const script =
        'async () => { return await safeline.request({method:"POST",path:"/api/open/site"}); };';
      const result = await call("mixed", script, name);
      expect(result).toMatchObject({ ok: true, hints: [{ code: "UNINVOKED_FUNCTION" }] });
      expect(result).not.toHaveProperty("value");
      expect(JSON.stringify(result)).not.toContain("/api/open/site");
      expect(calls).toHaveLength(0);
      const corrected = await call("mixed", "return await safeline.capabilities();", name);
      expect(corrected).toMatchObject({ value: { "sites.list": { available: true } } });
      expect(corrected).not.toHaveProperty("hints");
    },
  );

  it("preserves intentional empty results and calls with side effects", async () => {
    for (const code of [
      "return;",
      "return 0;",
      "return false;",
      "return null;",
      "await (async () => {})();",
      "text('ok');",
    ]) {
      expect(await call("current", code)).not.toHaveProperty("hints");
    }
    responses = [{ data: { data: [] } }];
    const result = await call("current", "async () => {}; await safeline.sites.list(); {}");
    expect(result).not.toHaveProperty("hints");
    expect(calls).toHaveLength(1);
  });

  it("guides parameter correction using only the selected operation before dispatch", async () => {
    const result = await call(
      "current",
      `
      const messages = [];
      for (const list of [safeline.sites.list, safeline.events.list]) {
        try { await list({ offset: 10 }); }
        catch (error) { messages.push(error.detail.message); }
      }
      return messages;
    `,
    );
    expect(result).toMatchObject({
      value: [
        expect.stringContaining("Omit query"),
        expect.stringContaining("Declared query parameters: page, page_size"),
      ],
      executionSummary: { notDispatched: 2 },
    });
    expect(calls).toHaveLength(0);
  });

  it("ranks visible operations and locally validates examples without dispatch", async () => {
    const result = await call(
      "current",
      `
      const found=await safeline.find({query:"查询网站攻击记录",method:"GET",limit:1});
      return {found, template:await safeline.example("GET",found.operations[0].path),
        detail:await safeline.example("GET","/api/open/site/{id}"),
        hidden:await safeline.example("POST","/api/open/site"),
        denied:await safeline.example("GET","/api/open/system"),
        unknown:await safeline.find({query:"unknown"})};`,
      "search",
    );
    expect(result).toMatchObject({
      value: {
        found: { operations: [{ path: "/api/open/events" }], hasMore: true },
        template: {
          request: { method: "GET", path: "/api/open/events", query: { page: 1, page_size: 10 } },
          validated: true,
          missing: [],
        },
        detail: { validated: false, missing: ["path.id"] },
        hidden: null,
        denied: null,
        unknown: { operations: [] },
      },
    });
    expect(
      await call("mixed", 'return await safeline.example("POST","/api/open/site")', "search"),
    ).toMatchObject({ value: { validated: false, missing: ["body"] } });
    expect(calls).toHaveLength(0);
  });
  it.each([
    ["legacy", true, false],
    ["current", false, true],
    ["mixed", true, true],
  ] as const)("binds only the declared statistics on %s", async (instance, basic, advanced) => {
    const search = await call(instance, "return await safeline.capabilities()", "search");
    const execution = await call(instance, "return await safeline.capabilities()");
    expect(execution?.["value"]).toEqual(search?.["value"]);
    expect(search).toMatchObject({
      value: {
        "statistics.attackBasic": { available: basic },
        "statistics.attackAdvanced": { available: advanced },
      },
    });
    responses = [1, 2];
    const result = await call(
      instance,
      `
      async function read(fn) {
        try {
          return (await fn()).kind;
        } catch (error) {
          return error.detail.kind;
        }
      }
      return [await read(safeline.statistics.attackBasic), await read(safeline.statistics.attackAdvanced)];`,
    );
    expect(result).toMatchObject({
      value: [
        basic ? "scalar" : "capability_unavailable",
        advanced ? "scalar" : "capability_unavailable",
      ],
    });
    expect(calls.map((c) => c.path)).toEqual([
      ...(basic ? ["/api/stat/basic/attack"] : []),
      ...(advanced ? ["/api/stat/advance/attack"] : []),
    ]);
  });
  it("retains metadata and redaction while the original request preserves its envelope", async () => {
    const sites = { err: "", data: { data: [{ id: 7, note: token }], syncing: true, total: 1 } };
    responses = [sites, sites, { data: { id: 7 } }, [], "arm64"];
    const result = await call(
      "current",
      `
      const first=await safeline.sites.list();
      const original=await safeline.request({method:"GET",path:"/api/open/site"});
      return {first,original, detail:await safeline.sites.get({id:7}),
        rules:await safeline.rules.list(),arch:await safeline.system.arch()};`,
    );
    expect(result).toMatchObject({
      requestCount: 5,
      httpAttempts: 5,
      value: {
        first: {
          kind: "collection",
          total: 1,
          items: [{ id: 7 }],
          metadata: { syncing: true },
          envelope: { err: "" },
        },
        original: { data: { err: "", data: { data: [{ id: 7 }], syncing: true } } },
        detail: { kind: "unrecognized", value: { data: { id: 7 } } },
        rules: { items: [] },
        arch: { kind: "scalar", value: "arm64" },
      },
    });
    expect(calls[2]?.path).toBe("/api/open/site/7");
    expect(JSON.stringify(result)).not.toContain(token);
  });
  it("keeps original calls usable after parameter or response drift", async () => {
    responses = [{ data: { items: [], total: 0 } }, "detail", "list"];
    expect(
      await call(
        "changed",
        `
      const caps=await safeline.capabilities();
      return {caps, events:await safeline.events.list({page:0,page_size:5}),
        detail:await safeline.request({method:"GET",path:"/api/open/site/abc"}),
        list:await safeline.query({method:"GET",path:"/api/open/site",headers:{"X-Count":2}})};`,
      ),
    ).toMatchObject({
      value: {
        caps: {
          "events.list": { available: true, pagination: false },
          "sites.list": { available: false },
          "sites.get": { available: false },
        },
        events: { kind: "collection", items: [], total: 0 },
        detail: { data: "detail" },
        list: { value: "list" },
      },
    });
    expect(calls[0]?.page).toBe("0");
  });
  it("denies unsupported reads and caller overrides even with full permission", async () => {
    const result = await call(
      "mixed",
      `
      const get={method:"GET",path:"/api/open/site"};
      const attempts=[{...get,method:"POST"},{...get,body:{}},{...get,instance:"legacy"},
        {...get,path:"/api/open/system"},{...get,headers:{Authorization:"invalid"}}];
      for (const request of attempts) {
        try {
          await safeline.query(request);
          return false;
        } catch (error) {
          if (error.detail.dispatch !== "not-dispatched") return false;
        }
      }
      return true;`,
    );
    expect(result).toMatchObject({
      value: true,
      executionSummary: { requested: 5, notDispatched: 5 },
    });
    expect(calls).toHaveLength(0);
  });
  it("forwards explicit approval intent to the existing auto policy", async () => {
    responses = ["arm64"];
    const result = await call(
      "current",
      'return await safeline.query({method:"GET",path:"/api/open/system/arch",requestApproval:true})',
    );
    expect(result).toMatchObject({
      approvalUnavailable: true,
      requestCount: 1,
      value: { value: "arm64" },
    });
  });
  it("retains ambiguous or contradictory response data", async () => {
    const values = [[1], null, { data: { data: [], total: 0 }, total: 1 }, { data: { other: [] } }];
    responses = [...values];
    const result = await call(
      "current",
      "return await Promise.all(Array.from({length:4},()=>safeline.sites.list()))",
    );
    expect(result["value"]).toEqual(values.map((value) => ({ kind: "unrecognized", value })));
  });
});

function page(total: number, ...ids: number[]) {
  return { data: { nodes: ids.map((id) => ({ id })), total } };
}
const aggregate =
  'return await safeline.paginate({method:"GET",path:"/api/open/events",pageSize:2})';
describe("conservative event paging", () => {
  it.each(["current", "openapi"])("respects a smaller page size limit on %s", async (instance) => {
    responses = [page(1, 7)];
    const result = await call(
      instance,
      'return await safeline.paginate({method:"GET",path:"/api/open/events"})',
    );
    expect(result).toMatchObject({ value: { complete: true, items: [{ id: 7 }] } });
    expect(calls).toEqual([{ instance, path: "/api/open/events", page: "1" }]);
  });
  it.each(["legacy", "changed", "uncertain"])(
    "rejects unsupported paging before dispatch on %s",
    async (instance) => {
      expect(
        await call(instance, `try { ${aggregate} } catch (e) {return e.detail.kind}`),
      ).toMatchObject({ value: "capability_unavailable" });
      expect(calls).toHaveLength(0);
    },
  );
  it("shares the ordinary request budget and stops iteration on break", async () => {
    responses = [page(3, 1, 2), page(3, 3), page(3, 1, 2)];
    const result = await call(
      "current",
      `
      const before=await runtime.budget();
      const options={method:"GET",path:"/api/open/events",pageSize:2};
      const result=await safeline.paginate(options);
      for await(const part of safeline.pages(options)){break}
      return {result,used:before.remainingRequests-(await runtime.budget()).remainingRequests};`,
    );
    expect(result).toMatchObject({
      requestCount: 3,
      httpAttempts: 3,
      value: {
        used: 3,
        result: {
          items: [{ id: 1 }, { id: 2 }, { id: 3 }],
          pagesFetched: 2,
          total: 3,
          complete: true,
          stopReason: "total",
        },
      },
    });
    expect(calls.map((c) => c.page)).toEqual(["1", "2", "1"]);
  });
  it.each([
    { reason: "repeated_page", last: page(4, 2, 3) },
    { reason: "empty_page", last: page(4) },
    { reason: "short_page", last: page(4, 3) },
    { reason: "inconsistent_total", last: page(3, 3) },
    { reason: "unexpected_shape", last: { data: { nodes: [], total: "4" } } },
    { reason: "unexpected_shape", last: { data: { nodes: [], items: [], total: 4 } } },
    { reason: "page_error", last: new Error("offline") },
  ])("reports incomplete data on $reason", async ({ reason, last }) => {
    responses = [page(4, 1, 2), last];
    const result = await call("current", aggregate);
    expect(result).toMatchObject({ value: { complete: false, stopReason: reason, total: 4 } });
    expect(calls).toHaveLength(2);
  });
  it("distinguishes zero results from a page limit", async () => {
    responses = [page(0), page(3, 1, 2)];
    expect(await call("current", aggregate)).toMatchObject({
      value: { complete: true, items: [], total: 0 },
    });
    expect(
      await call("current", aggregate.replace("pageSize:2", "pageSize:2,maxPages:1")),
    ).toMatchObject({ value: { complete: false, stopReason: "max_pages", pagesFetched: 1 } });
  });
  it("ends with partial results when a prior request uses the last available slot", async () => {
    responses = [...Array(49).fill("arm64"), page(3, 1, 2)];
    const result = await call(
      "current",
      `for(let n=0;n<49;n++) await safeline.system.arch();${aggregate}`,
    );
    expect(result).toMatchObject({
      requestCount: 50,
      value: { complete: false, stopReason: "budget", pagesFetched: 1 },
    });
    expect(calls).toHaveLength(50);
  });
});
