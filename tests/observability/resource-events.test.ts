import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { parseCliArgs } from "../../src/cli/config.js";
import { InstanceManager } from "../../src/instances/manager.js";
import {
  endCall,
  recordOutput,
  recordResource,
  startCall,
  startSession,
} from "../../src/observability/context.js";
import type { RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder } from "../../src/observability/record.js";
import { setupObservability } from "../../src/observability/setup.js";
import { ResourceStore } from "../../src/resources/store.js";
import { createSafeLineMcpServer } from "../../src/server/mcp-server.js";
import { SyntheticSafeLineServer } from "../e2e/helpers/raw-stdio.js";

function observed() {
  const events: RuntimeEvent[] = [];
  const recorder = new EventRecorder({ sinks: [(event) => void events.push(event)] });
  const session = startSession(recorder, { toolMode: "conventional" });
  const call = startCall(session, "artifacts_read");
  return { events, scope: call.scope };
}

describe("resource event boundaries", () => {
  it.each(["off", "memory", "file"] as const)(
    "keeps reads independent of %s diagnostics, including queue degradation",
    async (mode) => {
      const home = await mkdtemp(join(homedir(), ".safeline-resource-events-"));
      const directory = join(home, "logs");
      const setup = await setupObservability({
        mode,
        level: "info",
        ...(mode === "file" ? { directory } : {}),
      });
      const store = new ResourceStore();
      try {
        const scope = startCall(
          startSession(setup.recorder, { toolMode: "conventional" }),
          "artifacts_read",
        ).scope;
        const session = store.createSession(() => true);
        const payload = Buffer.from("private synthetic resource payload");
        const transaction = session.reserve("fixture", [
          { path: "/value/private", kind: "text", mimeType: "text/plain", bytes: payload },
        ]);
        const uri = transaction.references[0]?.uri;
        if (uri === undefined) throw new Error("missing reference");
        transaction.commit([uri]);
        let last = "";
        for (let index = 0; index < 1200; index += 1) {
          last = session.read("fixture", uri, 0, 1024, undefined, (fact) =>
            recordResource(scope, fact),
          ).data;
        }
        expect(Buffer.from(last, "base64")).toEqual(payload);
        expect(setup.sinkState()).toBe(mode === "file" ? "degraded" : mode);
        const events = setup.memory.snapshot();
        expect(events.filter((event) => event.eventName === "resource.activity")).toHaveLength(
          mode === "off" ? 0 : 1200,
        );
        await setup.close();
        let serialized = JSON.stringify(events);
        if (mode === "file") {
          for (const name of await readdir(directory)) {
            if (name.endsWith(".jsonl"))
              serialized += await readFile(join(directory, name), "utf8");
          }
        }
        expect(serialized).not.toContain(uri);
        expect(serialized).not.toContain("/value/private");
        expect(serialized).not.toContain("private synthetic resource payload");
        expect(session.read("fixture", uri).eof).toBe(true);
      } finally {
        store.close();
        await setup.close();
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
      }
    },
  );

  it("isolates native reads and releases each SDK session on a shared manager", async () => {
    const events: RuntimeEvent[] = [];
    const recorder = new EventRecorder({ sinks: [(event) => void events.push(event)] });
    const upstream = await SyntheticSafeLineServer.start();
    const config = parseCliArgs(["--url", upstream.url, "--permission", "full"], {
      SAFELINE_TOKEN: "fixture",
    });
    const manager = new InstanceManager(config.instances, { recorder });
    const first = new Client({ name: "first", version: "1" });
    const second = new Client({ name: "second", version: "1" });

    async function publish(client: Client, codemode: boolean): Promise<string> {
      const server = createSafeLineMcpServer(manager, { codemode });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const name = codemode
        ? "execute"
        : (await client.listTools()).tools.find((tool) =>
            tool.description?.includes("POST /api/open/site"),
          )?.name;
      if (!name) throw new Error("Missing resource producer");
      const data = `data:text/plain,${"%41".repeat(768)}`;
      const result = await client.callTool({
        name,
        arguments: codemode
          ? { code: `return ${JSON.stringify(data)};` }
          : { body: { domain: data } },
      });
      const link = result.content.find((block) => block.type === "resource_link");
      if (!link) throw new Error("Missing resource link");
      return link.uri;
    }

    try {
      await manager.initializeAll();
      const firstUri = await publish(first, true);
      const secondUri = await publish(second, false);
      expect(firstUri).not.toBe(secondUri);
      expect(manager.resourceStore.stats().entries).toBe(2);
      const before = events.length;
      const text = "A".repeat(768);
      await expect(first.readResource({ uri: firstUri })).resolves.toMatchObject({
        contents: [{ uri: firstUri, mimeType: "text/plain", text }],
      });
      await expect(second.readResource({ uri: firstUri })).rejects.toMatchObject({
        code: -32602,
        data: { code: "resource_unavailable" },
      });
      await first.close();
      expect(manager.resourceStore.stats().entries).toBe(1);
      await expect(second.readResource({ uri: secondUri })).resolves.toMatchObject({
        contents: [{ uri: secondUri, mimeType: "text/plain", text }],
      });
      await second.close();
      expect(manager.resourceStore.stats()).toMatchObject({ entries: 0, bytes: 0 });
      expect(upstream.apiRequests).toHaveLength(1);

      const reads = events.slice(before);
      const starts = reads.filter((event) => event.eventName === "call.start");
      expect(starts).toHaveLength(3);
      expect(starts[0]?.sessionId).not.toBe(starts[1]?.sessionId);
      expect(starts[1]?.sessionId).toBe(starts[2]?.sessionId);
      for (const [index, start] of starts.entries()) {
        expect(reads.filter((event) => event.callId === start.callId)).toMatchObject([
          { eventName: "call.start", tool: "resources_read" },
          {
            eventName: "resource.activity",
            action: "read",
            outcome: index === 1 ? "unavailable" : "success",
            parentId: start.eventId,
            sessionId: start.sessionId,
          },
          { eventName: "output.end", dropped: false },
          { eventName: "call.end", outcome: index === 1 ? "failure" : "success" },
        ]);
      }
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain("safeline-resource://");
      expect(serialized).not.toContain(text);
    } finally {
      await Promise.all([first.close(), second.close()]);
      await manager.close();
      await upstream.close();
    }
  });

  it("records read facts with a call parent and no operation, attempt or capability", () => {
    const { events, scope } = observed();
    const store = new ResourceStore();
    const session = store.createSession(() => true);
    const bytes = Buffer.from("safe synthetic content".repeat(200));
    const transaction = session.reserve("fixture", [
      { path: "/value", kind: "text", mimeType: "text/plain", bytes },
    ]);
    const reference = transaction.references[0];
    if (reference === undefined) throw new Error("missing test reference");
    transaction.commit([reference.uri]);
    const chunk = session.read("fixture", reference.uri, 0, 1, undefined, (fact) =>
      recordResource(scope, fact),
    );
    const text = JSON.stringify(chunk);
    recordOutput(scope, { truncated: false, dropped: false, outputBytes: Buffer.byteLength(text) });
    endCall(scope, {
      tool: "artifacts_read",
      outcome: "success",
      isError: false,
      startedAtMs: performance.now(),
    });
    const resource = events.find((event) => event.eventName === "resource.activity");
    expect(resource).toMatchObject({
      action: "read",
      outcome: "success",
      bytes: 1,
      count: 1,
      callId: scope.callId,
      parentId: scope.callStartEventId,
    });
    expect(events.filter((event) => event.eventName === "output.end")).toHaveLength(1);
    expect(
      events.some(
        (event) => event.eventName.startsWith("http.") || event.eventName.startsWith("operation."),
      ),
    ).toBe(false);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(reference.uri);
    expect(serialized).not.toContain("safe synthetic content");
    expect(serialized).not.toContain("/value");
    session.close();
    store.close();
  });

  it("keeps unavailable and expired records indistinguishable to callers", () => {
    let now = 100;
    const store = new ResourceStore({ now: () => now, ttlMs: 10 });
    const session = store.createSession(() => true);
    const transaction = session.reserve("fixture", [
      { path: "/value", kind: "json", mimeType: "application/json", bytes: Buffer.from("[]") },
    ]);
    const ref = transaction.references[0];
    if (ref === undefined) throw new Error("missing test reference");
    transaction.commit([ref.uri]);
    now += 11;
    const errors: string[] = [];
    for (const uri of [ref.uri, `safeline-resource://${"a".repeat(48)}`, "file:///unavailable"]) {
      try {
        session.read("fixture", uri);
      } catch (error) {
        errors.push(String(error));
      }
    }
    expect(errors).toHaveLength(3);
    expect(new Set(errors).size).toBe(1);
    expect(errors.join()).not.toContain(ref.uri);
    store.close();
  });
});
