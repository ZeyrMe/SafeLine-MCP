import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { formatAndTruncateOutput } from "../dist/codemode/output.js";
import { ResourceStore } from "../dist/resources/store.js";

const warmups = 10;
const samples = 30;
const instance = "fixture";
const secrets = ["local-example+42"];
const baselineDirectory = process.argv[2];
const memoryMode = process.argv[3];
const baseline = baselineDirectory
  ? await import(pathToFileURL(path.resolve(baselineDirectory, "codemode/output.js")).href)
  : { formatAndTruncateOutput };

function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return Buffer.concat([uint32(data.length), body, uint32((crc ^ 0xffffffff) >>> 0)]);
}

function icon(seed) {
  const width = 32;
  const height = 40;
  const header = Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 6, 0, 0, 0])]);
  const stride = width * 4 + 1;
  const pixels = Buffer.alloc(height * stride);
  for (let index = 0; index < pixels.length; index++) {
    if (index % stride === 0) continue;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pixels[index] = seed >>> 24;
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const fixtures = {
  sites: { sites: Array.from({ length: 18 }, (_, id) => ({ id, icon: icon(id + 13) })) },
  ips: Array.from({ length: 5000 }, (_, id) => `10.0.${Math.floor(id / 256)}.${id % 256}`),
  routing: {
    routes: Array.from({ length: 347 }, (_, id) => ({ id, target: { path: "x".repeat(200) } })),
  },
  rules: Array.from({ length: 1000 }, (_, id) => ({ id, enabled: true, text: "rule ".repeat(50) })),
  orders: Array.from({ length: 800 }, (_, id) => ({ id, price: 12.55, note: "x".repeat(150) })),
};

if (memoryMode !== undefined) {
  assert.ok(memoryMode === "baseline" || memoryMode === "resources");
  for (let iteration = 0; iteration < warmups + samples; iteration++) {
    for (const value of Object.values(fixtures)) {
      const input = { instance, mode: "tool", ok: true, value, logs: [], secrets };
      if (memoryMode === "baseline") {
        baseline.formatAndTruncateOutput(input);
      } else {
        const store = new ResourceStore();
        const session = store.createSession((owner) => owner === instance);
        formatAndTruncateOutput({ ...input, resources: { instance, session } });
        store.close();
      }
    }
  }
  console.log(JSON.stringify({ memoryMode, maxRssKiB: process.resourceUsage().maxRSS }));
  process.exit(0);
}

function recover(session, content, expected) {
  assert.equal(content.recovery, "complete");
  assert.equal(content.resources.length, expected.sites?.length ?? 1);
  let restored = content.value;
  let chunks = 0;
  let readJsonBytes = 0;
  let readMs = 0;
  for (const ref of content.resources) {
    const parts = [];
    let offset = 0;
    while (offset < ref.bytes) {
      const started = performance.now();
      const chunk = session.read(instance, ref.uri, offset);
      readMs += performance.now() - started;
      readJsonBytes += Buffer.byteLength(JSON.stringify(chunk));
      chunks++;
      const bytes = Buffer.from(chunk.data, "base64");
      assert.ok(bytes.length > 0 && bytes.length <= 1024);
      assert.equal(chunk.offset, offset);
      offset += bytes.length;
      assert.equal(chunk.nextOffset, offset);
      assert.equal(chunk.eof, offset === ref.bytes);
      parts.push(bytes);
    }
    const payload = Buffer.concat(parts);
    assert.equal(payload.length, ref.bytes);
    if (expected.sites) {
      assert.match(ref.path, /^\/value\/sites\/\d+\/icon$/);
      const site = restored.sites[Number(ref.path.split("/")[3])];
      assert.equal(site.icon, "[Resource]");
      site.icon = `data:${ref.mimeType};base64,${payload.toString("base64")}`;
    } else {
      assert.equal(ref.path, "/value");
      restored = JSON.parse(payload.toString("utf8"));
    }
  }
  assert.deepEqual(restored, expected);
  return { readMs, chunks, readJsonBytes };
}

function timings(values) {
  const hot = values.slice(warmups).sort((left, right) => left - right);
  const medianMs = (hot[samples / 2 - 1] + hot[samples / 2]) / 2;
  return { medianMs, p95Ms: hot[Math.ceil(samples * 0.95) - 1] };
}

const results = [];
for (const [name, value] of Object.entries(fixtures)) {
  const input = { instance, mode: "tool", ok: true, value, logs: [], secrets };
  const times = { baseline: [], resources: [], fullRead: [] };
  const result = { name };
  for (let iteration = 0; iteration < warmups + samples; iteration++) {
    const store = new ResourceStore();
    const session = store.createSession((owner) => owner === instance);
    const enabled = { ...input, resources: { instance, session } };
    const formats = [
      ["baseline", baseline.formatAndTruncateOutput, input],
      ["resources", formatAndTruncateOutput, enabled],
    ];
    if (iteration % 2) formats.reverse();
    for (const [mode, format, options] of formats) {
      const started = performance.now();
      const output = format(options);
      times[mode].push(performance.now() - started);
      const content = JSON.parse(output.text);
      assert.deepEqual(content, output.structuredContent);
      const bytes = Buffer.byteLength(output.text);
      const sites = content.value.sites?.length;
      result[mode] = { bytes, approxTokens: Math.ceil(bytes / 4), sites };
      if (mode === "resources") {
        const { readMs, chunks, readJsonBytes } = recover(session, content, value);
        times.fullRead.push(readMs);
        result.fullRead = { chunks, readJsonBytes };
        result.store = store.stats();
      }
    }
    store.close();
  }
  for (const [mode, values] of Object.entries(times)) Object.assign(result[mode], timings(values));
  results.push(result);
}

const report = {
  node: process.version,
  warmups,
  samples,
  baseline: baselineDirectory ?? "current without resources",
  preview: "UTF-8 text bytes only, approximate tokens = ceil(bytes / 4), not billing",
  fullRead: "Sum of direct session.read times; chunk JSON bytes only. No MCP, Worker or HTTP.",
  results,
};
console.log(JSON.stringify(report, null, 2));
