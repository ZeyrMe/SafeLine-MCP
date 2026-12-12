import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import {
  createIsolatedChildEnv,
  type IsolatedChildEnv,
  type JsonRpcFrame,
  type JsonRpcId,
  SyntheticSafeLineServer,
} from "./helpers/raw-stdio.js";

const CLI_ENTRY = path.resolve(process.cwd(), "dist/cli/index.js");
const REQUEST_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 45_000;
const MODERN_REVISION = "2026-07-28";
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
const FORM_CAPABILITIES = { elicitation: { form: {} } };
const AFFIRMATIVE = { action: "accept", content: { confirm: true } };

interface PendingResponse {
  readonly resolve: (frame: JsonRpcFrame) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface PendingRequest {
  readonly id: number;
  readonly response: Promise<JsonRpcFrame>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function array(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  return value;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Minimal raw STDIO client for approval tests. It records server-initiated
 * requests and can answer them, which the shared helper did not expose when
 * this file was authored.
 */
class ApprovalStdio {
  readonly #isolated: IsolatedChildEnv;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #reader: ReadlineInterface;
  readonly #pending = new Map<string, PendingResponse>();
  readonly #frames: JsonRpcFrame[] = [];
  readonly #stderr: Buffer[] = [];
  readonly #violations: string[] = [];
  readonly #exit: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  #nextId = 1;
  #stopped = false;

  private constructor(isolated: IsolatedChildEnv, child: ChildProcessWithoutNullStreams) {
    this.#isolated = isolated;
    this.#child = child;
    this.#reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#reader.on("line", (line) => {
      this.#handleLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr.push(chunk);
    });
    child.stdin.on("error", (error: Error) => {
      this.#rejectAll(error);
    });
    this.#exit = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        this.#rejectAll(new Error("Child closed before responding"));
        resolve({ code, signal });
      });
    });
  }

  static async start(label: string, args: readonly string[]): Promise<ApprovalStdio> {
    if (!existsSync(CLI_ENTRY)) {
      throw new Error(`Missing build output ${CLI_ENTRY}; run "corepack pnpm run build" first`);
    }
    const isolated = await createIsolatedChildEnv(label);
    try {
      const child = spawn(process.execPath, [...args], {
        cwd: isolated.homeDir,
        env: { ...isolated.env },
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
      return new ApprovalStdio(isolated, child);
    } catch (error) {
      await isolated.cleanup();
      throw error;
    }
  }

  get token(): string {
    return this.#isolated.token;
  }

  get stdoutFrames(): readonly JsonRpcFrame[] {
    return [...this.#frames];
  }

  get stderrText(): string {
    return Buffer.concat(this.#stderr).toString("utf8");
  }

  async request(
    method: string,
    params?: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<JsonRpcFrame> {
    return await this.startRequest(method, params, timeoutMs).response;
  }

  startRequest(method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): PendingRequest {
    if (this.#stopped) {
      throw new Error("Approval STDIO client is stopped");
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
        reject(new Error(`Timed out waiting for ${method} response id=${id}`));
      }, timeoutMs);
      timer.unref();
      this.#pending.set(key, { resolve, reject, timer });
      void this.#write(frame).catch((error: unknown) => {
        this.#rejectPending(key, error instanceof Error ? error : new Error(String(error)));
      });
    });
    return { id, response };
  }

  async notify(method: string, params?: unknown): Promise<void> {
    const frame: JsonRpcFrame =
      params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    await this.#write(frame);
  }

  async waitForFrame(
    predicate: (frame: JsonRpcFrame) => boolean,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<JsonRpcFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.#frames.find(predicate);
      if (found !== undefined) {
        return found;
      }
      await delay(10);
    }
    throw new Error("Timed out waiting for a server-initiated frame");
  }

  async reply(id: JsonRpcId, result: unknown): Promise<void> {
    await this.#write({ jsonrpc: "2.0", id, result });
  }

  async cancel(requestId: JsonRpcId, reason: string): Promise<void> {
    await this.notify("notifications/cancelled", { requestId, reason });
  }

  closeStdin(): void {
    try {
      this.#child.stdin.end();
    } catch {
      return;
    }
  }

  async waitForExit(timeoutMs = EXIT_TIMEOUT_MS): Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }> {
    return await Promise.race([
      this.#exit,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for CLI exit after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  }

  assertProtocolClean(): void {
    if (this.#violations.length > 0) {
      throw new Error(`STDOUT protocol violations:\n${this.#violations.join("\n")}`);
    }
    if (this.stderrText.includes(this.token) || JSON.stringify(this.#frames).includes(this.token)) {
      throw new Error("Synthetic host token leaked into MCP output or diagnostics");
    }
  }

  async stop(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.#reader.close();
    this.#rejectAll(new Error("Approval STDIO client stopped"));
    try {
      this.#child.stdin.end();
    } catch {
      this.#child.kill("SIGKILL");
    }
    const outcome = await Promise.race([
      this.#exit.then(() => "closed" as const),
      delay(5_000).then(() => "timeout" as const),
    ]);
    if (outcome === "timeout") {
      this.#child.kill("SIGKILL");
      await this.#exit;
    }
    await this.#isolated.cleanup();
  }

  async #write(frame: JsonRpcFrame): Promise<void> {
    const line = `${JSON.stringify(frame)}\n`;
    await new Promise<void>((resolve, reject) => {
      this.#child.stdin.write(line, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  #handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#violations.push(`STDOUT line is not JSON: ${line.slice(0, 200)}`);
      return;
    }
    if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0") {
      this.#violations.push(`STDOUT line is not a JSON-RPC 2.0 frame: ${line.slice(0, 200)}`);
      return;
    }
    const method = parsed["method"];
    if (typeof method === "string") {
      this.#frames.push(parsed as unknown as JsonRpcFrame);
      return;
    }
    const id = parsed["id"];
    if (typeof id !== "number" && typeof id !== "string") {
      this.#violations.push(`Response is missing a valid id: ${line.slice(0, 200)}`);
      return;
    }
    const key = String(id);
    const pending = this.#pending.get(key);
    if (pending === undefined) {
      this.#violations.push(`Response has no matching request id=${key}`);
      return;
    }
    clearTimeout(pending.timer);
    this.#pending.delete(key);
    pending.resolve(parsed as unknown as JsonRpcFrame);
  }

  #rejectPending(key: string, error: Error): void {
    const pending = this.#pending.get(key);
    if (pending === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    this.#pending.delete(key);
    pending.reject(error);
  }

  #rejectAll(error: Error): void {
    for (const key of [...this.#pending.keys()]) {
      this.#rejectPending(key, error);
    }
  }
}

function modernMeta(capabilities: unknown = FORM_CAPABILITIES): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
    [CLIENT_CAPABILITIES_META_KEY]: capabilities,
    [CLIENT_INFO_META_KEY]: { name: "approval-adapter-e2e", version: "1.0.0" },
  };
}

