import path from "node:path";
import { describe, expect, it } from "vitest";
import { RawStdioServer, SyntheticSafeLineServer } from "./helpers/raw-stdio.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "raw-write-cancel", version: "1" },
};

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected JSON object");
  }
  return value as Record<string, unknown>;
}

describe("STDIO cancellation after a mutation was applied", () => {
  for (const modern of [false, true]) {
    for (const conventional of [false, true]) {
      it(`${modern ? "modern" : "legacy"} ${conventional ? "conventional" : "Code Mode"} never replays the write`, async () => {
        const upstream = await SyntheticSafeLineServer.start();
        let child: RawStdioServer | undefined;
        try {
          child = await RawStdioServer.start({
            label: "applied-write-cancellation",
            args: [
              CLI_ENTRY,
              "--url",
              upstream.url,
              "--permission",
              "full",
              ...(conventional ? ["--codemode=false"] : []),
            ],
          });
          const envelope = modern ? { _meta: MODERN_META } : {};
          const opening = await child.request(
            modern ? "server/discover" : "initialize",
            modern
              ? envelope
              : {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  clientInfo: { name: "raw-write-cancel", version: "1" },
                },
          );
          expect(opening.error).toBeUndefined();
          if (!modern) await child.notify("notifications/initialized");
          const listed = record((await child.request("tools/list", envelope)).result);
          const tools = listed["tools"];
          if (!Array.isArray(tools)) throw new Error("Missing tool list");
          const tool = tools
            .map(record)
            .find((tool) => String(tool["description"]).includes("POST /api/open/site"));
          if (conventional && typeof tool?.["name"] !== "string") {
            throw new Error("Missing authorized mutation tool");
          }
          const pending = child.startRequest("tools/call", {
            ...envelope,
            name: conventional ? tool?.["name"] : "execute",
            arguments: conventional
              ? { body: { domain: "pending-write.test" } }
              : {
                  code: 'return await safeline.request({ method: "POST", path: "/api/open/site", body: { domain: "pending-write.test" } });',
                },
          });
          // A cancelled MCP request is intentionally unanswered. Observe cancellation
          // through the upstream socket, rather than a response or elapsed sleep.
          void pending.response.catch(() => undefined);
          const applied = await upstream.waitForMutation();
          expect(upstream.mutationCount).toBe(1);
          await child.notify("notifications/cancelled", {
            ...envelope,
            requestId: pending.id,
          });
          await upstream.waitForApiAbort(applied);
          const stillServing = await child.request("tools/call", {
            ...envelope,
            name: "instances",
            arguments: {},
          });
          expect(stillServing.error).toBeUndefined();
          child.closeStdin();
          expect(await child.waitForExit()).toEqual({ code: 0, signal: null });
          expect(child.hasResponseFor(pending.id)).toBe(false);
          expect(upstream.mutationCount).toBe(1);
          expect(upstream.apiRequests).toHaveLength(1);
          child.assertProtocolClean();
        } finally {
          try {
            await child?.stop();
          } finally {
            await upstream.close();
          }
        }
      });
    }
  }
});
