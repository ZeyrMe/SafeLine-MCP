import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const mode = process.argv[2] ?? "codemode";
assert.ok(process.argv.length <= 3 && ["codemode", "conventional"].includes(mode));
const codex = process.env.CODEX_BIN;
assert.ok(
  codex && isAbsolute(codex),
  "Set CODEX_BIN to the absolute path of a trusted Codex executable",
);
const fixture = fileURLToPath(new URL("./client-fixture.mjs", import.meta.url));
const home = await mkdtemp(join(tmpdir(), "safeline-codex-"));
const server = "fixture";
const child = spawn(
  codex,
  [
    "app-server",
    "-c",
    "check_for_update_on_startup=false",
    "-c",
    "analytics.enabled=false",
    "-c",
    "feedback.enabled=false",
    "-c",
    `mcp_servers.fixture.command=${JSON.stringify(process.execPath)}`,
    "-c",
    `mcp_servers.fixture.args=${JSON.stringify([fixture, mode])}`,
  ],
  {
    cwd: home,
    env: {
      HOME: home,
      CODEX_HOME: home,
      TMPDIR: home,
      PATH: process.env.PATH,
      OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
      ...(process.platform === "win32"
        ? { USERPROFILE: home, SystemRoot: process.env.SystemRoot }
        : {}),
    },
    stdio: ["pipe", "pipe", "ignore"],
  },
);
const closed = once(child, "close").catch(() => undefined);
const output = createInterface({ input: child.stdout });
const replies = output[Symbol.asyncIterator]();
const input = createInterface({ input: process.stdin, terminal: false });
const commands = input[Symbol.asyncIterator]();
const send = (data) => child.stdin.write(`${JSON.stringify(data)}\n`);
const show = (data) => process.stdout.write(`${JSON.stringify(data)}\n`);
let serial = 0;
let calls = 0;
let forms = 0;
let textBytes = 0;

async function request(method, params, decision = "decline") {
  const id = ++serial;
  const timeout = setTimeout(() => output.close(), 65000);
  try {
    send({ id, method, params });
    for (;;) {
      const { value, done } = await replies.next();
      assert.ok(!done, "Codex app-server closed unexpectedly or timed out");
      const frame = JSON.parse(value);
      if (frame.method && frame.id !== undefined) {
        const form = frame.params;
        assert.ok(
          frame.method === "mcpServer/elicitation/request" &&
            form.mode === "form" &&
            form.serverName === server &&
            form.requestedSchema.properties.confirm.type === "boolean",
          "Unexpected app-server request",
        );
        const accept =
          decision === "accept-fixture" &&
          forms === 0 &&
          form.message ===
            [
              "Approve this SafeLine request?",
              'Instance: "fixture"',
              'Operation: "POST /api/open/site"',
              'Method: "POST"',
              'Path: "/api/open/site"',
              "Query: {}",
              "Headers: {}",
              'Body: {"domain":"fixture.test"}',
              'Tier: "full"',
            ].join("\n");
        forms++;
        const action = accept ? "accept" : "decline";
        show({ fixtureForm: form.message, simulatedDecision: action });
        send({
          id: frame.id,
          result: { action, content: accept ? { confirm: true } : null, _meta: null },
        });
      } else if (frame.id === id) {
        if (frame.error) throw new Error(`Codex ${method} failed: ${frame.error.code}`);
        return frame.result;
      }
    }
  } finally {
    clearTimeout(timeout);
  }
}

try {
  await request("initialize", {
    clientInfo: { name: "fixture_lab", title: "Offline check", version: "1.0" },
    capabilities: { experimentalApi: true },
  });
  send({ method: "initialized" });
  const { thread } = await request("thread/start", { cwd: home, ephemeral: true });
  const threadId = thread.id;
  const inventory = await request("mcpServerStatus/list", { threadId, serverName: server });
  const entry = inventory.data.find((item) => item.name === server);
  assert.ok(entry?.serverCapabilities?.tools && Object.keys(entry.tools).length);
  const tools = Object.values(entry.tools);
  show({ tools, resources: !!entry.serverCapabilities.resources });
  for await (const line of commands) {
    if (line === "quit") break;
    const command = JSON.parse(line);
    assert.ok(Object.hasOwn(entry.tools, command.name), "Unknown fixture tool");
    const reply = await request(
      "mcpServer/tool/call",
      {
        server,
        threadId,
        tool: command.name,
        arguments: command.arguments ?? {},
      },
      command.decision,
    );
    calls++;
    const text = reply.content.find((item) => item.type === "text")?.text;
    assert.ok(text);
    textBytes += Buffer.byteLength(text);
    assert.deepEqual(JSON.parse(text), reply.structuredContent);
    show(reply.structuredContent);
  }
  show({ calls, forms, textBytes, toolBytes: Buffer.byteLength(JSON.stringify(tools)) });
} finally {
  input.close();
  child.stdin.end();
  const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
  await closed;
  clearTimeout(kill);
  await rm(home, { recursive: true, force: true });
}