function modernParams(
  params: Record<string, unknown> = {},
  capabilities: unknown = FORM_CAPABILITIES,
): Record<string, unknown> {
  return { ...params, _meta: modernMeta(capabilities) };
}

function childArgs(
  synthetic: SyntheticSafeLineServer,
  options: { readonly codemode: boolean; readonly approval: string },
): readonly string[] {
  return [
    CLI_ENTRY,
    "--url",
    synthetic.url,
    "--permission=full",
    `--approval=${options.approval}`,
    `--codemode=${String(options.codemode)}`,
  ];
}

async function startChild(
  synthetic: SyntheticSafeLineServer,
  options: { readonly codemode: boolean; readonly approval: string },
  label: string,
): Promise<ApprovalStdio> {
  return await ApprovalStdio.start(label, childArgs(synthetic, options));
}

function toolsOf(frame: JsonRpcFrame): readonly Record<string, unknown>[] {
  return array(record(frame.result, "tools/list result")["tools"], "tools").map((tool) =>
    record(tool, "tool"),
  );
}

function conventionalTool(
  tools: readonly Record<string, unknown>[],
  descriptionNeedle: string,
): string {
  const match = tools.find((tool) =>
    string(tool["description"], "tool.description").includes(descriptionNeedle),
  );
  if (match === undefined) {
    throw new Error(`Missing tool with description ${descriptionNeedle}`);
  }
  return string(match["name"], "tool.name");
}

