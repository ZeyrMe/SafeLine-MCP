import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";

export const EVIDENCE_ROOT = tmpdir();
export const SYNTHETIC_TOKEN_ENV = "SAFELINE_TOKEN";

const ALLOWED_ENV_KEYS = ["HOME", "PATH", SYNTHETIC_TOKEN_ENV, "TMPDIR"] as const;
const WINDOWS_SYSTEM_ENV_KEY = "SystemRoot";
const WINDOWS_PLATFORM_ENV_KEYS = [
  "WINDIR",
  "SYSTEMDRIVE",
  "USERDOMAIN",
  "USERNAME",
  "LOGONSERVER",
] as const;
const FORBIDDEN_ENV_KEYS = [
  "ALL_PROXY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "SSH_AUTH_SOCK",
] as const;

export type JsonRpcId = number | string;

interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcFrame {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface StdioExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface IsolatedChildEnv {
  readonly env: Readonly<Record<string, string>>;
  readonly homeDir: string;
  readonly tmpDir: string;
  readonly token: string;
  readonly cleanup: () => Promise<void>;
}

export interface IsolationProbeResult {
  readonly env: Readonly<Record<string, string>>;
  readonly home: string;
  readonly cwd: string;
  readonly stderr: string;
}

interface PendingRequest {
  readonly resolve: (frame: JsonRpcFrame) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface ExitWaiter {
  readonly resolve: (exit: StdioExit) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface BarrierWaiter<T> {
  readonly predicate: (value: T) => boolean;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface RawStdioOptions {
  readonly label: string;
  readonly args: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly exitTimeoutMs?: number;
}

export interface PendingStdioRequest {
  readonly id: number;
  readonly response: Promise<JsonRpcFrame>;
}

class ValueBarrier<T> {
  readonly #values: T[] = [];
  readonly #waiters = new Set<BarrierWaiter<T>>();

  public push(value: T): void {
    this.#values.push(value);
    for (const waiter of [...this.#waiters]) {
      if (!waiter.predicate(value)) {
        continue;
      }
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.resolve(value);
    }
  }

  public async wait(
    predicate: (value: T) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<T> {
    const existing = this.#values.find(predicate);
    if (existing !== undefined) {
      return existing;
    }
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
      }, timeoutMs);
      timer.unref();
      const waiter: BarrierWaiter<T> = { predicate, resolve, reject, timer };
      this.#waiters.add(waiter);
    });
  }

  public close(error: Error): void {
    for (const waiter of [...this.#waiters]) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.#waiters.clear();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function parseJsonRpcFrame(line: string): JsonRpcFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw new Error(
      `STDOUT line is not JSON: ${line.slice(0, 300)} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0") {
    throw new Error(`STDOUT line is not a JSON-RPC 2.0 frame: ${line.slice(0, 300)}`);
  }

  const method = parsed["method"];
  const id = parsed["id"];
  if (method !== undefined) {
    if (typeof method !== "string" || method.length === 0) {
      throw new Error(`JSON-RPC method must be a non-empty string: ${line.slice(0, 300)}`);
    }
    if (id !== undefined && !isJsonRpcId(id)) {
      throw new Error(`JSON-RPC request id is invalid: ${line.slice(0, 300)}`);
    }
    const hasResult = Object.hasOwn(parsed, "result");
    const hasError = Object.hasOwn(parsed, "error");
    if (hasResult || hasError) {
      throw new Error(`JSON-RPC message mixes method with result/error: ${line.slice(0, 300)}`);
    }
    return {
      jsonrpc: "2.0",
      method,
      ...(id === undefined ? {} : { id }),
      ...(Object.hasOwn(parsed, "params") ? { params: parsed["params"] } : {}),
    };
  }

  if (!isJsonRpcId(id)) {
    throw new Error(`JSON-RPC response is missing a valid id: ${line.slice(0, 300)}`);
  }
  const hasResult = Object.hasOwn(parsed, "result");
  const hasError = Object.hasOwn(parsed, "error");
  if (hasResult === hasError) {
    throw new Error(`JSON-RPC response must contain exactly one of result/error`);
  }
  if (hasError) {
    const error = parsed["error"];
    if (
      !isRecord(error) ||
      typeof error["code"] !== "number" ||
      !Number.isInteger(error["code"]) ||
      typeof error["message"] !== "string"
    ) {
      throw new Error(`JSON-RPC error object is invalid: ${line.slice(0, 300)}`);
    }
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: error["code"],
        message: error["message"],
        ...(Object.hasOwn(error, "data") ? { data: error["data"] } : {}),
      },
    };
  }
  return { jsonrpc: "2.0", id, result: parsed["result"] };
}

export async function createIsolatedChildEnv(label: string): Promise<IsolatedChildEnv> {
  await mkdir(EVIDENCE_ROOT, { recursive: true });
  const containersRoot = path.join(EVIDENCE_ROOT, "raw-stdio");
  await mkdir(containersRoot, { recursive: true });
  const safeLabel = label.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 48);
  const homeDir = await mkdtemp(path.join(containersRoot, `${safeLabel}-`));
  const tmpDir = path.join(homeDir, "tmp");
  await mkdir(tmpDir, { recursive: true });
  const token = `raw-stdio-synthetic-${randomUUID()}`;
  const windowsEnv: Record<string, string> = {};
  if (process.platform === "win32") {
    for (const key of [WINDOWS_SYSTEM_ENV_KEY, ...WINDOWS_PLATFORM_ENV_KEYS]) {
      const value = process.env[key];
      if (value !== undefined) windowsEnv[key] = value;
    }
    const homeRoot = path.parse(homeDir).root;
    windowsEnv["HOMEDRIVE"] = homeRoot.slice(0, 2);
    windowsEnv["HOMEPATH"] = homeDir.slice(2);
    windowsEnv["TEMP"] = tmpDir;
    windowsEnv["TMP"] = tmpDir;
  }
  const env: Record<string, string> = {
    HOME: homeDir,
    PATH: path.dirname(process.execPath),
    [SYNTHETIC_TOKEN_ENV]: token,
    TMPDIR: tmpDir,
    ...(process.platform === "win32" ? { USERPROFILE: homeDir } : {}),
    ...windowsEnv,
  };
  assertIsolatedEnv(env);
  return {
    env,
    homeDir,
    tmpDir,
    token,
    cleanup: async () => {
      await rm(homeDir, { recursive: true, force: true });
    },
  };
}

export function assertIsolatedEnv(env: Readonly<Record<string, string>>): void {
  const keys = Object.keys(env).sort();
  const expected: string[] = [...ALLOWED_ENV_KEYS];
  if (process.platform === "win32") {
    expected.push(
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "TEMP",
      "TMP",
      WINDOWS_SYSTEM_ENV_KEY,
      ...WINDOWS_PLATFORM_ENV_KEYS,
    );
  }
  expected.sort();
  if (keys.join("\u0000") !== expected.join("\u0000")) {
    throw new Error(
      `Child environment must contain only ${expected.join(", ")}; got ${keys.join(", ")}`,
    );
  }

  const home = env["HOME"];
  const tmpDir = env["TMPDIR"];
  const pathEntry = env["PATH"];
  if (home === undefined || tmpDir === undefined || pathEntry === undefined) {
    throw new Error("Child environment is missing HOME, TMPDIR, or PATH");
  }

  const containersRoot = `${path.resolve(EVIDENCE_ROOT, "raw-stdio")}${path.sep}`;
  if (!path.resolve(home).startsWith(containersRoot)) {
    throw new Error(`Child HOME must be under ${containersRoot}; got ${home}`);
  }
  if (!path.resolve(tmpDir).startsWith(`${path.resolve(home)}${path.sep}`)) {
    throw new Error(`Child TMPDIR must be under HOME; got ${tmpDir}`);
  }
  if (pathEntry.length === 0) {
    throw new Error("Child PATH must not be empty");
  }

  const token = env[SYNTHETIC_TOKEN_ENV];
  if (token === undefined || !token.startsWith("raw-stdio-synthetic-")) {
    throw new Error("Child token must be a synthetic raw-stdio token");
  }
  for (const forbidden of FORBIDDEN_ENV_KEYS) {
    if (Object.hasOwn(env, forbidden)) {
      throw new Error(`Child environment must not inherit ${forbidden}`);
    }
  }
}

export async function probeIsolatedChild(
  isolated: IsolatedChildEnv,
  timeoutMs = 5_000,
): Promise<IsolationProbeResult> {
  const source = [
    'const os = require("node:os");',
    "process.stdout.write(JSON.stringify({",
    "  env: process.env,",
    "  home: os.homedir(),",
    "  cwd: process.cwd(),",
    "}));",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", source], {
    cwd: isolated.homeDir,
    env: { ...isolated.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  const exit = await new Promise<StdioExit>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Isolation probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  if (exit.code !== 0) {
    throw new Error(
      `Isolation probe exited with ${String(exit.code)}/${String(exit.signal)}: ${stderr}`,
    );
  }
  const parsed: unknown = JSON.parse(Buffer.concat(stdoutChunks).toString("utf8"));
  if (!isRecord(parsed)) {
    throw new Error("Isolation probe did not return a JSON object");
  }
  const env = parsed["env"];
  if (!isRecord(env)) {
    throw new Error("Isolation probe did not report its environment");
  }
  const normalizedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") {
      throw new Error(`Isolation probe reported a non-string environment value for ${key}`);
    }
    normalizedEnv[key] = value;
  }
  const home = parsed["home"];
  const cwd = parsed["cwd"];
  if (typeof home !== "string" || typeof cwd !== "string") {
    throw new Error("Isolation probe did not report home/cwd strings");
  }
  return { env: normalizedEnv, home, cwd, stderr };
}

export class RawStdioServer {
  readonly #isolated: IsolatedChildEnv;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #requestTimeoutMs: number;
  readonly #exitTimeoutMs: number;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #frames: JsonRpcFrame[] = [];
  readonly #frameBarrier = new ValueBarrier<JsonRpcFrame>();
  readonly #violations: string[] = [];
  readonly #stderrChunks: Buffer[] = [];
  readonly #exitWaiters = new Set<ExitWaiter>();
  readonly #lineReader: ReadlineInterface;
  #nextId = 1;
  #exit: StdioExit | undefined;
  #stopped = false;

  private constructor(
    options: RawStdioOptions,
    isolated: IsolatedChildEnv,
    child: ChildProcessWithoutNullStreams,
  ) {
    this.#isolated = isolated;
    this.#child = child;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    this.#exitTimeoutMs = options.exitTimeoutMs ?? 10_000;
    this.#lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#lineReader.on("line", (line: string) => {
      this.handleLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderrChunks.push(chunk);
    });
    child.stdin.on("error", (error: Error) => {
      this.rejectAllPending(error);
    });
    child.once("error", (error: Error) => {
      this.rejectAllPending(
        new Error(`Child process error: ${error.message}${this.diagnosticSuffix()}`),
      );
    });
    child.once("exit", (code, signal) => {
      this.rejectAllPending(
        new Error(
          `Child exited before responding (code=${String(code)}, signal=${String(signal)})${this.diagnosticSuffix()}`,
        ),
      );
    });
    child.once("close", (code, signal) => {
      this.finishExit({ code, signal });
    });
  }

  public static async start(options: RawStdioOptions): Promise<RawStdioServer> {
    const isolated = await createIsolatedChildEnv(options.label);
    try {
      const child = spawn(process.execPath, [...options.args], {
        cwd: isolated.homeDir,
        env: { ...isolated.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      return new RawStdioServer(options, isolated, child);
    } catch (error) {
      await isolated.cleanup();
      throw error;
    }
  }

  public get token(): string {
    return this.#isolated.token;
  }

  public get homeDir(): string {
    return this.#isolated.homeDir;
  }

  public get env(): Readonly<Record<string, string>> {
    return this.#isolated.env;
  }

  public get stdoutFrames(): readonly JsonRpcFrame[] {
    return [...this.#frames];
  }

  public get stderrText(): string {
    return Buffer.concat(this.#stderrChunks).toString("utf8");
  }

  public async request(
    method: string,
    params?: unknown,
    timeoutMs = this.#requestTimeoutMs,
  ): Promise<JsonRpcFrame> {
    return await this.startRequest(method, params, timeoutMs).response;
  }

  public startRequest(
    method: string,
    params?: unknown,
    timeoutMs = this.#requestTimeoutMs,
  ): PendingStdioRequest {
    if (this.#stopped) {
      throw new Error("Raw STDIO server is stopped");
    }
    if (this.#exit !== undefined) {
      throw new Error(`Child already exited${this.diagnosticSuffix()}`);
    }

    const id = this.#nextId;
    this.#nextId += 1;
    const key = String(id);
    const frame: JsonRpcFrame =
      params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params };

    const response = new Promise<JsonRpcFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(key);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${method} response id=${id}${this.diagnosticSuffix()}`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.#pending.set(key, { resolve, reject, timer });
      void this.writeFrame(frame).catch((error: unknown) => {
        this.rejectPending(
          key,
          new Error(
            `Failed to write ${method} id=${id}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      });
    });

    return { id, response };
  }

  public async notify(method: string, params?: unknown): Promise<void> {
    const frame: JsonRpcFrame =
      params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    await this.writeFrame(frame);
  }

  public async waitForFrame(
    predicate: (frame: JsonRpcFrame) => boolean,
    timeoutMs = this.#requestTimeoutMs,
  ): Promise<JsonRpcFrame> {
    return await this.#frameBarrier.wait(predicate, timeoutMs, "server frame");
  }

  public async reply(id: JsonRpcId, result: unknown): Promise<void> {
    await this.writeFrame({ jsonrpc: "2.0", id, result });
  }

  public async replyError(id: JsonRpcId, code: number, message: string): Promise<void> {
    await this.writeFrame({ jsonrpc: "2.0", id, error: { code, message } });
  }

  public async sendCancellation(requestId: JsonRpcId, reason: string): Promise<void> {
    await this.notify("notifications/cancelled", { requestId, reason });
  }

  public closeStdin(): void {
    try {
      this.#child.stdin.end();
    } catch {
      return;
    }
  }

  public kill(signal: NodeJS.Signals): boolean {
    return this.#child.kill(signal);
  }

  public hasResponseFor(id: JsonRpcId): boolean {
    return this.#frames.some((frame) => frame.method === undefined && frame.id === id);
  }

  public assertProtocolClean(): void {
    if (this.#violations.length > 0) {
      throw new Error(`STDOUT protocol violations:\n${this.#violations.join("\n")}`);
    }
    if (this.stderrText.includes(this.token) || JSON.stringify(this.#frames).includes(this.token)) {
      throw new Error("Synthetic host token leaked into MCP output or diagnostics");
    }
  }

  public async waitForExit(timeoutMs = this.#exitTimeoutMs): Promise<StdioExit> {
    if (this.#exit !== undefined) {
      return this.#exit;
    }
    return await new Promise<StdioExit>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#exitWaiters.delete(waiter);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for child exit${this.diagnosticSuffix()}`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      const waiter: ExitWaiter = { resolve, reject, timer };
      this.#exitWaiters.add(waiter);
    });
  }

  public async stop(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.rejectAllPending(new Error("Raw STDIO server stopped"));
    try {
      if (this.#exit === undefined) {
        this.closeStdin();
        await this.waitForExit(2_000).catch(() => undefined);
      }
      if (this.#exit === undefined) {
        this.#child.kill("SIGKILL");
        await this.waitForExit(5_000);
      }
    } finally {
      this.#lineReader.close();
      this.#child.stdout.destroy();
      this.#child.stderr.destroy();
      await this.#isolated.cleanup();
    }
  }

  private async writeFrame(frame: JsonRpcFrame): Promise<void> {
    if (this.#exit !== undefined) {
      throw new Error(`Child already exited${this.diagnosticSuffix()}`);
    }
    const line = `${JSON.stringify(frame)}\n`;
    await new Promise<void>((resolve, reject) => {
      this.#child.stdin.write(line, (error) => {
        if (error !== undefined && error !== null) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  private handleLine(line: string): void {
    let frame: JsonRpcFrame;
    try {
      frame = parseJsonRpcFrame(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#violations.push(message);
      this.rejectAllPending(new Error(`${message}${this.diagnosticSuffix()}`));
      return;
    }
    this.#frames.push(frame);
    this.#frameBarrier.push(frame);
    if (frame.method !== undefined || frame.id === undefined) {
      return;
    }
    const key = String(frame.id);
    const pending = this.#pending.get(key);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(key);
    clearTimeout(pending.timer);
    pending.resolve(frame);
  }

  private rejectPending(key: string, error: Error): void {
    const pending = this.#pending.get(key);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(key);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private rejectAllPending(error: Error): void {
    for (const [key, pending] of [...this.#pending]) {
      this.#pending.delete(key);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private finishExit(exit: StdioExit): void {
    this.#exit = exit;
    for (const waiter of [...this.#exitWaiters]) {
      this.#exitWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(exit);
    }
    this.#lineReader.close();
  }

  private diagnosticSuffix(): string {
    const stderr = this.stderrText.replaceAll(this.token, "[REDACTED]").trim();
    const exit =
      this.#exit === undefined
        ? "child-alive"
        : `code=${String(this.#exit.code)} signal=${String(this.#exit.signal)}`;
    const detail = stderr.length === 0 ? "" : ` stderr=${JSON.stringify(stderr.slice(-2_000))}`;
    return ` [${exit}]${detail}`;
  }
}

export interface ObservedHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly token: string | undefined;
  readonly authorization: string | undefined;
  readonly cookie: string | undefined;
}

const SYNTHETIC_SWAGGER = {
  swagger: "2.0",
  info: { title: "Raw STDIO Synthetic SafeLine", version: "9.4.7" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "List attack events",
        parameters: [{ in: "query", name: "page", type: "integer" }],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/site": {
      get: {
        summary: "List sites",
        responses: { 200: { description: "OK" } },
      },
      post: {
        summary: "Create site",
        parameters: [
          {
            in: "body",
            name: "body",
            required: true,
            schema: {
              type: "object",
              properties: { domain: { type: "string" } },
              required: ["domain"],
            },
          },
        ],
        responses: { 200: { description: "OK" } },
      },
    },
    "/open/auth/token": {
      get: {
        summary: "Get token (must be denied)",
        responses: { 200: { description: "OK" } },
      },
    },
  },
} as const;

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  return value;
}

export class SyntheticSafeLineServer {
  readonly #server: http.Server;
  readonly #swaggerRequests: ObservedHttpRequest[] = [];
  readonly #apiRequests: ObservedHttpRequest[] = [];
  readonly #allRequests: ObservedHttpRequest[] = [];
  readonly #abortedRequests: ObservedHttpRequest[] = [];
  readonly #mutations: ObservedHttpRequest[] = [];
  readonly #mutationBarrier = new ValueBarrier<ObservedHttpRequest>();
  readonly #swaggerBarrier = new ValueBarrier<ObservedHttpRequest>();
  readonly #apiBarrier = new ValueBarrier<ObservedHttpRequest>();
  readonly #abortBarrier = new ValueBarrier<ObservedHttpRequest>();
  readonly #heldSwagger: Array<{
    readonly response: http.ServerResponse;
    readonly observed: ObservedHttpRequest;
  }> = [];
  #port = 0;
  #holdSwagger = false;
  #closed = false;

  private constructor() {
    this.#server = http.createServer((request, response) => {
      this.handleRequest(request, response);
    });
    this.#server.on("clientError", (_error, socket) => {
      socket.destroy();
    });
  }

  public static async start(): Promise<SyntheticSafeLineServer> {
    const instance = new SyntheticSafeLineServer();
    await instance.listen();
    return instance;
  }

  public get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  public get port(): number {
    return this.#port;
  }

  public get swaggerRequests(): readonly ObservedHttpRequest[] {
    return [...this.#swaggerRequests];
  }

  public get apiRequests(): readonly ObservedHttpRequest[] {
    return [...this.#apiRequests];
  }

  public get allRequests(): readonly ObservedHttpRequest[] {
    return [...this.#allRequests];
  }

  public get abortedRequests(): readonly ObservedHttpRequest[] {
    return [...this.#abortedRequests];
  }

  public get mutationCount(): number {
    return this.#mutations.length;
  }

  public async waitForMutation(): Promise<ObservedHttpRequest> {
    return await this.#mutationBarrier.wait(() => true, 10_000, "synthetic mutation applied");
  }

  public holdSwaggerRequests(): void {
    this.#holdSwagger = true;
  }

  public releaseHeldSwagger(): void {
    this.#holdSwagger = false;
    for (const { response } of this.#heldSwagger.splice(0)) {
      if (!response.writableEnded && !response.destroyed) {
        this.respondJson(response, 200, SYNTHETIC_SWAGGER);
      }
    }
  }

  public async waitForSwaggerRequest(
    predicate: (request: ObservedHttpRequest) => boolean,
    timeoutMs = 10_000,
  ): Promise<ObservedHttpRequest> {
    return await this.#swaggerBarrier.wait(
      predicate,
      timeoutMs,
      "synthetic SafeLine Swagger request",
    );
  }

  public async waitForApiRequest(
    predicate: (request: ObservedHttpRequest) => boolean,
    timeoutMs = 10_000,
  ): Promise<ObservedHttpRequest> {
    return await this.#apiBarrier.wait(predicate, timeoutMs, "synthetic SafeLine API request");
  }

  public async waitForApiAbort(request: ObservedHttpRequest, timeoutMs = 10_000): Promise<void> {
    await this.#abortBarrier.wait(
      (candidate) => candidate === request,
      timeoutMs,
      `abort of ${request.method} ${request.path}`,
    );
  }

  public async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#swaggerBarrier.close(new Error("Synthetic SafeLine server closed"));
    this.#mutationBarrier.close(new Error("Synthetic SafeLine server closed"));
    this.#apiBarrier.close(new Error("Synthetic SafeLine server closed"));
    this.#abortBarrier.close(new Error("Synthetic SafeLine server closed"));
    this.#heldSwagger.length = 0;
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.#server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.#server.off("error", onError);
        const address = this.#server.address();
        if (typeof address !== "object" || address === null) {
          reject(new Error("Synthetic SafeLine server did not report a port"));
          return;
        }
        this.#port = address.port;
        resolve();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(0, "127.0.0.1");
    });
  }

  private handleRequest(request: http.IncomingMessage, response: http.ServerResponse): void {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      this.respondJson(response, 400, { err: "invalid_url" });
      return;
    }

    const observed: ObservedHttpRequest = {
      method: request.method ?? "",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      token: headerValue(request.headers["x-slce-api-token"]),
      authorization: headerValue(request.headers["authorization"]),
      cookie: headerValue(request.headers["cookie"]),
    };
    this.#allRequests.push(observed);

    if (url.pathname === "/swagger/doc.json") {
      this.#swaggerRequests.push(observed);
      this.#swaggerBarrier.push(observed);
      if (this.#holdSwagger) {
        this.#heldSwagger.push({ response, observed });
        response.once("close", () => {
          const index = this.#heldSwagger.findIndex((entry) => entry.response === response);
          if (index >= 0) {
            this.#heldSwagger.splice(index, 1);
          }
        });
        return;
      }
      this.respondJson(response, 200, SYNTHETIC_SWAGGER);
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      this.respondJson(response, 404, { err: "not_found" });
      return;
    }

    this.#apiRequests.push(observed);
    this.#apiBarrier.push(observed);

    if (url.pathname === "/api/open/events") {
      const pageText = url.searchParams.get("page");
      const page = pageText === null ? 1 : Number(pageText);
      if (page === 999) {
        this.hang(response, observed);
        return;
      }
      if (page === 500) {
        this.respondJson(response, 200, {
          data: null,
          err: "synthetic_business_failure",
          msg: "synthetic business failure",
        });
        return;
      }
      this.respondJson(response, 200, {
        data: { nodes: [{ id: 101 }], total: 1 },
        err: null,
      });
      return;
    }

    if (url.pathname === "/api/open/site" && request.method === "GET") {
      this.respondJson(response, 200, {
        data: [{ id: 1, domain: "hk.example.com" }],
        err: null,
      });
      return;
    }
    if (url.pathname === "/api/open/site" && request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        let domain = "unknown";
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (isRecord(parsed) && typeof parsed["domain"] === "string") {
            domain = parsed["domain"];
          }
        } catch {
          this.respondJson(response, 400, { err: "invalid_json" });
          return;
        }
        this.#mutations.push(observed);
        this.#mutationBarrier.push(observed);
        if (domain === "pending-write.test") {
          this.hang(response, observed);
          return;
        }
        this.respondJson(response, 200, {
          data: { created: domain },
          msg: "ok",
          err: null,
        });
      });
      return;
    }

    this.respondJson(response, 404, { err: "not_found" });
  }

  private hang(response: http.ServerResponse, observed: ObservedHttpRequest): void {
    let called = false;
    const onClose = (): void => {
      if (called) {
        return;
      }
      called = true;
      if (!response.writableEnded) {
        this.#abortedRequests.push(observed);
        this.#abortBarrier.push(observed);
      }
    };
    response.once("close", onClose);
  }

  private respondJson(response: http.ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
    });
    response.end(payload);
  }
}
