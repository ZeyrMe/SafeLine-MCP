import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RawStdioServer, SyntheticSafeLineServer } from "../tests/e2e/helpers/raw-stdio.ts";

const mode = process.argv[2] ?? "file";
const pace = Number(process.argv[3] ?? 4);
const adapter = process.argv[4] ?? "conventional";
assert.ok(process.argv.length <= 5 && ["conventional", "codemode"].includes(adapter));
assert.ok(["memory", "file"].includes(mode) && Number.isInteger(pace) && pace >= 0 && pace <= 50);
const codemode = adapter === "codemode";
const batch = codemode ? 25 : 1;
const checkpoints = [100, 225, 275, 400, 600, 900, 1200];
const total = checkpoints.at(-1);
const root = await mkdtemp(path.join(homedir(), ".safeline-session-"));
const directory = path.join(root, "logs");
let mock;
let child;
try {
  mock = await SyntheticSafeLineServer.start();
  child = await RawStdioServer.start({
    label: "long-session",
    args: [
      path.resolve("dist/cli/index.js"),
      `--codemode=${codemode}`,
      "--url",
      mock.url,
      "--permission=readonly",
      `--log=${mode}`,
      ...(mode === "file" ? ["--log-dir", directory] : []),
    ],
  });
  const rpc = async (method, params = {}) => {
    const response = await child.request(method, {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "long-session", version: "1" },
      },
    });
    assert.equal(response.error, undefined);
    return response.result;
  };
  await rpc("server/discover");
  const { tools } = await rpc("tools/list");
  const get = tools.find((tool) => tool.description.includes("GET /api/open/events"));
  assert.ok(codemode ? tools.some((tool) => tool.name === "execute") : get);
  const call = async (name, args) => {
    const { structuredContent } = await rpc("tools/call", { name, arguments: args });
    assert.equal(structuredContent.ok, true);
    return structuredContent.value;
  };
  const query = (action, params) =>
    codemode
      ? call("execute", { code: `return await chain.${action}(${JSON.stringify(params)});` })
      : call("operation_chain", { action, ...params });
  let first;
  let firstUntil;
  let previous;
  const samples = [];
  for (let count = batch; count <= total; count += batch) {
    if (codemode) {
      const totals = await call("execute", {
        code: `const results = await Promise.all(Array.from({length: ${batch}}, () => safeline.request({method: "GET", path: "/api/open/events"}))); return results.map(result => result.data.data.total);`,
      });
      assert.deepEqual(totals, Array(batch).fill(1));
    } else {
      const result = await call(get.name, {});
      assert.equal(result.data.total, 1);
    }
    if (pace) await delay(pace);
    if (!checkpoints.includes(count)) continue;
    await delay(100);
    const times = [];
    for (let repetition = 0; repetition < 4; repetition++) {
      const start = performance.now();
      const page = await query("list", { limit: 1 });
      const middle = performance.now();
      const callId = page.items?.[0]?.callId;
      assert.ok(callId, `list unavailable at ${count}`);
      first ??= callId;
      firstUntil ??= page.window.until;
      if (repetition === 0) assert.notEqual(callId, previous);
      else assert.equal(callId, previous);
      previous = callId;
      const detail = await query("read", { callId, limit: 1 });
      const end = performance.now();
      assert.equal(detail.items?.[0]?.serviceOutcome, "success", `read unavailable at ${count}`);
      assert.equal(detail.observedCounts.httpAttempts, batch);
      if (count >= (codemode ? 400 : 275)) {
        assert.equal(page.status, "partial");
        assert.equal(page.history, "recent_memory");
      }
      times.push(middle - start, end - middle);
      if (repetition === 0) {
        assert.ok(page.nextCursor);
        const next = await query("list", { limit: 1, cursor: page.nextCursor });
        assert.ok(next.items?.[0]?.callId, `cursor unavailable at ${count}`);
        assert.notEqual(next.items[0].callId, callId);
        times.push(performance.now() - end);
      }
    }
    samples.push({ count, samples: times.length, maxMs: Math.round(Math.max(...times)) });
  }
  const older = await query("read", { callId: first, limit: 1 });
  const window = await query("list", { until: firstUntil, limit: 1 });
  assert.equal(mock.swaggerRequests.length, 1);
  assert.equal(mock.apiRequests.length, total);
  assert.equal(mock.mutationCount, 0);
  child.closeStdin();
  assert.equal((await child.waitForExit()).code, 0);
  child.assertProtocolClean();
  let persistence;
  if (mode === "file") {
    const segments = (await readdir(directory)).filter((name) => name.endsWith(".jsonl")).sort();
    assert.ok(segments.length >= 1 && segments.length <= 2);
    const events = [];
    for (const segment of segments) {
      const text = await readFile(path.join(directory, segment), "utf8");
      assert.ok(!text.includes(child.token) && !text.includes("/api/open/events"));
      for (const line of text.trimEnd().split("\n").slice(1)) events.push(JSON.parse(line));
    }
    const gaps = events.filter((event) => event.eventName === "sink.gap");
    const dropped = gaps.reduce((count, gap) => count + gap.dropped, 0);
    assert.equal(events.at(-1)?.eventName, "process.end");
    assert.equal(events.at(-1).seq + 1 - events.length, dropped);
    assert.ok(events.every((event, index) => index === 0 || event.seq > events[index - 1].seq));
    const sink = events.at(-1)?.sinkState;
    const starts = events.filter((event) => event.eventName === "operation.start").length;
    const ends = events.filter((event) => event.eventName === "operation.end").length;
    persistence = {
      segments: segments.length,
      sink,
      events: events.length,
      starts,
      ends,
      gaps: gaps.length,
      dropped,
    };
    if (sink === "file") {
      if (!codemode) assert.equal(segments.length, 2);
      assert.equal(starts, total);
      assert.equal(ends, total);
      assert.equal(gaps.length, 0);
      assert.equal(child.stderrText, "");
      if (process.platform !== "win32") {
        assert.equal(older.items?.[0]?.serviceOutcome, "success");
        assert.equal(window.items?.[0]?.callId, first);
      }
    } else {
      assert.equal(sink, "degraded");
      assert.ok(dropped > 0 && gaps.every((gap) => gap.gap === "queue"));
      assert.match(
        child.stderrText,
        /^\[safeline-mcp\] Local diagnostic log degraded \(queue\); continuing in memory\n$/,
      );
      assert.equal(pace, 0, "unexpected loss during paced run");
    }
  } else {
    assert.equal(older.status, "unavailable");
    assert.equal(window.status, "unavailable");
    assert.equal(child.stderrText, "");
  }
  console.log(
    JSON.stringify({
      mode,
      adapter,
      pace,
      batch,
      samples,
      historical: older.status,
      window: window.status,
      persistence,
    }),
  );
} finally {
  await child?.stop();
  await mock?.close();
  await rm(root, { recursive: true, force: true });
}