function inputRequiredRound(frame: JsonRpcFrame): {
  readonly state: string;
  readonly approvalId: string;
} {
  expect(frame.error, "expected input_required result, got an error").toBeUndefined();
  const result = record(frame.result, "tools/call result");
  expect(result["resultType"]).toBe("input_required");
  const state = string(result["requestState"], "result.requestState");
  const requests = record(result["inputRequests"], "result.inputRequests");
  const ids = Object.keys(requests);
  expect(ids).toHaveLength(1);
  const approvalId = ids[0];
  if (approvalId === undefined) {
    throw new Error("input_required result is missing an approval id");
  }
  return { state, approvalId };
}

async function initializeLegacy(
  child: ApprovalStdio,
  revision: string,
  capabilities: unknown,
): Promise<void> {
  const result = await child.request("initialize", {
    protocolVersion: revision,
    capabilities,
    clientInfo: { name: "approval-adapter-e2e", version: "1.0.0" },
  });
  expect(result.error, `initialize ${revision} failed`).toBeUndefined();
  await child.notify("notifications/initialized");
}

async function closeChildAndServer(
  child: ApprovalStdio | undefined,
  synthetic: SyntheticSafeLineServer,
): Promise<void> {
  try {
    if (child !== undefined) {
      await child.stop();
      child.assertProtocolClean();
    }
  } finally {
    await synthetic.close();
  }
}

