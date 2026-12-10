import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { expect, it } from "vitest";
import { z } from "zod";

it("adds SDK text fallback only when the tool did not supply content", async () => {
  const server = new McpServer(
    { name: "synthetic-result-contract", version: "1" },
    { logger: {}, openTelemetry: false },
  );
  server.registerTool(
    "structured",
    { inputSchema: z.object({}), outputSchema: z.object({ value: z.number() }) },
    async () => ({ structuredContent: { value: 1 } }),
  );
  server.registerTool("explicit", { inputSchema: z.object({}) }, async () => ({
    content: [{ type: "text", text: "explicit text" }],
    structuredContent: { value: 2 },
  }));
  const client = new Client({ name: "synthetic-result-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const fallback = await client.callTool({ name: "structured", arguments: {} });
    expect(fallback.content).toEqual([{ type: "text", text: '{"value":1}' }]);
    expect(fallback.structuredContent).toEqual({ value: 1 });
    const explicit = await client.callTool({ name: "explicit", arguments: {} });
    expect(explicit.content).toEqual([{ type: "text", text: "explicit text" }]);
    expect(explicit.structuredContent).toEqual({ value: 2 });
  } finally {
    await client.close();
    await server.close();
  }
});
