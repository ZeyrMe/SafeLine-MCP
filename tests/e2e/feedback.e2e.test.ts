import path from "node:path";
import { describe, expect, it } from "vitest";
import { type JsonRpcFrame, RawStdioServer, SyntheticSafeLineServer } from "./helpers/raw-stdio.js";

const CLI = path.resolve(process.cwd(), "dist/cli/index.js");
const MODERN = "2026-07-28";
const CLIENT = { name: "feedback-private-client", version: "1.0.0" };
const READY = "feedback-private-ready";
const BROKEN = "feedback-private-broken";
const MISSING_SCHEMA = "/feedback-private-schema.json";
const MISSING_CALL = "feedback-private-call";
const SCENARIOS = [
  ...["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", MODERN].map((revision) => ({
    revision,
    log: "memory",
  })),
  { revision: MODERN, log: "off" },
];

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected an object");
  return Object.fromEntries(Object.entries(value));
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Expected an array");
  return value.map(record);
}

function expectDraft(
  frame: JsonRpcFrame,
  codemode: boolean,
  kind: string,
  statuses: readonly string[],
  privateValues: readonly string[],
): void {
  expect(frame.error).toBeUndefined();
  const result = record(frame.result);
  expect(result["isError"]).not.toBe(true);
  const structured = record(result["structuredContent"]);
  const content = records(result["content"]);
  expect(content).toHaveLength(1);
  expect(content[0]?.["type"]).toBe("text");
  expect(JSON.parse(String(content[0]?.["text"]))).toEqual(structured);
  expect(structured["resources"]).toBeUndefined();
  expect(structured["truncated"]).not.toBe(true);
  if (codemode) {
    expect(structured["requestCount"]).toBe(0);
    expect(structured["httpAttempts"]).toBe(0);
    expect(structured["executionSummary"]).toMatchObject({ requested: 0 });
  }
  const value = record(structured["value"]);
  expect(value).toMatchObject({
    kind,
    draft: { title: expect.stringMatching(/\S/), body: expect.stringMatching(/\S/) },
    guidance: expect.stringMatching(/\S/),
    issueUrl: "https://github.com/ZeyrMe/SafeLine-MCP/issues/new",
  });
  expect(statuses).toContain(record(value["diagnostics"])["status"]);
  const serialized = JSON.stringify(value);
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(4 * 1024);
  for (const marker of privateValues) expect(serialized).not.toContain(marker);
  expect(serialized).not.toMatch(/"(?:processId|sessionId|instanceId|callId|eventId|logs)":/);
}

describe("local feedback drafts over raw STDIO", () => {
  for (const codemode of [true, false]) {
    const mode = codemode ? "Code Mode" : "conventional";
    it.each(SCENARIOS)(`${mode} $revision with logging $log`, async ({ revision, log }) => {
      const upstream = await SyntheticSafeLineServer.start();
      let child: RawStdioServer | undefined;
      try {
        child = await RawStdioServer.start({
          label: `feedback-${codemode}-${revision}-${log}`,
          args: [
            CLI,
            `--codemode=${codemode}`,
            `--log=${log}`,
            "--instance",
            JSON.stringify({ name: READY, url: upstream.url }),
            "--instance",
            JSON.stringify({ name: BROKEN, url: upstream.url, swaggerUrl: MISSING_SCHEMA }),
          ],
        });
        const server = child;
        const modern = revision === MODERN;
        const envelope = modern
          ? {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": revision,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": CLIENT,
              },
            }
          : {};
        const opening = modern
          ? await server.request("server/discover", envelope)
          : await server.request("initialize", {
              protocolVersion: revision,
              capabilities: {},
              clientInfo: CLIENT,
            });
        expect(opening.error).toBeUndefined();
        if (modern) expect(record(opening.result)["resultType"]).toBe("complete");
        else {
          expect(record(opening.result)["protocolVersion"]).toBe(revision);
          await server.notify("notifications/initialized");
        }
        const listed = await server.request("tools/list", envelope);
        expect(listed.error).toBeUndefined();
        const tools = records(record(listed.result)["tools"]);
        const names = tools.map((tool) => tool["name"]);
        if (codemode) expect(names.sort()).toEqual(["execute", "instances", "search"]);
        else expect(names.filter((name) => name === "feedback")).toHaveLength(1);
        const before = upstream.allRequests.map((request) => request.path).sort();
        expect(before).toEqual([MISSING_SCHEMA, "/swagger/doc.json"]);
        const encoded = Buffer.from(server.token).toString("base64");
        const privateValues = [
          CLIENT.name,
          READY,
          BROKEN,
          MISSING_SCHEMA,
          MISSING_CALL,
          "127.0.0.1",
          server.homeDir,
          server.token,
          encoded,
        ];
        const draft = (instance: string, input: Record<string, unknown>) =>
          server.request("tools/call", {
            ...envelope,
            name: codemode ? "execute" : "feedback",
            arguments: codemode
              ? { instance, code: `return await feedback.draft(${JSON.stringify(input)});` }
              : { instance, ...input },
          });
        expectDraft(
          await draft(BROKEN, { kind: "bug", diagnostics: { area: "discovery" } }),
          codemode,
          "bug",
          log === "off" ? ["unavailable"] : ["available", "partial"],
          privateValues,
        );
        expectDraft(
          await draft(READY, { kind: "compatibility", diagnostics: { callId: MISSING_CALL } }),
          codemode,
          "compatibility",
          ["unavailable"],
          privateValues,
        );
        expectDraft(
          await draft(READY, { kind: "enhancement" }),
          codemode,
          "enhancement",
          ["not_requested"],
          privateValues,
        );
        const invalid = await draft(READY, { kind: "bug", diagnostics: { area: encoded } });
        if (invalid.error) expect(invalid.error.code).toBe(-32602);
        else expect(record(invalid.result)["isError"]).toBe(true);
        server.closeStdin();
        expect(await server.waitForExit()).toEqual({ code: 0, signal: null });
        server.assertProtocolClean();
        expect(JSON.stringify(server.stdoutFrames)).not.toContain(encoded);
        expect(server.stderrText).not.toContain(encoded);
        expect(upstream.allRequests.map((request) => request.path).sort()).toEqual(before);
        expect(upstream.apiRequests).toHaveLength(0);
      } finally {
        try {
          await child?.stop();
        } finally {
          await upstream.close();
        }
      }
    });
  }
});
