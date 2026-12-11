import { Buffer } from "node:buffer";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { deflateSync } from "node:zlib";

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

import { startSession } from "../../src/observability/context.js";
import type { RuntimeEvent } from "../../src/observability/events.js";
import { EventRecorder } from "../../src/observability/record.js";
import { ResourceStore } from "../../src/resources/store.js";
import { installResourceHandlers } from "../../src/server/resources.js";
import {
  type JsonRpcFrame,
  RawStdioServer,
  SYNTHETIC_TOKEN_ENV,
  createIsolatedChildEnv,
} from "./helpers/raw-stdio.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");
const REQUEST_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 120_000;

const LEGACY_REVISIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] as const;
const MODERN_REVISION = "2026-07-28";
const ALL_REVISIONS = [...LEGACY_REVISIONS, MODERN_REVISION] as const;
const MODES = ["codemode", "conventional"] as const;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_INFO = "io.modelcontextprotocol/clientInfo";

type Mode = (typeof MODES)[number];
type Revision = (typeof ALL_REVISIONS)[number];

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  return value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

function isModern(revision: string): boolean {
  return revision === MODERN_REVISION;
}

function modernMeta(): Record<string, unknown> {
  return {
    [META_VERSION]: MODERN_REVISION,
    [META_CAPS]: {},
    [META_INFO]: { name: "output-resources-e2e", version: "1.0.0" },
  };
}

function requestParams(
  revision: string,
  params: Record<string, unknown> = {},
): Record<string, unknown> {
  return isModern(revision) ? { ...params, _meta: modernMeta() } : params;
}

