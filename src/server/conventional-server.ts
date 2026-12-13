import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";

import {
  type CallToolResult,
  Server,
  specTypeSchemas,
  type Tool,
} from "@modelcontextprotocol/server";

import type { ApprovalNotices } from "../approval/contracts.js";
import {
  CHAIN_QUERY_DESCRIPTION,
  CHAIN_QUERY_SCHEMA,
  ChainInspector,
} from "../chains/inspector.js";
import { type FormattedOutput, formatAndTruncateOutput } from "../codemode/output.js";
import { buildConventionalTools, type ConventionalToolDefinition } from "../conventional/tools.js";
import { executionFailurePayload } from "../execution/results.js";
import {
  FEEDBACK_DESCRIPTION,
  FEEDBACK_SCHEMA,
  FeedbackDrafts,
} from "../feedback/draft.js";
import type { InstanceManager } from "../instances/manager.js";
import {
  type CallScope,
  endCall,
  recordOutput,
  recordResource,
  type SessionScope,
  startCall,
  toEventTermination,
} from "../observability/context.js";
import type { LocalEventReader } from "../observability/event-reader.js";
import { type EventTermination, readEventTermination } from "../observability/events.js";
import { PACKAGE_VERSION } from "../version.js";
import { ApprovalConnection, type ApprovalWork, isAbandonedApproval } from "./approval.js";
import {
  assertSafeChunkData,
  attachResourceLifecycle,
  createResourceSession,
  describeResourceError,
  installResourceHandlers,
  resourceLinkBlocks,
} from "./resources.js";
import { observeSession } from "./session-events.js";
import { ToolCallTracker } from "./tool-call-tracker.js";

const MAX_CONCURRENT_TOOL_CALLS = 4;
const MAX_QUEUED_TOOL_CALLS = 32;
const TOOL_QUEUE_WAIT_TIMEOUT_MS = 30_000;
const MAX_TOOL_ARGUMENT_BYTES = 4 * 1024 * 1024;
const MAX_TOOL_ERROR_CHARS = 4_000;

interface ObservedCall {
  readonly scope: CallScope;
  readonly tool: string;
  readonly startedAtMs: number;
}

function beginCall(session: SessionScope, toolName: string, instanceId?: string): ObservedCall {
  const started = startCall(session, toolName, instanceId);
  return {
    scope: started.scope,
    tool: started.tool,
    startedAtMs: performance.now(),
  };
}

function finishCall(
  call: ObservedCall,
  outcome: "success" | "failure" | "cancelled",
  isError: boolean,
  termination?: EventTermination,
): void {
  endCall(call.scope, {
    tool: call.tool,
    outcome,
    isError,
    startedAtMs: call.startedAtMs,
    ...(termination === undefined ? {} : { termination: toEventTermination(termination) }),
  });
}

function recordTextOutput(call: ObservedCall, text: string, truncated: boolean): void {
  recordOutput(call.scope, {
    truncated,
    dropped: false,
    outputBytes: Buffer.byteLength(text, "utf8"),
    outputChars: text.length,
  });
}

/** An error result is a real delivered output: record it before ending the call. */
function failCall(
  call: ObservedCall,
  outcome: "failure" | "cancelled",
  result: CallToolResult,
): CallToolResult {
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  recordTextOutput(call, text, false);
  finishCall(call, outcome, true);
  return result;
}

function operationWork(
  call: ObservedCall,
  result: CallToolResult,
  formatted?: FormattedOutput,
  observeDelivery?: (
    delivery: "bridge_submitted" | "output_submitted" | "response_discarded",
  ) => void,
  termination?: Parameters<typeof toEventTermination>[0],
): ApprovalWork {
  let completed = false;
  return {
    result,
    deliver() {
      if (completed) return;
      completed = true;
      observeDelivery?.(result.isError === true ? "response_discarded" : "output_submitted");
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      recordTextOutput(call, text, formatted?.structuredContent["truncated"] === true);
      const failed = result.isError === true;
      const structured = result.structuredContent;
      finishCall(
        call,
        formatted?.termination?.source === "cancellation"
          ? "cancelled"
          : failed
            ? "failure"
            : "success",
        failed,
        termination ??
          readEventTermination(
            typeof structured === "object" && structured !== null && "termination" in structured
              ? structured["termination"]
              : formatted?.termination,
          ),
      );
    },
    abandon() {
      if (completed) return;
      completed = true;
      observeDelivery?.("response_discarded");
      finishCall(call, "cancelled", true);
    },
  };
}