describe("approval adapter raw STDIO", () => {
  it(
    "keeps one Code Mode job across two approval rounds without restarting the script",
    async () => {
      const synthetic = await SyntheticSafeLineServer.start();
      let child: ApprovalStdio | undefined;
      try {
        child = await startChild(
          synthetic,
          { codemode: true, approval: "auto" },
          "approval-two-rounds",
        );
        expect(
          (await child.request("server/discover", { _meta: modernMeta() })).error,
        ).toBeUndefined();
        expect(
          toolsOf(await child.request("tools/list", modernParams()))
            .map((tool) => tool["name"])
            .sort(),
        ).toEqual(["execute", "instances", "search"]);

        const request = (domain: string) =>
          JSON.stringify({
            method: "POST",
            path: "/api/open/site",
            body: { domain },
            requestApproval: true,
          });
        const code = `const a=await safeline.request(${request("A.test")});const b=await safeline.request(${request("B.test")});return {a:a.data,b:b.data};`;
        const original = modernParams({ name: "execute", arguments: { code } });

        const first = inputRequiredRound(await child.request("tools/call", original));
        expect(synthetic.mutationCount).toBe(0);
        const second = inputRequiredRound(
          await child.request("tools/call", {
            ...original,
            requestState: first.state,
            inputResponses: { [first.approvalId]: AFFIRMATIVE },
          }),
        );
        expect(synthetic.mutationCount).toBe(1);
        expect(second.state).not.toBe(first.state);

        const final = await child.request("tools/call", {
          ...original,
          requestState: second.state,
          inputResponses: { [second.approvalId]: AFFIRMATIVE },
        });
        expect(final.error).toBeUndefined();
        const result = record(final.result, "final tools/call result");
        expect(result["isError"]).not.toBe(true);
        const structured = record(result["structuredContent"], "structuredContent");
        expect(structured["executionSummary"]).toMatchObject({ requested: 2, succeeded: 2 });
        expect(synthetic.mutationCount).toBe(2);
        expect(
          synthetic.apiRequests.filter(
            (request) => request.method === "POST" && request.path === "/api/open/site",
          ),
        ).toHaveLength(2);
      } finally {
        await closeChildAndServer(child, synthetic);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "gates legacy forms at 2025-06-18 and uses direct forms above it",
    async () => {
      const revisions = [
        "2024-10-07",
        "2024-11-05",
        "2025-03-26",
        "2025-06-18",
        "2025-11-25",
      ] as const;
      for (const revision of revisions) {
        const synthetic = await SyntheticSafeLineServer.start();
        let child: ApprovalStdio | undefined;
        try {
          child = await startChild(
            synthetic,
            { codemode: false, approval: "required" },
            `approval-legacy-${revision}`,
          );
          await initializeLegacy(child, revision, FORM_CAPABILITIES);
          const tool = conventionalTool(
            toolsOf(await child.request("tools/list")),
            "POST /api/open/site",
          );
          const original = {
            name: tool,
            arguments: { body: { domain: `legacy-${revision}.test` }, requestApproval: true },
          };
          if (revision < "2025-06-18") {
            const result = await child.request("tools/call", original);
            const body =
              result.result === undefined ? undefined : record(result.result, "tools/call result");
            expect(result.error !== undefined || body?.["isError"] === true).toBe(true);
            expect(synthetic.mutationCount).toBe(0);
            expect(child.stdoutFrames.some((frame) => frame.method === "elicitation/create")).toBe(
              false,
            );
            expect(JSON.stringify(result)).not.toContain(`legacy-${revision}`);
          } else {
            const pending = child.startRequest("tools/call", original);
            const form = await child.waitForFrame((frame) => frame.method === "elicitation/create");
            const params = record(form.params, "elicitation params");
            expect(params["mode"]).toBe("form");
            expect(string(params["message"], "elicitation message")).toContain(
              `legacy-${revision}.test`,
            );
            expect(record(params["requestedSchema"], "requestedSchema")["required"]).toEqual([
              "confirm",
            ]);
            expect(synthetic.mutationCount).toBe(0);
            if (form.id === undefined) {
              throw new Error("elicitation request is missing an id");
            }
            await child.reply(form.id, AFFIRMATIVE);
            const result = await pending.response;
            expect(result.error).toBeUndefined();
            expect(record(result.result, "tools/call result")["isError"]).not.toBe(true);
            expect(synthetic.mutationCount).toBe(1);
          }
        } finally {
          await closeChildAndServer(child, synthetic);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "fails closed for required without a form and ignores intent in off mode",
    async () => {
      for (const approval of ["required", "off"] as const) {
        const synthetic = await SyntheticSafeLineServer.start();
        let child: ApprovalStdio | undefined;
        try {
          child = await startChild(
            synthetic,
            { codemode: false, approval },
            `approval-policy-${approval}`,
          );
          await initializeLegacy(child, "2025-11-25", {});
          const tool = conventionalTool(
            toolsOf(await child.request("tools/list")),
            "POST /api/open/site",
          );
          const result = await child.request("tools/call", {
            name: tool,
            arguments: { body: { domain: `${approval}.test` }, requestApproval: true },
          });
          const body = record(result.result, "tools/call result");
          if (approval === "required") {
            expect(body["isError"]).toBe(true);
            expect(JSON.stringify(result)).toContain("approval_unavailable");
            expect(synthetic.mutationCount).toBe(0);
          } else {
            expect(body["isError"]).not.toBe(true);
            expect(record(body["structuredContent"], "structuredContent")["approvalIgnored"]).toBe(
              true,
            );
            expect(synthetic.mutationCount).toBe(1);
          }
        } finally {
          await closeChildAndServer(child, synthetic);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "delivers the original partial summary when a modern response is malformed",
    async () => {
      const synthetic = await SyntheticSafeLineServer.start();
      let child: ApprovalStdio | undefined;
      try {
        child = await startChild(
          synthetic,
          { codemode: true, approval: "auto" },
          "approval-partial",
        );
        expect(
          (await child.request("server/discover", { _meta: modernMeta() })).error,
        ).toBeUndefined();
        const code = [
          'const a=await safeline.request({method:"GET",path:"/api/open/events"});',
          "let b;",
          'try{await safeline.request({method:"POST",path:"/api/open/site",body:{domain:"denied.test"},requestApproval:true});b="dispatched";}',
          "catch(error){b=error.detail;}",
          "return {a:a.data,b};",
        ].join("");
        const original = modernParams({ name: "execute", arguments: { code } });
        const first = inputRequiredRound(await child.request("tools/call", original));
        const eventsBefore = synthetic.apiRequests.filter(
          (request) => request.method === "GET" && request.path === "/api/open/events",
        ).length;
        expect(eventsBefore).toBe(1);
        expect(synthetic.mutationCount).toBe(0);

        const response = await child.request("tools/call", {
          ...original,
          requestState: first.state,
          inputResponses: {
            [first.approvalId]: AFFIRMATIVE,
            unexpected: { action: "decline" },
          },
        });
        expect(response.error).toBeUndefined();
        const result = record(response.result, "final tools/call result");
        expect(result["resultType"]).toBe("complete");
        const structured = record(result["structuredContent"], "structuredContent");
        expect(structured["ok"]).toBe(false);
        const failure = record(structured["error"], "structured error");
        expect(failure["kind"]).toBe("approval_invalid_response");
        expect(record(failure["detail"], "failure detail")).toMatchObject({
          kind: "approval_invalid_response",
          source: "local",
          stage: "authorization",
          dispatch: "not-dispatched",
        });
        expect(structured["executionSummary"]).toMatchObject({
          requested: 2,
          succeeded: 1,
          failed: 1,
          notDispatched: 1,
        });
        expect(structured["httpAttempts"]).toBe(1);
        expect(JSON.stringify(structured)).not.toContain("Invalid or expired approval state");
        expect(
          synthetic.apiRequests.filter(
            (request) => request.method === "GET" && request.path === "/api/open/events",
          ),
        ).toHaveLength(1);
        expect(synthetic.mutationCount).toBe(0);
      } finally {
        await closeChildAndServer(child, synthetic);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "cancels a held legacy form and exits cleanly on EOF during a modern round",
    async () => {
      const legacyUpstream = await SyntheticSafeLineServer.start();
      let legacyChild: ApprovalStdio | undefined;
      try {
        legacyChild = await startChild(
          legacyUpstream,
          { codemode: false, approval: "auto" },
          "approval-cancel",
        );
        await initializeLegacy(legacyChild, "2025-11-25", FORM_CAPABILITIES);
        const tool = conventionalTool(
          toolsOf(await legacyChild.request("tools/list")),
          "POST /api/open/site",
        );
        const pending = legacyChild.startRequest("tools/call", {
          name: tool,
          arguments: { body: { domain: "cancel.test" }, requestApproval: true },
        });
        await legacyChild.waitForFrame((frame) => frame.method === "elicitation/create");
        await legacyChild.cancel(pending.id, "synthetic client cancel");
        const cancelled = await Promise.race([
          pending.response.then(
            (frame) => ({ kind: "response" as const, frame }),
            (error: Error) => ({ kind: "error" as const, error }),
          ),
          delay(500).then(() => ({ kind: "timeout" as const })),
        ]);
        if (cancelled.kind === "response") {
          expect(
            cancelled.frame.error !== undefined ||
              record(cancelled.frame.result, "cancelled result")["isError"] === true,
          ).toBe(true);
          expect(JSON.stringify(cancelled.frame)).toContain("approval_cancelled");
        }
        expect(legacyUpstream.mutationCount).toBe(0);
      } finally {
        await closeChildAndServer(legacyChild, legacyUpstream);
      }

      const modernUpstream = await SyntheticSafeLineServer.start();
      let modernChild: ApprovalStdio | undefined;
      try {
        modernChild = await startChild(
          modernUpstream,
          { codemode: false, approval: "auto" },
          "approval-eof",
        );
        expect(
          (await modernChild.request("server/discover", { _meta: modernMeta() })).error,
        ).toBeUndefined();
        const tool = conventionalTool(
          toolsOf(await modernChild.request("tools/list", modernParams())),
          "POST /api/open/site",
        );
        const first = inputRequiredRound(
          await modernChild.request(
            "tools/call",
            modernParams({
              name: tool,
              arguments: { body: { domain: "eof.test" }, requestApproval: true },
            }),
          ),
        );
        expect(first.state.length).toBeGreaterThan(0);
        modernChild.closeStdin();
        expect(await modernChild.waitForExit(EXIT_TIMEOUT_MS)).toEqual({ code: 0, signal: null });
        expect(modernUpstream.mutationCount).toBe(0);
      } finally {
        await closeChildAndServer(modernChild, modernUpstream);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