async function rpc(
  child: RawStdioServer,
  revision: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcFrame> {
  return await child.request(method, requestParams(revision, params), REQUEST_TIMEOUT_MS);
}

function resultOf(frame: JsonRpcFrame, label: string): Record<string, unknown> {
  if (frame.error !== undefined) {
    throw new Error(`${label} failed: ${JSON.stringify(frame.error)}`);
  }
  return asRecord(frame.result, `${label} result`);
}

async function initialize(
  child: RawStdioServer,
  revision: Revision,
): Promise<Record<string, unknown>> {
  if (isModern(revision)) {
    const discover = resultOf(
      await child.request("server/discover", requestParams(revision), REQUEST_TIMEOUT_MS),
      "server/discover",
    );
    expect(asArray(discover["supportedVersions"], "supportedVersions")).toContain(MODERN_REVISION);
    const capabilities = asRecord(discover["capabilities"], "discover capabilities");
    expect(asRecord(capabilities["resources"], "resources capability")["listChanged"]).toBe(false);
    return discover;
  }
  const init = resultOf(
    await child.request(
      "initialize",
      {
        protocolVersion: revision,
        capabilities: {},
        clientInfo: { name: "output-resources-e2e", version: "1.0.0" },
      },
      REQUEST_TIMEOUT_MS,
    ),
    `initialize ${revision}`,
  );
  expect(init["protocolVersion"]).toBe(revision);
  const capabilities = asRecord(init["capabilities"], "initialize capabilities");
  expect(asRecord(capabilities["resources"], "resources capability")["listChanged"]).toBe(false);
  await child.notify("notifications/initialized");
  return init;
}

function expectResourceLinkGate(revision: Revision, content: readonly unknown[]): void {
  const links = content.filter(
    (block) => asRecord(block, "content block")["type"] === "resource_link",
  );
  if (revision >= "2025-06-18") {
    expect(links).toHaveLength(1);
  } else {
    expect(links).toHaveLength(0);
  }
}

function firstResource(
  structured: Record<string, unknown>,
  kind: "text" | "json" | "binary",
): Record<string, unknown> {
  const resources = asArray(structured["resources"], "resources");
  const match = resources.find((candidate) => asRecord(candidate, "resource")["kind"] === kind);
  if (match === undefined) {
    throw new Error(`Missing ${kind} resource: ${JSON.stringify(resources)}`);
  }
  return asRecord(match, "resource");
}

function resourceUriOf(resource: Record<string, unknown>): string {
  const uri = asString(resource["uri"], "resource.uri");
  expect(uri).toMatch(/^safeline-resource:\/\/[0-9a-f]{48}$/u);
  return uri;
}

function decodeChunks(chunks: readonly unknown[]): Buffer {
  return Buffer.concat(
    chunks.map((chunk) => {
      const record = asRecord(chunk, "chunk");
      expect(record["encoding"]).toBe("base64");
      return Buffer.from(asString(record["data"], "chunk.data"), "base64");
    }),
  );
}

async function listTools(child: RawStdioServer, revision: Revision): Promise<readonly unknown[]> {
  const frame = await rpc(child, revision, "tools/list", {});
  const result = resultOf(frame, "tools/list");
  return asArray(result["tools"], "tools");
}

function toolNamed(tools: readonly unknown[], descriptionNeedle: string): string {
  const found = tools.find((candidate) =>
    asString(asRecord(candidate, "tool")["description"], "tool.description").includes(
      descriptionNeedle,
    ),
  );
  if (found === undefined) {
    throw new Error(
      `Missing tool whose description contains ${descriptionNeedle}: ${JSON.stringify(tools)}`,
    );
  }
  return asString(asRecord(found, "tool")["name"], "tool.name");
}

async function callTool(
  child: RawStdioServer,
  revision: Revision,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const frame = await rpc(child, revision, "tools/call", { name, arguments: args });
  const result = resultOf(frame, `tools/call ${name}`);
  expect(
    JSON.parse(
      asString(asRecord(asArray(result["content"], "content")[0], "content[0]")["text"], "text"),
    ),
  ).toEqual(asRecord(result["structuredContent"], "structuredContent"));
  return result;
}

function structuredOf(result: Record<string, unknown>): Record<string, unknown> {
  return asRecord(result["structuredContent"], "structuredContent");
}

async function produceText(
  child: RawStdioServer,
  revision: Revision,
  mode: Mode,
  tools: readonly unknown[],
): Promise<Record<string, unknown>> {
  if (mode === "codemode") {
    return await callTool(child, revision, "execute", {
      instance: "a",
      code: 'const response = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 1 } }); return response.data;',
    });
  }
  const tool = toolNamed(tools, "GET /api/open/events");
  return await callTool(child, revision, tool, { instance: "a", query: { page: 1 } });
}

async function produceArray(
  child: RawStdioServer,
  revision: Revision,
  mode: Mode,
  tools: readonly unknown[],
): Promise<Record<string, unknown>> {
  if (mode === "codemode") {
    const result = await callTool(child, revision, "execute", {
      instance: "a",
      code: 'const response = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 2 } }); return response.data;',
    });
    return structuredOf(result);
  }
  const tool = toolNamed(tools, "GET /api/open/events");
  return structuredOf(await callTool(child, revision, tool, { instance: "a", query: { page: 2 } }));
}

async function producePng(
  child: RawStdioServer,
  revision: Revision,
  mode: Mode,
  tools: readonly unknown[],
): Promise<Record<string, unknown>> {
  if (mode === "codemode") {
    const result = await callTool(child, revision, "execute", {
      instance: "a",
      code: 'const response = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 3 } }); return response.data;',
    });
    return structuredOf(result);
  }
  const tool = toolNamed(tools, "GET /api/open/events");
  return structuredOf(await callTool(child, revision, tool, { instance: "a", query: { page: 3 } }));
}

async function readCodeModeBatch(
  child: RawStdioServer,
  revision: Revision,
  uri: string,
  offset: number,
  count = 1,
): Promise<readonly unknown[]> {
  const result = await callTool(child, revision, "execute", {
    instance: "a",
    code: [
      `const chunks = [];`,
      `let offset = ${String(offset)};`,
      `for (let index = 0; index < ${String(count)}; index += 1) {`,
      `  const chunk = await artifact.read({ uri: ${JSON.stringify(uri)}, offset, length: 1024 });`,
      `  chunks.push(chunk);`,
      `  if (chunk.eof) break;`,
      `  offset = chunk.nextOffset;`,
      `}`,
      `return chunks;`,
    ].join("\n"),
  });
  const structured = structuredOf(result);
  expect(structured["requestCount"]).toBe(0);
  expect(structured["httpAttempts"]).toBe(0);
  expect(asRecord(structured["executionSummary"], "executionSummary")["requested"]).toBe(0);
  return asArray(structured["value"], "execute value");
}

async function readCodeModeChunk(
  child: RawStdioServer,
  revision: Revision,
  uri: string,
  options: { readonly offset?: number; readonly length?: number },
): Promise<Record<string, unknown>> {
  const result = await callTool(child, revision, "execute", {
    instance: "a",
    code: `return await artifact.read({ uri: ${JSON.stringify(uri)}, offset: ${String(options.offset ?? 0)}, length: ${String(options.length ?? 1024)} });`,
  });
  return structuredOf(result);
}

async function readConventionalChunk(
  child: RawStdioServer,
  revision: Revision,
  uri: string,
  options: { readonly offset?: number; readonly length?: number; readonly instance?: string },
): Promise<Record<string, unknown>> {
  const result = await callTool(child, revision, "artifacts_read", {
    instance: options.instance ?? "a",
    uri,
    ...(options.offset === undefined ? {} : { offset: options.offset }),
    ...(options.length === undefined ? {} : { length: options.length }),
  });
  return structuredOf(result);
}

async function readAll(
  child: RawStdioServer,
  revision: Revision,
  mode: Mode,
  uri: string,
): Promise<readonly unknown[]> {
  const chunks: unknown[] = [];
  let offset = 0;
  for (let batch = 0; batch < 200; batch += 1) {
    if (mode === "codemode") {
      const next = await readCodeModeBatch(child, revision, uri, offset);
      chunks.push(...next);
      const last = asRecord(next[next.length - 1], "chunk");
      if (last["eof"] === true) return chunks;
      offset = Number(last["nextOffset"]);
      continue;
    }
    const chunk = await readConventionalChunk(child, revision, uri, { offset });
    chunks.push(chunk);
    if (chunk["eof"] === true) return chunks;
    offset = Number(chunk["nextOffset"]);
  }
  throw new Error("Resource read did not reach EOF within the bound");
}

function cliArgs(mode: Mode, url: string): readonly string[] {
  if (!existsSync(CLI_ENTRY)) {
    throw new Error(`Missing build output ${CLI_ENTRY}; run "corepack pnpm run build" first`);
  }
  const instances = [
    { name: "a", url, tokenEnv: SYNTHETIC_TOKEN_ENV, permission: "readonly" },
    { name: "b", url, tokenEnv: SYNTHETIC_TOKEN_ENV, permission: "readonly" },
  ];
  return [
    CLI_ENTRY,
    `--codemode=${mode === "codemode" ? "true" : "false"}`,
    "--instance",
    JSON.stringify(instances[0]),
    "--instance",
    JSON.stringify(instances[1]),
  ];
}

async function startChild(mode: Mode, url: string, label: string): Promise<RawStdioServer> {
  return await RawStdioServer.start({
    label,
    args: cliArgs(mode, url),
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    exitTimeoutMs: EXIT_TIMEOUT_MS,
  });
}

interface SecretPending {
  readonly resolve: (frame: JsonRpcFrame) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/** Minimal STDIO client used only to pin a synthetic token that is valid Base64. */
class SecretStdioClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #lines: ReadlineInterface;
  readonly #pending = new Map<number, SecretPending>();
  readonly #exit: Promise<void>;
  readonly #cleanup: () => Promise<void>;
  #nextId = 1;

  private constructor(child: ChildProcessWithoutNullStreams, cleanup: () => Promise<void>) {
    this.#child = child;
    this.#cleanup = cleanup;
    this.#lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#lines.on("line", (line) => {
      let frame: JsonRpcFrame;
      try {
        frame = JSON.parse(line) as JsonRpcFrame;
      } catch {
        this.rejectAll(new Error(`Non-JSON stdout: ${line.slice(0, 200)}`));
        return;
      }
      if (typeof frame.id !== "number") return;
      const pending = this.#pending.get(frame.id);
      if (pending === undefined) return;
      this.#pending.delete(frame.id);
      clearTimeout(pending.timer);
      pending.resolve(frame);
    });
    child.stderr.on("data", () => {});
    this.#exit = new Promise((resolve) => {
      child.once("exit", () => {
        this.rejectAll(new Error("Child exited"));
        resolve();
      });
    });
  }

  static async start(
    secret: string,
    args: readonly string[],
    label: string,
  ): Promise<SecretStdioClient> {
    const isolated = await createIsolatedChildEnv(label);
    const child = spawn(process.execPath, [...args], {
      cwd: isolated.homeDir,
      env: { ...isolated.env, [SYNTHETIC_TOKEN_ENV]: secret },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new SecretStdioClient(child, isolated.cleanup);
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcFrame> {
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, REQUEST_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async stop(): Promise<void> {
    this.#child.stdin.end();
    await Promise.race([
      this.#exit,
      new Promise<void>((resolve) => {
        setTimeout(resolve, EXIT_TIMEOUT_MS).unref();
      }),
    ]);
    if (this.#child.exitCode === null) this.#child.kill("SIGKILL");
    this.#lines.close();
    await this.#cleanup();
  }

  private rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function syntheticPng(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  let state = 0x12345678;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * (width * 4 + 1);
    raw[rowOffset] = 0;
    for (let index = 1; index < width * 4 + 1; index += 1) {
      state = (state * 1664525 + 1013904223) >>> 0;
      raw[rowOffset + index] = state >>> 24;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const LARGE_TEXT = `resource-text-${"abcdefghijklmnopqrstuvwxyz0123456789".repeat(160)}`;
const LARGE_TEXT_BYTES = Buffer.from(LARGE_TEXT, "utf8");
const LARGE_TEXT_URL = `data:text/plain;base64,${LARGE_TEXT_BYTES.toString("base64")}`;
const LARGE_ARRAY = Array.from({ length: 420 }, (_value, index) => ({
  id: index,
  label: `item-${String(index)}`,
  description: `${"d".repeat(60)}-${String(index)}`,
}));
const PNG_BYTES = syntheticPng(48, 48);
const PNG_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
/**
 * The synthetic host token is the unpadded Base64 encoding of `Hello!`.
 * Six input bytes produce no padding, so the encoded token can appear verbatim
 * inside a longer Base64 stream when the plaintext starts on a 3-byte boundary.
 */
const ADVERSARIAL_SECRET = Buffer.from("Hello!").toString("base64");

function adversarialPayload(): { data: { filler: string; text: string }; err: null } {
  for (let fillerLength = 0; fillerLength < 8; fillerLength += 1) {
    const value = {
      data: {
        filler: "x".repeat(fillerLength),
        text: `Hello!${"A".repeat(40_000)}`,
      },
      err: null as null,
    };
    if (JSON.stringify(value).indexOf("Hello!") % 3 === 0) return value;
  }
  throw new Error("Unable to align the adversarial Base64 payload");
}

const ADVERSARIAL_VALUE = adversarialPayload();

const SWAGGER = {
  swagger: "2.0",
  info: { title: "Output Resources Synthetic SafeLine", version: "9.4.7" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "Read a synthetic output resource payload",
        parameters: [{ in: "query", name: "page", type: "integer" }],
        responses: { 200: { description: "OK" } },
      },
    },
  },
} as const;

interface ApiRequestObservation {
  readonly path: string;
  readonly token: string | undefined;
}

class ResourceFixtureServer {
  readonly #server: http.Server;
  readonly #apiRequests: ApiRequestObservation[] = [];
  #port = 0;
  #closed = false;

  private constructor() {
    this.#server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/swagger/doc.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(SWAGGER));
        return;
      }
      if (!url.pathname.startsWith("/api/")) {
        response.writeHead(404);
        response.end();
        return;
      }
      const header = request.headers["x-slce-api-token"];
      this.#apiRequests.push({
        path: url.pathname,
        token: Array.isArray(header) ? header.join(",") : header,
      });
      const page = Number(url.searchParams.get("page") ?? "0");
      const payload =
        url.pathname !== "/api/open/events"
          ? { data: { note: "ok" }, err: null }
          : page === 1
            ? { data: { text: LARGE_TEXT_URL }, err: null }
            : page === 2
              ? { data: LARGE_ARRAY, err: null }
              : page === 3
                ? { data: { image: PNG_URL }, err: null }
                : page === 4
                  ? ADVERSARIAL_VALUE
                  : { data: { note: "ok" }, err: null };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    });
  }

  static async start(): Promise<ResourceFixtureServer> {
    const fixture = new ResourceFixtureServer();
    await new Promise<void>((resolve, reject) => {
      fixture.#server.once("error", reject);
      fixture.#server.listen(0, "127.0.0.1", () => {
        const address = fixture.#server.address();
        if (typeof address !== "object" || address === null) {
          reject(new Error("Fixture did not report a port"));
          return;
        }
        fixture.#port = address.port;
        resolve();
      });
    });
    return fixture;
  }

  get url(): string {
    return `http://127.0.0.1:${String(this.#port)}`;
  }

  get apiRequests(): readonly ApiRequestObservation[] {
    return [...this.#apiRequests];
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

function expectSyntheticTokens(requests: readonly ApiRequestObservation[], token: string): void {
  expect(requests.length).toBeGreaterThan(0);
  for (const request of requests) {
    expect(request.token).toBe(token);
  }
}

describe("output resources over real STDIO", () => {
  for (const mode of MODES) {
    describe(`${mode} mode`, () => {
      it.each(ALL_REVISIONS)(
        "recovers a text resource without repeating upstream at %s",
        async (revision) => {
          const fixture = await ResourceFixtureServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, fixture.url, `${mode}-${revision}-text`);
            await initialize(child, revision);
            const tools = await listTools(child, revision);
            expect(tools.map((tool) => asRecord(tool, "tool")["name"])).toContain("instances");

            const before = fixture.apiRequests.length;
            const producedResult = await produceText(child, revision, mode, tools);
            const produced = structuredOf(producedResult);
            expect(produced["ok"]).toBe(true);
            const resource = firstResource(produced, "text");
            const uri = resourceUriOf(resource);
            expect(resource["mimeType"]).toBe("text/plain");
            expect(resource["bytes"]).toBe(LARGE_TEXT_BYTES.length);
            expect(fixture.apiRequests.length).toBe(before + 1);
            expectSyntheticTokens(fixture.apiRequests.slice(before), child.token);
            expectResourceLinkGate(revision, asArray(producedResult["content"], "content"));

            const nativeList = resultOf(
              await rpc(child, revision, "resources/list", {}),
              "resources/list",
            );
            expect(nativeList["resources"]).toEqual([]);
            const templates = resultOf(
              await rpc(child, revision, "resources/templates/list", {}),
              "resources/templates/list",
            );
            expect(templates["resourceTemplates"]).toEqual([]);

            const nativeRead = await rpc(child, revision, "resources/read", { uri });
            expect(nativeRead.error, "native read should require chunking").toBeDefined();
            const nativeError = asRecord(nativeRead.error, "native read error");
            expect(nativeError["code"]).toBe(-32602);
            expect(asString(nativeError["message"], "native error message")).toContain(
              "chunked read",
            );
            expect(asRecord(nativeError["data"], "native error data")["code"]).toBe(
              "resource_requires_chunked_read",
            );
            expect(JSON.stringify(nativeRead)).not.toContain(uri);

            const chunks = await readAll(child, revision, mode, uri);
            expect(decodeChunks(chunks).equals(LARGE_TEXT_BYTES)).toBe(true);
            expect(fixture.apiRequests.length).toBe(before + 1);
            child.assertProtocolClean();
          } finally {
            if (child !== undefined) await child.stop();
            await fixture.close();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "recovers JSON snapshots and valid media with no repeat upstream",
        async () => {
          const revision = MODERN_REVISION;
          const fixture = await ResourceFixtureServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, fixture.url, `${mode}-kinds`);
            await initialize(child, revision);
            const tools = await listTools(child, revision);

            const before = fixture.apiRequests.length;
            const arrayOutput = await produceArray(child, revision, mode, tools);
            const jsonResource = firstResource(arrayOutput, "json");
            expect(jsonResource["path"]).toBe("/value");
            const jsonChunks = await readAll(child, revision, mode, resourceUriOf(jsonResource));
            expect(JSON.parse(decodeChunks(jsonChunks).toString("utf8"))).toEqual({
              data: LARGE_ARRAY,
              err: null,
            });

            const pngOutput = await producePng(child, revision, mode, tools);
            const binaryResource = firstResource(pngOutput, "binary");
            expect(binaryResource["mimeType"]).toBe("image/png");
            const pngChunks = await readAll(child, revision, mode, resourceUriOf(binaryResource));
            expect(decodeChunks(pngChunks).equals(PNG_BYTES)).toBe(true);
            expect(fixture.apiRequests.length).toBe(before + 2);
          } finally {
            if (child !== undefined) await child.stop();
            await fixture.close();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "reports scope, invalid URI, range, and EOF errors without URI leakage",
        async () => {
          const revision = MODERN_REVISION;
          const fixture = await ResourceFixtureServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, fixture.url, `${mode}-errors`);
            await initialize(child, revision);
            const tools = await listTools(child, revision);
            const produced = structuredOf(await produceText(child, revision, mode, tools));
            const uri = resourceUriOf(firstResource(produced, "text"));
            const total = Number(firstResource(produced, "text")["bytes"]);

            const scopeResult =
              mode === "codemode"
                ? await callTool(child, revision, "execute", {
                    instance: "b",
                    code: `try { return await artifact.read({ uri: ${JSON.stringify(uri)} }); } catch (error) { return { failed: true, message: String(error && error.message) }; }`,
                  })
                : await callTool(child, revision, "artifacts_read", {
                    instance: "b",
                    uri,
                  });
            const scopeStructured = structuredOf(scopeResult);
            if (mode === "codemode") {
              const value = asRecord(scopeStructured["value"], "scope value");
              expect(value["failed"]).toBe(true);
            } else {
              expect(scopeResult["isError"]).toBe(true);
              expect(asRecord(scopeStructured["error"], "scope error")["code"]).toBe(
                "resource_unavailable",
              );
            }
            expect(JSON.stringify(scopeResult)).not.toContain(uri);

            const missingUri = `safeline-resource://${"0".repeat(48)}`;
            const invalid =
              mode === "codemode"
                ? await readCodeModeChunk(child, revision, missingUri, {})
                : await readConventionalChunk(child, revision, missingUri, {});
            if (mode === "codemode") {
              expect(invalid["ok"]).toBe(false);
              expect(
                asRecord(asRecord(invalid["error"], "error")["detail"], "detail")["kind"],
              ).toBe("resource_unavailable");
            } else {
              expect(asRecord(invalid["error"], "error")["code"]).toBe("resource_unavailable");
            }
            expect(JSON.stringify(invalid)).not.toContain(missingUri);

            const range =
              mode === "codemode"
                ? await readCodeModeChunk(child, revision, uri, { offset: total + 1 })
                : await readConventionalChunk(child, revision, uri, { offset: total + 1 });
            if (mode === "codemode") {
              expect(range["ok"]).toBe(false);
              expect(asRecord(asRecord(range["error"], "error")["detail"], "detail")["kind"]).toBe(
                "invalid_resource_range",
              );
            } else {
              expect(asRecord(range["error"], "error")["code"]).toBe("invalid_resource_range");
            }

            const zero =
              mode === "codemode"
                ? await readCodeModeChunk(child, revision, uri, { offset: 0, length: 0 })
                : await readConventionalChunk(child, revision, uri, { offset: 0, length: 0 });
            if (mode === "codemode") {
              expect(zero["ok"]).toBe(false);
              expect(asRecord(asRecord(zero["error"], "error")["detail"], "detail")["kind"]).toBe(
                "invalid_resource_range",
              );
            } else {
              expect(asRecord(zero["error"], "error")["code"]).toBe("invalid_resource_range");
            }

            const clamped =
              mode === "codemode"
                ? asRecord(
                    (
                      await readCodeModeChunk(child, revision, uri, {
                        offset: 0,
                        length: 999_999,
                      })
                    )["value"],
                    "clamped chunk",
                  )
                : await readConventionalChunk(child, revision, uri, {
                    offset: 0,
                    length: 999_999,
                  });
            expect(clamped["offset"]).toBe(0);
            expect(clamped["nextOffset"]).toBe(1024);
            expect(clamped["eof"]).toBe(false);
            expect(Buffer.from(asString(clamped["data"], "clamped data"), "base64").length).toBe(
              1024,
            );

            const eof =
              mode === "codemode"
                ? asRecord(
                    (await readCodeModeChunk(child, revision, uri, { offset: total }))["value"],
                    "eof chunk",
                  )
                : await readConventionalChunk(child, revision, uri, { offset: total });
            expect(eof["eof"]).toBe(true);
            expect(eof["offset"]).toBe(total);
            expect(eof["nextOffset"]).toBe(total);
            expect(eof["data"]).toBe("");
          } finally {
            if (child !== undefined) await child.stop();
            await fixture.close();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it.skipIf(mode === "conventional")(
        "turns a truncated chunk batch into a controlled resource_read_output_limit error",
        async () => {
          const fixture = await ResourceFixtureServer.start();
          let child: RawStdioServer | undefined;
          try {
            child = await startChild(mode, fixture.url, `${mode}-batch-limit`);
            await initialize(child, MODERN_REVISION);
            const tools = await listTools(child, MODERN_REVISION);
            const produced = await produceArray(child, MODERN_REVISION, mode, tools);
            const uri = resourceUriOf(firstResource(produced, "json"));
            const result = await callTool(child, MODERN_REVISION, "execute", {
              instance: "a",
              code: [
                `const chunks = [];`,
                `let offset = 0;`,
                `for (let index = 0; index < 20; index += 1) {`,
                `  const chunk = await artifact.read({ uri: ${JSON.stringify(uri)}, offset, length: 1024 });`,
                `  chunks.push(chunk);`,
                `  if (chunk.eof) break;`,
                `  offset = chunk.nextOffset;`,
                `}`,
                `return chunks;`,
              ].join("\n"),
            });
            const structured = structuredOf(result);
            expect(result["isError"]).toBe(true);
            expect(structured["ok"]).toBe(false);
            expect(asRecord(structured["error"], "error")["kind"]).toBe(
              "resource_read_output_limit",
            );
            expect(Object.hasOwn(structured, "value")).toBe(false);
            expect(Object.hasOwn(structured, "resources")).toBe(false);
            expect(structured["requestCount"]).toBe(0);
            expect(structured["httpAttempts"]).toBe(0);
            expect(asRecord(structured["executionSummary"], "executionSummary")["requested"]).toBe(
              0,
            );
            expect(JSON.stringify(structured)).not.toContain('"nextOffset"');
            expect(JSON.stringify(structured)).not.toContain('"data"');
          } finally {
            if (child !== undefined) await child.stop();
            await fixture.close();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "rejects a Base64 chunk that the bridge would redact instead of returning a stale cursor",
        async () => {
          const fixture = await ResourceFixtureServer.start();
          let client: SecretStdioClient | undefined;
          try {
            client = await SecretStdioClient.start(
              ADVERSARIAL_SECRET,
              cliArgs(mode, fixture.url),
              "adversarial-base64",
            );
            const discover = await client.request(
              "server/discover",
              requestParams(MODERN_REVISION),
            );
            expect(discover.error).toBeUndefined();
            const listed = resultOf(
              await client.request("tools/list", requestParams(MODERN_REVISION)),
              "tools",
            );
            const tools = asArray(listed["tools"], "tools");
            const operation = tools
              .map((tool) => asRecord(tool, "tool"))
              .find(
                (tool) =>
                  typeof tool["description"] === "string" &&
                  tool["description"].includes("GET /api/open/events"),
              );
            const producedFrame = await client.request(
              "tools/call",
              requestParams(MODERN_REVISION, {
                name: mode === "codemode" ? "execute" : operation?.["name"],
                arguments:
                  mode === "codemode"
                    ? {
                        instance: "a",
                        code: 'const response = await safeline.request({ method: "GET", path: "/api/open/events", query: { page: 4 } }); return response.data;',
                      }
                    : { instance: "a", query: { page: 4 } },
              }),
            );
            const produced = asRecord(
              resultOf(producedFrame, "adversarial produce")["structuredContent"],
              "produced structured",
            );
            expect(produced["ok"]).toBe(true);
            const uri = resourceUriOf(firstResource(produced, "json"));
            const snapshotBase64 = Buffer.from(JSON.stringify(ADVERSARIAL_VALUE), "utf8").toString(
              "base64",
            );
            expect(snapshotBase64).toContain(ADVERSARIAL_SECRET);

            const readFrame = await client.request(
              "tools/call",
              requestParams(MODERN_REVISION, {
                name: mode === "codemode" ? "execute" : "artifacts_read",
                arguments:
                  mode === "codemode"
                    ? {
                        instance: "a",
                        code: `return await artifact.read({ uri: ${JSON.stringify(uri)} });`,
                      }
                    : { instance: "a", uri },
              }),
            );
            const readResult = resultOf(readFrame, "adversarial read");
            const readStructured = structuredOf(readResult);
            expect(readResult["isError"]).toBe(true);
            const error = asRecord(readStructured["error"], "error");
            expect(
              mode === "codemode" ? asRecord(error["detail"], "detail")["kind"] : error["code"],
            ).toBe("resource_unavailable");
            expect(JSON.stringify(readStructured)).not.toContain(ADVERSARIAL_SECRET);
            expect(JSON.stringify(readStructured)).not.toContain('"nextOffset"');
            expect(JSON.stringify(readStructured)).not.toContain('"data"');
          } finally {
            if (client !== undefined) await client.stop();
            await fixture.close();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "discards the modern probe, then closes only its own session",
        async () => {
          const fixture = await ResourceFixtureServer.start();
          let first: RawStdioServer | undefined;
          let second: RawStdioServer | undefined;
          try {
            first = await startChild(mode, fixture.url, `${mode}-probe`);
            const discovered = resultOf(
              await first.request(
                "server/discover",
                requestParams(MODERN_REVISION),
                REQUEST_TIMEOUT_MS,
              ),
              "probe discover",
            );
            expect(asRecord(discovered["capabilities"], "probe capabilities")).toHaveProperty(
              "resources",
            );
            const legacyInit = resultOf(
              await first.request(
                "initialize",
                {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  clientInfo: { name: "probe-fallback", version: "1.0.0" },
                },
                REQUEST_TIMEOUT_MS,
              ),
              "probe fallback initialize",
            );
            expect(legacyInit["protocolVersion"]).toBe("2025-11-25");
            await first.notify("notifications/initialized");

            const tools = await listTools(first, "2025-11-25");
            const produced = structuredOf(await produceText(first, "2025-11-25", mode, tools));
            const firstUri = resourceUriOf(firstResource(produced, "text"));

            second = await startChild(mode, fixture.url, `${mode}-second-session`);
            await initialize(second, "2025-11-25");
            const secondTools = await listTools(second, "2025-11-25");
            const secondProduced = structuredOf(
              await produceText(second, "2025-11-25", mode, secondTools),
            );
            const secondUri = resourceUriOf(firstResource(secondProduced, "text"));
            expect(secondUri).not.toBe(firstUri);

            await first.stop();
            first = undefined;

            const ownChunks = await readAll(second, "2025-11-25", mode, secondUri);
            expect(decodeChunks(ownChunks).equals(LARGE_TEXT_BYTES)).toBe(true);

            const foreign =
              mode === "codemode"
                ? await readCodeModeChunk(second, "2025-11-25", firstUri, {})
                : await readConventionalChunk(second, "2025-11-25", firstUri, {});
            if (mode === "codemode") {
              expect(foreign["ok"]).toBe(false);
            } else {
              expect(asRecord(foreign["error"], "foreign error")["code"]).toBe(
                "resource_unavailable",
              );
            }
          } finally {
            if (first !== undefined) await first.stop();
            if (second !== undefined) await second.stop();
            await fixture.close();
          }
        },
        TEST_TIMEOUT_MS,
      );
    });
  }
});

describe("native resource accounting", () => {
  function nativeCallIds(events: readonly RuntimeEvent[]): string[] {
    return events
      .filter(
        (event) =>
          event.eventName === "call.start" &&
          (event as { readonly tool?: unknown }).tool === "resources_read" &&
          typeof event.callId === "string",
      )
      .map((event) => event.callId as string);
  }

  function assertNativeOutput(
    events: readonly RuntimeEvent[],
    callId: string,
    expectedPayload: unknown,
  ): void {
    const own = events.filter((event) => event.callId === callId);
    const outputs = own.filter((event) => event.eventName === "output.end");
    expect(outputs).toHaveLength(1);
    const serialized = JSON.stringify(expectedPayload);
    const output = outputs[0] as {
      readonly outputBytes: number;
      readonly outputChars: number;
      readonly truncated: boolean;
      readonly dropped: boolean;
    };
    expect(output.outputBytes).toBe(Buffer.byteLength(serialized, "utf8"));
    expect(output.outputChars).toBe(serialized.length);
    expect(output.truncated).toBe(false);
    expect(output.dropped).toBe(false);
    expect(
      own.some(
        (event) =>
          event.eventName === "operation.start" ||
          event.eventName === "operation.end" ||
          event.eventName === "http.attempt.start" ||
          event.eventName === "http.attempt.end",
      ),
    ).toBe(false);
  }

  it("records the delivered protocol error once and rejects unsafe native Base64", async () => {
    const events: RuntimeEvent[] = [];
    const recorder = new EventRecorder({ sinks: [(event) => void events.push(event)] });
    const store = new ResourceStore();
    const resourceSession = store.createSession(() => true);
    const scope = startSession(recorder, { toolMode: "codemode" });
    const server = new Server(
      { name: "native-accounting-test", version: "1.0.0" },
      { capabilities: {}, openTelemetry: false },
    );
    installResourceHandlers(server, resourceSession, scope, [
      { value: ADVERSARIAL_SECRET, id: "native-test" },
    ]);

    function publish(bytes: Buffer, kind: "text" | "binary", mimeType: string): string {
      const transaction = resourceSession.reserve("a", [{ path: "/value", kind, mimeType, bytes }]);
      const reference = transaction.references[0];
      if (reference === undefined) throw new Error("Resource was not reserved");
      transaction.commit([reference.uri]);
      return reference.uri;
    }

    const largeUri = publish(Buffer.from("x".repeat(1536)), "text", "text/plain");
    const unsafeUri = publish(Buffer.from("Hello!"), "binary", "application/octet-stream");
    const client = new Client({ name: "native-accounting-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await expect(client.readResource({ uri: largeUri })).rejects.toMatchObject({
        code: -32602,
        data: { code: "resource_requires_chunked_read" },
      });
      await expect(client.readResource({ uri: unsafeUri })).rejects.toMatchObject({
        code: -32602,
        data: { code: "resource_unavailable" },
      });

      const callIds = nativeCallIds(events);
      expect(callIds).toHaveLength(2);
      assertNativeOutput(events, callIds[0] as string, {
        code: -32602,
        message: "Resource requires a chunked read; use artifacts_read or artifact.read",
        data: { code: "resource_requires_chunked_read" },
      });
      assertNativeOutput(events, callIds[1] as string, {
        code: -32602,
        message: "Resource unavailable",
        data: { code: "resource_unavailable" },
      });
      expect(JSON.stringify(events)).not.toContain(largeUri);
      expect(JSON.stringify(events)).not.toContain(unsafeUri);
      expect(JSON.stringify(events)).not.toContain(ADVERSARIAL_SECRET);
    } finally {
      await client.close();
      await server.close();
      resourceSession.close();
      store.close();
    }
  });
});
