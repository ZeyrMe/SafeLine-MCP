import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_OUTPUT_MAX_CHARS,
  formatAndTruncateOutput,
} from "../dist/codemode/output.js";

// Keep wall-clock gates outside Vitest coverage and concurrent test workers.
function formatValue(value) {
  return formatAndTruncateOutput({ instance: "prod", mode: "execute", ok: true, value, logs: [] });
}

const performanceFixtures = [
  {
    name: "1000-group IP fixture",
    count: 1_000,
    make: (count) => ({
      groups: Array.from({ length: count }, (_, id) => ({
        id,
        name: `group-${id}`,
        ips: ["192.0.2.1", "198.51.100.2", "203.0.113.3"],
      })),
    }),
  },
  {
    name: "500-resource fixture",
    count: 500,
    make: (count) => ({
      resources: Array.from({ length: count }, (_, id) => ({
        id,
        name: `resource-${id}`,
        icon: "x".repeat(512),
      })),
    }),
  },
  {
    name: "1000-rule fixture",
    count: 1_000,
    make: (count) => ({
      rules: Array.from({ length: count }, (_, id) => ({
        id,
        enabled: true,
        content: "rule ".repeat(50),
      })),
    }),
  },
  {
    name: "2000-colliding-redacted-keys fixture",
    count: 2_000,
    make: (count) =>
      Object.fromEntries(Array.from({ length: count }, (_, id) => [`token=ccttyj-${id}`, id])),
  },
];

for (const { name, count, make } of performanceFixtures) {
  const small = make(count / 4);
  const large = make(count);
  for (let iteration = 0; iteration < 10; iteration += 1) {
    formatValue(small);
    formatValue(large);
  }
  const smallTimes = [];
  const largeTimes = [];
  for (let iteration = 0; iteration < 40; iteration += 1) {
    let start = performance.now();
    formatValue(small);
    smallTimes.push(performance.now() - start);
    start = performance.now();
    const result = formatValue(large);
    largeTimes.push(performance.now() - start);
    if (iteration === 0) {
      assert.ok(result.text.length <= DEFAULT_OUTPUT_MAX_CHARS);
      assert.ok(Buffer.byteLength(result.text, "utf8") <= DEFAULT_OUTPUT_MAX_BYTES);
      assert.deepEqual(JSON.parse(result.text), result.structuredContent);
    }
  }
  smallTimes.sort((a, b) => a - b);
  largeTimes.sort((a, b) => a - b);
  const p95 = largeTimes[37];
  const smallMedian = smallTimes[20];
  const largeMedian = largeTimes[20];
  console.log(
    `${name}: P95 ${p95.toFixed(3)}ms, median ${largeMedian.toFixed(3)}ms (quarter input ${smallMedian.toFixed(3)}ms)`,
  );
  assert.ok(p95 < 20, `${name}: P95 ${p95}ms must be below 20ms`);
  // Four times the input permits scheduling noise without accepting quadratic growth.
  assert.ok(largeMedian < smallMedian * 6 + 1, `${name}: truncation must scale linearly`);
}
