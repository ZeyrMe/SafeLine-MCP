import http from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RawStdioServer, SyntheticSafeLineServer } from "./helpers/raw-stdio.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");
const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

describe("STDIO entry safety boundaries", () => {
  for (const conventional of [false, true]) {
    it(`bounds startup input while discovery is blocked (${conventional ? "conventional" : "Code Mode"})`, async () => {
      const upstream = await SyntheticSafeLineServer.start();
      upstream.holdSwaggerRequests();
      let child: RawStdioServer | undefined;
      try {
        child = await RawStdioServer.start({
          label: "startup-bound",
          args: [CLI_ENTRY, "--url", upstream.url, ...(conventional ? ["--codemode=false"] : [])],
        });
        await upstream.waitForSwaggerRequest(() => true);
        // Each frame is smaller than the SDK's per-frame input cap. Their total
        // crosses the startup byte cap, without a factory or handler being ready.
        const padding = "x".repeat(128 * 1024);
        for (let index = 0; index < 100; index += 1) {
          try {
            await child.notify("notifications/test-startup-flood", { padding });
          } catch {
            // The bounded startup path can close the pipe before the last write.
            break;
          }
        }
        expect(await child.waitForExit()).toEqual({ code: 1, signal: null });
        expect(child.stderrText).toContain("Startup input limit exceeded");
        expect(upstream.apiRequests).toHaveLength(0);
        expect(upstream.swaggerRequests).toHaveLength(1);
        child.assertProtocolClean();
      } finally {
        try {
          await child?.stop();
        } finally {
          await upstream.close();
        }
      }
    });

    it(`redacts entry-generated version errors (${conventional ? "conventional" : "Code Mode"})`, async () => {
      const upstream = await SyntheticSafeLineServer.start();
      let child: RawStdioServer | undefined;
      try {
        child = await RawStdioServer.start({
          label: "entry-error-secret",
          args: [CLI_ENTRY, "--url", upstream.url, ...(conventional ? ["--codemode=false"] : [])],
        });
        const rejected = await child.request("server/discover", {
          _meta: {
            ...modernMeta,
            "io.modelcontextprotocol/protocolVersion": child.token,
          },
        });
        expect(rejected.error?.code).toBe(-32022);
        expect(JSON.stringify(rejected)).toContain("[REDACTED]");
        expect(JSON.stringify(rejected)).not.toContain(child.token);
        const discovered = await child.request("server/discover", { _meta: modernMeta });
        expect(discovered.error).toBeUndefined();
        const invalidTool = await child.request("tools/call", {
          _meta: modernMeta,
          name: child.token,
          arguments: {},
        });
        if (!conventional) expect(invalidTool.error?.code).toBe(-32602);
        expect(JSON.stringify(invalidTool)).not.toContain(child.token);
        child.closeStdin();
        expect(await child.waitForExit()).toEqual({ code: 0, signal: null });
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

  it("does not mistake completed POST input for an aborted response", async () => {
    const upstream = await SyntheticSafeLineServer.start();
    const request = http.request(`${upstream.url}/api/open/site`, {
      method: "POST",
      agent: false,
      headers: { "content-type": "application/json" },
    });
    // Only the synthetic response is withheld. No cancellation has occurred yet.
    request.on("error", () => undefined);
    request.end(JSON.stringify({ domain: "pending-write.test" }));
    try {
      const applied = await upstream.waitForMutation();
      await expect(upstream.waitForApiAbort(applied, 100)).rejects.toThrow("Timed out");
      expect(request.destroyed).toBe(false);
      request.destroy();
      await upstream.waitForApiAbort(applied);
    } finally {
      request.destroy();
      await upstream.close();
    }
  });
});