export interface CreateConventionalMcpServerOptions {
  readonly eventReader?: LocalEventReader;
  readonly version?: string;
  readonly maxConcurrentCalls?: number;
  readonly maxQueuedCalls?: number;
  readonly queueWaitTimeoutMs?: number;
  /** When false, operation tool results are not offloaded into resources. */
  readonly outputResources?: boolean;
  readonly callTracker?: ToolCallTracker;
  /** Event id of this process's `process.start`, used as the session's causal parent. */
  readonly processStartEventId?: string;
}

interface ParsedToolArguments {
  readonly instance?: string;
  readonly path?: Record<string, unknown>;
  readonly query?: Record<string, unknown>;
  readonly headers?: Record<string, unknown>;
  readonly bodyProvided: boolean;
  readonly body?: unknown;
  readonly truncate?: boolean;
  readonly requestApproval?: boolean;
}

interface ParsedArtifactsReadArguments {
  readonly instance?: string;
  readonly uri: string;
  readonly offset?: unknown;
  readonly length?: unknown;
}

const INSTANCES_TOOL: Tool = {
  name: "instances",
  title: "List SafeLine Instances",
  description:
    "List configured SafeLine WAF instances with connection status, permission level (readonly|full), OpenAPI doc status, available operation count, and sanitized error message. Never exposes tokens or internal host addresses.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const ARTIFACTS_READ_TOOL: Tool = {
  name: "artifacts_read",
  title: "Read Output Resource",
  description:
    "Read one bounded chunk of an output resource retained by this server. Each returned Base64 chunk decodes independently; offsets and lengths count stored bytes, not Base64 characters. Use nextOffset and eof to continue. Reads do not call the SafeLine API.",
  inputSchema: {
    type: "object",
    properties: {
      instance: {
        type: "string",
        description:
          "Target SafeLine instance name (optional for single-instance setups, required for multi-instance).",
      },
      uri: {
        type: "string",
        description: "Private safeline-resource:// URI from a previous tool result.",
      },
      offset: {
        type: "integer",
        minimum: 0,
        description: "Stored byte offset; defaults to 0.",
      },
      length: {
        type: "integer",
        minimum: 0,
        description: "Requested stored bytes; clamped to at most 1024.",
      },
    },
    required: ["uri"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const CHAIN_TOOL: Tool = {
  name: "operation_chain",
  title: "Inspect Local Operation Chain",
  description: CHAIN_QUERY_DESCRIPTION,
  inputSchema: CHAIN_QUERY_SCHEMA,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const FEEDBACK_TOOL: Tool = {
  name: "feedback",
  title: "Draft Local Feedback",
  description: FEEDBACK_DESCRIPTION,
  inputSchema: FEEDBACK_SCHEMA,
  annotations: { ...CHAIN_TOOL.annotations },
};

export function createConventionalMcpServer(
  manager: InstanceManager,
  options: CreateConventionalMcpServerOptions = {},
): Server {
  const calls = options.callTracker ?? new ToolCallTracker();
  const tools = buildConventionalTools(manager.getOperationSnapshots(), manager.secrets);
  if (tools.some((definition) => definition.name === ARTIFACTS_READ_TOOL.name)) {
    throw new Error(`Conventional tool name collision: ${ARTIFACTS_READ_TOOL.name}`);
  }
  for (const fixed of [INSTANCES_TOOL, ARTIFACTS_READ_TOOL, CHAIN_TOOL, FEEDBACK_TOOL]) {
    if (tools.some((definition) => definition.name === fixed.name)) {
      throw new Error(`Conventional tool name collision: ${fixed.name}`);
    }
  }
  const publishedTools = [
    INSTANCES_TOOL,
    ARTIFACTS_READ_TOOL,
    CHAIN_TOOL,
    FEEDBACK_TOOL,
    ...tools.map(toMcpTool),
  ];
  const toolDefinitions = new Map<string, ConventionalToolDefinition>();
  for (const definition of tools) {
    toolDefinitions.set(definition.name, definition);
  }
  const limiter = new BoundedToolExecutor({
    maxConcurrent: options.maxConcurrentCalls ?? MAX_CONCURRENT_TOOL_CALLS,
    maxQueued: options.maxQueuedCalls ?? MAX_QUEUED_TOOL_CALLS,
    waitTimeoutMs: options.queueWaitTimeoutMs ?? TOOL_QUEUE_WAIT_TIMEOUT_MS,
  });

  const approvals = new ApprovalConnection({ callTracker: calls });
  const server = new Server(
    {
      name: "safeline-mcp",
      version: options.version ?? PACKAGE_VERSION,
    },
    {
      openTelemetry: false,
      inputRequired: { legacyShim: false },
      requestState: { verify: (state, ctx) => approvals.verifyState(state, ctx) },
      capabilities: {
        tools: {},
      },
      instructions: buildConventionalInstructions(manager, tools.length),
    },
  );
  const session = observeSession(
    server,
    manager.recorder,
    "conventional",
    options.processStartEventId,
  );
  const chains = new ChainInspector(manager, session, options.eventReader);
  const drafts = new FeedbackDrafts(manager, session, options.eventReader);
  const resourceSession = createResourceSession(manager);
  const previousClose = server.onclose;
  server.onclose = () => {
    try {
      previousClose?.call(server);
    } finally {
      chains.close();
      drafts.close();
      approvals.close();
    }
  };
  attachResourceLifecycle(server, resourceSession);
  installResourceHandlers(server, resourceSession, session, manager.secretRefs);

  server.setRequestHandler("tools/list", async () => ({
    tools: publishedTools,
  }));

  server.setRequestHandler("tools/call", async (request, ctx) =>
    calls.run(async () => {
      const name = request.params.name;
      if (name === FEEDBACK_TOOL.name) {
        const call = beginCall(session, name);
        try {
          approvals.rejectUnexpectedInput(ctx);
          const args = request.params.arguments ?? {};
          checkArgumentSize(args);
          const value = await limiter.run(ctx.mcpReq.signal, () =>
            drafts.draft(args, ctx.mcpReq.signal),
          );
          const formatted = formatAndTruncateOutput({
            instance: "local",
            mode: "tool",
            ok: true,
            value,
            logs: [],
            secrets: manager.secrets,
          });
          recordTextOutput(call, formatted.text, formatted.structuredContent["truncated"] === true);
          finishCall(call, "success", false);
          return {
            content: [{ type: "text", text: formatted.text }],
            structuredContent: formatted.structuredContent,
          };
        } catch (error) {
          return failCall(
            call,
            ctx.mcpReq.signal.aborted ? "cancelled" : "failure",
            buildToolErrorResult(undefined, error, manager.secrets),
          );
        }
      }
      if (name === CHAIN_TOOL.name) {
        const call = beginCall(session, name);
        try {
          approvals.rejectUnexpectedInput(ctx);
          const value = await limiter.run(ctx.mcpReq.signal, () =>
            chains.query(request.params.arguments ?? {}, ctx.mcpReq.signal),
          );
          const formatted = formatAndTruncateOutput({
            instance: "local",
            mode: "tool",
            ok: true,
            value,
            logs: [],
            secrets: manager.secrets,
          });
          recordTextOutput(call, formatted.text, formatted.structuredContent["truncated"] === true);
          finishCall(call, "success", false);
          return {
            content: [{ type: "text", text: formatted.text }],
            structuredContent: formatted.structuredContent,
          };
        } catch (error) {
          return failCall(call, "failure", buildToolErrorResult(undefined, error, manager.secrets));
        }
      }
      if (name === "instances") {
        const call = beginCall(session, "instances");
        try {
          approvals.rejectUnexpectedInput(ctx);
        } catch (error) {
          return failCall(call, "failure", buildToolErrorResult(undefined, error, manager.secrets));
        }
        const structured = { instances: manager.getStatuses() };
        const text = JSON.stringify(structured);
        recordTextOutput(call, text, false);
        finishCall(call, "success", false);
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
        };
      }

      if (name === ARTIFACTS_READ_TOOL.name) {
        const call = beginCall(session, ARTIFACTS_READ_TOOL.name);
        let resolvedInstance: string;
        let args: ParsedArtifactsReadArguments;
        try {
          approvals.rejectUnexpectedInput(ctx);
          args = parseArtifactsReadArguments(request.params.arguments);
          resolvedInstance = manager.resolveInstanceName(args.instance);
        } catch (error) {
          return failCall(
            call,
            ctx.mcpReq.signal.aborted ? "cancelled" : "failure",
            buildToolErrorResult(undefined, error, manager.secrets),
          );
        }
        try {
          const chunk = await limiter.run(ctx.mcpReq.signal, async () =>
            resourceSession.read(
              resolvedInstance,
              args.uri,
              args.offset,
              args.length,
              ctx.mcpReq.signal,
              (fact) => recordResource(call.scope, fact),
            ),
          );
          assertSafeChunkData(chunk, manager.secretRefs);
          const payload = {
            ok: true,
            uri: chunk.uri,
            kind: chunk.kind,
            mimeType: chunk.mimeType,
            encoding: chunk.encoding,
            data: chunk.data,
            offset: chunk.offset,
            nextOffset: chunk.nextOffset,
            total: chunk.total,
            eof: chunk.eof,
          };
          const text = JSON.stringify(payload);
          recordTextOutput(call, text, false);
          finishCall(call, "success", false);
          return {
            content: [{ type: "text", text }],
            structuredContent: payload,
          };
        } catch (error) {
          const info = describeResourceError(error);
          const payload = { ok: false, error: info };
          const text = JSON.stringify(payload);
          recordTextOutput(call, text, false);
          finishCall(
            call,
            info.code === "aborted" || ctx.mcpReq.signal.aborted ? "cancelled" : "failure",
            true,
          );
          return {
            isError: true,
            content: [{ type: "text", text }],
            structuredContent: payload,
          };
        }
      }

      const definition = toolDefinitions.get(name);
      if (definition === undefined) {
        const call = beginCall(session, "unknown");
        return failCall(
          call,
          "failure",
          buildToolErrorResult(undefined, `Unknown tool "${name}"`, manager.secrets),
        );
      }

      const raw = request.params.arguments;
      try {
        return await approvals.run(
          server,
          ctx,
          { name: definition.name, arguments: raw === undefined ? {} : raw },
          async (channel, signal) => {
            const call = beginCall(
              session,
              definition.name,
              manager.getCallInstanceId(request.params.arguments),
            );
            let resolvedInstance: string | undefined;
            let args: ParsedToolArguments;
            try {
              args = parseToolArguments(raw);
            } catch (error) {
              return operationWork(
                call,
                buildToolErrorResult(undefined, error, manager.secrets),
                undefined,
                undefined,
                { kind: "invalid_tool_arguments", source: "local", stage: "validation" },
              );
            }
            try {
              resolvedInstance = manager.resolveInstanceName(args.instance);
              const result = await limiter.run(signal, () =>
                manager.executeOperation(
                  resolvedInstance,
                  definition.operationKey,
                  {
                    ...(args.path === undefined ? {} : { path: args.path }),
                    ...(args.query === undefined ? {} : { query: args.query }),
                    ...(args.headers === undefined ? {} : { headers: args.headers }),
                    bodyProvided: args.bodyProvided,
                    ...(args.bodyProvided ? { body: args.body } : {}),
                    ...(args.requestApproval === undefined
                      ? {}
                      : { requestApproval: args.requestApproval }),
                  },
                  signal,
                  undefined,
                  call.scope,
                  channel,
                ),
              );
              const formatted = formatAndTruncateOutput({
                instance: resolvedInstance,
                mode: "tool",
                ok: true,
                value: result.data,
                logs: [],
                requestCount: 1,
                httpAttempts: result.httpAttempts,
                ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
                secrets: manager.secrets,
                ...channel.notices(),
                ...(options.outputResources === false
                  ? {}
                  : {
                      resources: {
                        session: resourceSession,
                        instance: resolvedInstance,
                        signal,
                        observe: (fact: Parameters<typeof recordResource>[1]) =>
                          recordResource(call.scope, fact),
                      },
                    }),
              });
              return operationWork(
                call,
                {
                  content: [
                    { type: "text", text: formatted.text },
                    ...resourceLinkBlocks(server, formatted.structuredContent),
                  ],
                  structuredContent: formatted.structuredContent,
                },
                formatted,
                result.observeDelivery,
              );
            } catch (error) {
              return operationWork(
                call,
                buildToolErrorResult(resolvedInstance, error, manager.secrets, channel.notices()),
              );
            }
          },
        );
      } catch (error) {
        const result = buildToolErrorResult(undefined, error, manager.secrets);
        if (isAbandonedApproval(error)) return result;
        return failCall(
          beginCall(session, definition.name),
          ctx.mcpReq.signal.aborted ? "cancelled" : "failure",
          result,
        );
      }
    }),
  );

  return server;
}

function buildConventionalInstructions(manager: InstanceManager, toolCount: number): string {
  const instanceSummary = manager.instanceNames
    .map((name) => `${name} (${manager.getPermission(name)})`)
    .join(", ");
  const multi = manager.instanceNames.length > 1;
  return [
    "SafeLine MCP (Unofficial) conventional tool mode.",
    `Configured instances: ${instanceSummary}. ${multi ? 'Always pass "instance" when calling an operation tool.' : "The instance argument may be omitted."}`,
    `The instances tool reports initialization status. ${toolCount} operation tools were generated from successfully discovered, authorized endpoints.`,
    "Operation tools bind their HTTP method and path. Supply path parameters as path.{name}, query parameters as query.{name}, declared request headers as headers.{name}, and JSON requests as body.",
    CHAIN_QUERY_DESCRIPTION,
    "Use operation_chain with action list/read for local evidence; callId is a locator within this connection.",
    FEEDBACK_DESCRIPTION,
    `Approval policy: ${manager.approvalMode}. Form capability is checked for each call. required blocks every full-tier operation without confirmation. With auto, set top-level requestApproval: true when the current operation warrants asking the user; known unsupported Form can continue with approvalUnavailable. off ignores the intent with approvalIgnored.`,
    "Approval intent is not a decision. Stop on refusal or approval failure and explain it; never remove requestApproval, substitute parameters, or quietly retry. Auto is discretionary; use required for mandatory approval.",
    "Availability notes only consider instances whose OpenAPI documents loaded successfully; use instances to inspect failed or pending instances.",
    "Shared schemas are discovery aids. The selected instance validates the final request, so instance-specific schema differences can produce correctable validation errors.",
    "Large permitted results can include a host-generated resources table. Read it with artifacts_read({ instance?, uri, offset?, length? }); each response is one independently decodable Base64 chunk and reads never repeat the API request.",
    "Successful calls return the upstream body as value. Empty arrays/null are success; truncated:true means local output was cut. Errors include source/stage/dispatch/outcome/retry. requestCount counts host calls; httpAttempts counts HTTP attempts. Do not replay a write when outcome is unknown.",
    "Readonly instances allow only audited non-mutating operations. Unknown, denied, and unauthorized operations are not exposed.",
  ].join("\n");
}

function toMcpTool(definition: ConventionalToolDefinition): Tool {
  const result = specTypeSchemas.Tool["~standard"].validate({
    name: definition.name,
    title: definition.title,
    description: definition.description,
    inputSchema: {
      type: "object",
      properties: { ...definition.inputSchema.properties },
      ...(definition.inputSchema.required === undefined
        ? {}
        : { required: [...definition.inputSchema.required] }),
      additionalProperties: false,
    },
    annotations: {
      title: definition.annotations.title,
      readOnlyHint: definition.annotations.readOnlyHint,
      destructiveHint: definition.annotations.destructiveHint,
      idempotentHint: definition.annotations.idempotentHint,
      openWorldHint: definition.annotations.openWorldHint,
    },
  });
  if (result.issues !== undefined) {
    throw new Error("Invalid generated conventional tool definition");
  }
  return result.value;
}

function checkArgumentSize(raw: object): void {
  const bytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
  if (bytes > MAX_TOOL_ARGUMENT_BYTES) {
    throw new Error(
      `Tool arguments are ${bytes} bytes; maximum is ${MAX_TOOL_ARGUMENT_BYTES} bytes`,
    );
  }
}

function parseToolArguments(raw: unknown): ParsedToolArguments {
  if (raw === undefined) {
    return { bodyProvided: false };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Tool arguments must be an object");
  }
  checkArgumentSize(raw);
  const args = raw as Record<string, unknown>;
  const allowed = new Set([
    "instance",
    "path",
    "query",
    "headers",
    "body",
    "truncate",
    "requestApproval",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(
        `Unknown argument "${key}"${key === "method" ? "; the HTTP method is bound to this tool" : ""}`,
      );
    }
  }

  const instance = args["instance"];
  if (instance !== undefined && typeof instance !== "string") {
    throw new Error('Argument "instance" must be a string');
  }
  const truncate = args["truncate"];
  if (truncate !== undefined && typeof truncate !== "boolean") {
    throw new Error('Argument "truncate" must be a boolean');
  }
  const requestApproval = args["requestApproval"];
  if (requestApproval !== undefined && typeof requestApproval !== "boolean") {
    throw new Error('Argument "requestApproval" must be a boolean');
  }
  const path = objectArgument(args["path"], "path");
  const query = objectArgument(args["query"], "query");
  const headers = objectArgument(args["headers"], "headers");

  return {
    ...(instance === undefined ? {} : { instance }),
    ...(path === undefined ? {} : { path }),
    ...(query === undefined ? {} : { query }),
    ...(headers === undefined ? {} : { headers }),
    bodyProvided: Object.hasOwn(args, "body"),
    ...(Object.hasOwn(args, "body") ? { body: args["body"] } : {}),
    ...(truncate === undefined ? {} : { truncate }),
    ...(requestApproval === undefined ? {} : { requestApproval }),
  };
}

function invalidArtifactsReadArgument(message: string): Error {
  const error = new Error(message);
  Object.assign(error, { code: "invalid_resource_range" });
  return error;
}

function parseArtifactsReadArguments(raw: unknown): ParsedArtifactsReadArguments {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalidArtifactsReadArgument("artifacts_read arguments must be an object");
  }
  checkArgumentSize(raw);
  const args = raw as Record<string, unknown>;
  const allowed = new Set(["instance", "uri", "offset", "length"]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw invalidArtifactsReadArgument(`Unknown argument "${key}"`);
    }
  }
  const instance = args["instance"];
  if (instance !== undefined && typeof instance !== "string") {
    throw invalidArtifactsReadArgument('Argument "instance" must be a string');
  }
  const uri = args["uri"];
  if (typeof uri !== "string" || uri.length === 0) {
    throw invalidArtifactsReadArgument('Argument "uri" must be a non-empty string');
  }
  return {
    ...(instance === undefined ? {} : { instance }),
    uri,
    ...(Object.hasOwn(args, "offset") ? { offset: args["offset"] } : {}),
    ...(Object.hasOwn(args, "length") ? { length: args["length"] } : {}),
  };
}

function objectArgument(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Argument "${field}" must be an object`);
  }
  return value as Record<string, unknown>;
}

function buildToolErrorResult(
  instanceName: string | undefined,
  error: unknown,
  secrets: readonly string[],
  notices: ApprovalNotices = {},
): CallToolResult {
  const failure = executionFailurePayload(error, secrets);
  const clippedMessage =
    failure.message.length > MAX_TOOL_ERROR_CHARS
      ? `${failure.message.slice(0, MAX_TOOL_ERROR_CHARS - 1)}…`
      : failure.message;
  const payload = {
    ...(instanceName === undefined ? {} : { instance: instanceName }),
    ok: false,
    ...notices,
    error: { ...failure, message: clippedMessage },
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

interface QueueEntry {
  readonly signal: AbortSignal | undefined;
  readonly start: () => void;
  readonly fail: (error: Error) => void;
  readonly onAbort: (() => void) | undefined;
  readonly timeout: ReturnType<typeof setTimeout>;
}

class BoundedToolExecutor {
  readonly #maxConcurrent: number;
  readonly #maxQueued: number;
  readonly #waitTimeoutMs: number;
  readonly #queue: QueueEntry[] = [];
  #active = 0;

  constructor(options: {
    readonly maxConcurrent: number;
    readonly maxQueued: number;
    readonly waitTimeoutMs: number;
  }) {
    if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1) {
      throw new Error("maxConcurrentCalls must be a positive integer");
    }
    if (!Number.isInteger(options.maxQueued) || options.maxQueued < 0) {
      throw new Error("maxQueuedCalls must be a non-negative integer");
    }
    if (!Number.isFinite(options.waitTimeoutMs) || options.waitTimeoutMs < 0) {
      throw new Error("queueWaitTimeoutMs must be a finite non-negative number");
    }
    this.#maxConcurrent = options.maxConcurrent;
    this.#maxQueued = options.maxQueued;
    this.#waitTimeoutMs = options.waitTimeoutMs;
  }

  run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    if (signal?.aborted === true) {
      return Promise.reject(new Error("Tool call aborted before execution"));
    }
    if (this.#active < this.#maxConcurrent) {
      return this.#start(task);
    }
    if (this.#queue.length >= this.#maxQueued) {
      return Promise.reject(
        new Error(
          `Conventional tool queue full: ${this.#queue.length} of ${this.#maxQueued} calls are queued`,
        ),
      );
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let onAbort: (() => void) | undefined;
      let entry: QueueEntry | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        if (signal !== undefined && onAbort !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
        if (entry !== undefined) {
          const index = this.#queue.indexOf(entry);
          if (index >= 0) {
            this.#queue.splice(index, 1);
          }
        }
        reject(error);
      };
      timeout = setTimeout(() => {
        fail(new Error("Conventional tool call queue wait timed out"));
      }, this.#waitTimeoutMs);
      timeout.unref?.();
      const queuedEntry: QueueEntry = {
        signal,
        start: () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timeout);
          if (signal !== undefined && onAbort !== undefined) {
            signal.removeEventListener("abort", onAbort);
          }
          void this.#startDirect(task).then(resolve, reject);
        },
        fail,
        onAbort: undefined,
        timeout,
      };
      entry = queuedEntry;
      if (signal !== undefined) {
        onAbort = () => {
          fail(new Error("Conventional tool call aborted while queued"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.#queue.push(queuedEntry);
      if (signal?.aborted === true) {
        fail(new Error("Conventional tool call aborted while queued"));
      }
    });
  }

  #start<T>(task: () => Promise<T>): Promise<T> {
    this.#active += 1;
    return this.#finish(task);
  }

  #startDirect<T>(task: () => Promise<T>): Promise<T> {
    this.#active += 1;
    return this.#finish(task);
  }

  async #finish<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } finally {
      this.#active = Math.max(0, this.#active - 1);
      this.#drain();
    }
  }

  #drain(): void {
    while (this.#active < this.#maxConcurrent && this.#queue.length > 0) {
      const entry = this.#queue.shift();
      if (entry === undefined) {
        return;
      }
      if (entry.signal?.aborted === true) {
        entry.fail(new Error("Conventional tool call aborted while queued"));
        continue;
      }
      entry.start();
    }
  }
}
