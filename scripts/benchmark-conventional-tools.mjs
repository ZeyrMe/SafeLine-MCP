import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { buildConventionalTools } from "../dist/conventional/tools.js";

const OPERATION_COUNT = 162;
const INSTANCE_NAMES = ["hongkong", "singapore", "frankfurt"];

function operation(index, variant) {
  return {
    method: index % 4 === 0 ? "POST" : "GET",
    path: `/api/open/resource-${String(index).padStart(3, "0")}/{id}`,
    operationId: `operation${index}`,
    summary: `Manage resource ${index}`,
    tags: ["benchmark"],
    category: "benchmark",
    tier: index % 4 === 0 ? "full" : "readonly",
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "integer" } },
      {
        name: "page",
        in: "query",
        required: variant === 0,
        schema: {
          type: "integer",
          minimum: variant === 0 ? 1 : 0,
          maximum: variant === 1 ? 500 : 1_000,
        },
      },
      {
        name: "state",
        in: "query",
        required: false,
        schema: {
          type: "string",
          enum: variant === 2 ? ["active", "draft"] : ["active", "draft", "archived"],
        },
      },
    ],
    requestBodySchema:
      index % 4 === 0
        ? {
            type: "object",
            properties: {
              name: { type: "string", minLength: variant === 1 ? 2 : 1 },
              enabled: { type: "boolean" },
              metadata: {
                type: "object",
                properties: {
                  owner: { type: "string" },
                  labels: { type: "array", items: { type: "string" } },
                },
              },
            },
            required: variant === 2 ? ["name"] : ["name", "enabled"],
          }
        : undefined,
    requestBodyRequired: index % 4 === 0,
  };
}

const variants = INSTANCE_NAMES.map((name, variant) => ({
  name,
  permission: variant === 2 ? "full" : "readonly",
  status: "ready",
  docsStatus: "loaded",
  operations: Array.from({ length: OPERATION_COUNT }, (_, index) => operation(index, variant)),
}));

const perInstance = variants.map((snapshot) => buildConventionalTools([snapshot]));
const union = buildConventionalTools(variants);
const perInstancePayload = JSON.stringify(perInstance.flat().map(toolPayload));
const unionPayload = JSON.stringify(union.map(toolPayload));

assert.equal(perInstance.flat().length, OPERATION_COUNT * INSTANCE_NAMES.length);
assert.equal(union.length, OPERATION_COUNT);
assert.equal(new Set(union.map((tool) => tool.name)).size, union.length);
assert.ok(
  Buffer.byteLength(unionPayload, "utf8") < Buffer.byteLength(perInstancePayload, "utf8"),
  "union payload must be smaller than duplicated per-instance registration",
);

for (let iteration = 0; iteration < 5; iteration += 1) {
  buildConventionalTools(variants);
}
const samples = [];
for (let iteration = 0; iteration < 20; iteration += 1) {
  const start = performance.now();
  buildConventionalTools(variants);
  samples.push(performance.now() - start);
}
samples.sort((left, right) => left - right);
const median = samples[Math.floor(samples.length / 2)] ?? Number.POSITIVE_INFINITY;
assert.ok(median < 250, `Conventional tool generation median ${median}ms must be below 250ms`);

const perBytes = Buffer.byteLength(perInstancePayload, "utf8");
const unionBytes = Buffer.byteLength(unionPayload, "utf8");
console.log(
  `Conventional tools/list: per-instance ${perInstance.flat().length} tools / ${perBytes} bytes; union ${union.length} tools / ${unionBytes} bytes; reduction ${((1 - unionBytes / perBytes) * 100).toFixed(2)}%; generation median ${median.toFixed(3)}ms`,
);

function toolPayload(tool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
  };
}
