import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { type CallToolResult, McpServer, type Server } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CHAIN_QUERY_DESCRIPTION, ChainInspector } from "../chains/inspector.js";
import {
  getExecuteDeclarations,
  getSearchDeclarations,
  runExecuteSandbox,
  runSearchSandbox,
  type WorkerPool,
} from "../codemode/sandbox.js";
import { executionFailurePayload } from "../execution/results.js";
import { FEEDBACK_DESCRIPTION, FeedbackDrafts } from "../feedback/draft.js";
import type { InstanceManager } from "../instances/manager.js";
import {
  type CallScope,
  endCall,
  recordHostDiagnostic,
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
import { createConventionalMcpServer } from "./conventional-server.js";
import {
  attachResourceLifecycle,
  createResourceSession,
  installResourceHandlers,
  resourceLinkBlocks,
} from "./resources.js";
import { observeSession } from "./session-events.js";
import { ToolCallTracker } from "./tool-call-tracker.js";

export interface CreateSafeLineMcpServerOptions {
  readonly eventReader?: LocalEventReader;
  readonly version?: string;
  readonly workerPool?: WorkerPool;
  readonly codemode?: boolean;
  readonly maxConcurrentCalls?: number;
  readonly maxQueuedCalls?: number;
  readonly queueWaitTimeoutMs?: number;
  /** When false, final execute results are not offloaded into resources. Reads remain available. */
  readonly outputResources?: boolean;
  readonly callTracker?: ToolCallTracker;
  /** Event id of this process's `process.start`, used as the session's causal parent. */
  readonly processStartEventId?: string;
}

function buildServerInstructions(manager: InstanceManager): string {
  const instanceSummary = manager.instanceNames
    .map((name) => `${name} (${manager.getPermission(name)})`)
    .join(", ");
  const multi = manager.instanceNames.length > 1;
  const instanceRule = multi
    ? `Multiple instances configured (${instanceSummary}). Always pass "instance" to search and execute.`
    : `Single instance configured (${instanceSummary}). "instance" may be omitted or set to "${manager.instanceNames[0] ?? "default"}".`;

  return [
    "SafeLine MCP (Unofficial) exposes three tools: instances, search, and execute.",
    instanceRule,
    "1. Call instances() to inspect instance health, permission level (readonly or full), and available operation counts.",
    "2. Call search({ instance?, code, truncate? }) with an async JS function body (no network access): start with `await safeline.catalog(filter?)` to locate endpoints, then `await safeline.operation(method, path)` to inspect exact parameter/request/response schemas (or `await safeline.schema()` for full schema).",
    "3. Call execute({ instance?, code, truncate? }) with an async JS function body calling `await safeline.request({ method, path, query?, body?, headers?, requestApproval? })`. Prefer native API query filters/pagination declared in the schema, project/aggregate in JS, and return only needed fields. Use `await runtime.sleep(ms)` for bounded in-execution sampling and `await runtime.budget()` for a read-only budget snapshot; neither is a background task or cross-call scheduler.",
    "4. Large permitted execute results can include a host-generated `resources` table. Recover retained bytes with `await artifact.read({ uri, offset?, length? })`; each Base64 chunk decodes independently and reads never repeat the upstream request.",
    "5. Empty arrays/null are successful data; `truncated: true` means local output was cut. Failures include source/stage/dispatch/outcome and retry guidance. `executionSummary` retains observed sibling success, local non-dispatch, unknown results, and unsettled requests; use text() before risky work if partial results matter. Never replay a write when outcome is unknown. A caught request Error exposes sanitized `error.detail`; inspect `safeline.operation()` before correcting parameters.",
    CHAIN_QUERY_DESCRIPTION,
    "Use `await chain.list({ limit: 5 })` then `await chain.read({ callId })` inside execute for local operation evidence. Queries do not repeat API requests.",
    "Use `return await feedback.draft({ kind: 'bug' })` inside execute to prepare a local issue draft. Select the instance on execute only.",
    FEEDBACK_DESCRIPTION,
    "Readonly instances allow only audited non-mutating operations; auth/token/user/TOTP/license/private-key endpoints are denied in all modes.",
    `Approval policy: ${manager.approvalMode}. Form capability is checked for each request. required blocks every full-tier operation without confirmation. auto preserves existing permissions without explicit intent, and can continue with approvalUnavailable only when Form is known unavailable before asking. off ignores approval intent with approvalIgnored.`,
    "For an operation that warrants confirmation, set requestApproval: true inside safeline.request. This asks the user; it is never approval itself. On refusal or approval error, stop and explain the reason; never remove the field, change parameters, or quietly retry. Auto is discretionary; use required for mandatory approval.",
  ].join("\n");
}

function buildToolErrorResult(
  instanceName: string | undefined,
  error: unknown,
  manager: InstanceManager,
) {
  const failure = executionFailurePayload(error, manager.secrets);
  const payload = {
    ...(instanceName === undefined ? {} : { instance: instanceName }),
    ok: false,
    error: failure,
  };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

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
  termination?: Parameters<typeof toEventTermination>[0],
): void {
  endCall(call.scope, {
    tool: call.tool,
    outcome,
    isError,
    startedAtMs: call.startedAtMs,
    ...(termination === undefined ? {} : { termination: toEventTermination(termination) }),
  });
}

function scriptTermination(error: unknown): EventTermination | undefined {
  if (typeof error !== "object" || error === null || !("kind" in error)) return;
  if (error.kind === "script" || error.kind === "timeout")
    return { kind: error.kind, source: "sandbox", stage: "script" };
  if (error.kind === "aborted") return { kind: "aborted", source: "cancellation", stage: "script" };
  return undefined;
}

/** An error result is a real delivered output: record it before ending the call. */
function recordErrorOutput(
  call: ObservedCall,
  result: { readonly content: readonly { readonly text: string }[] },
): void {
  recordOutput(call.scope, {
    truncated: false,
    dropped: false,
    outputBytes: Buffer.byteLength(result.content[0]?.text ?? "", "utf8"),
    outputChars: result.content[0]?.text.length ?? 0,
  });
}

function failCall(
  call: ObservedCall,
  outcome: "failure" | "cancelled",
  result: { readonly content: readonly { readonly text: string }[] },
): void {
  recordErrorOutput(call, result);
  finishCall(call, outcome, true);
}

export function createSafeLineMcpServer(
  manager: InstanceManager,
  options: CreateSafeLineMcpServerOptions = {},
): McpServer | Server {
  if (options.codemode === false) {
    return createConventionalMcpServer(manager, {
      ...(options.eventReader === undefined ? {} : { eventReader: options.eventReader }),
      ...(options.version === undefined ? {} : { version: options.version }),
      ...(options.maxConcurrentCalls === undefined
        ? {}
        : { maxConcurrentCalls: options.maxConcurrentCalls }),
      ...(options.maxQueuedCalls === undefined ? {} : { maxQueuedCalls: options.maxQueuedCalls }),
      ...(options.queueWaitTimeoutMs === undefined
        ? {}
        : { queueWaitTimeoutMs: options.queueWaitTimeoutMs }),
      ...(options.outputResources === undefined
        ? {}
        : { outputResources: options.outputResources }),
      ...(options.processStartEventId === undefined
        ? {}
        : { processStartEventId: options.processStartEventId }),
      ...(options.callTracker === undefined ? {} : { callTracker: options.callTracker }),
    });
  }

  const calls = options.callTracker ?? new ToolCallTracker();
  const approvals = new ApprovalConnection({ callTracker: calls });
  const server = new McpServer(
    {
      name: "safeline-mcp",
      version: options.version ?? PACKAGE_VERSION,
    },
    {
      instructions: buildServerInstructions(manager),
      openTelemetry: false,
      inputRequired: { legacyShim: false },
      requestState: { verify: (state, ctx) => approvals.verifyState(state, ctx) },
      // Optional debug diagnostics are discarded; SDK arguments may contain untrusted data.
      logger: {
        warn: () => {
          recordHostDiagnostic(manager.recorder, "sdk.warning", "warn");
          process.stderr.write("[safeline-mcp] SDK warning\n");
        },
      },
    },
  );
  const session = observeSession(
    server.server,
    manager.recorder,
    "codemode",
    options.processStartEventId,
  );
  const chains = new ChainInspector(manager, session, options.eventReader);
  const drafts = new FeedbackDrafts(manager, session, options.eventReader);
  const resourceSession = createResourceSession(manager);
  const previousClose = server.server.onclose;
  server.server.onclose = () => {
    try {
      previousClose?.call(server.server);
    } finally {
      chains.close();
      drafts.close();
      approvals.close();
    }
  };
  attachResourceLifecycle(server.server, resourceSession);
  installResourceHandlers(server.server, resourceSession, session, manager.secretRefs);

  const allReadonly = manager.instanceNames.every(
    (name) => manager.getPermission(name) === "readonly",
  );

  server.registerTool(
    "instances",
    {
      title: "List SafeLine Instances",
      description:
        "List configured SafeLine WAF instances with connection status, permission level (readonly|full), OpenAPI doc status, available operation count, and sanitized error message. Never exposes tokens or internal host addresses.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, ctx) =>
      calls.run(async () => {
        const call = beginCall(session, "instances");
        try {
          approvals.rejectUnexpectedInput(ctx);
        } catch (error) {
          const result = buildToolErrorResult(undefined, error, manager);
          failCall(call, "failure", result);
          return result;
        }
        const statuses = manager.getStatuses();
        const structured = { instances: statuses };
        const text = JSON.stringify(structured);
        recordOutput(call.scope, {
          truncated: false,
          dropped: false,
          outputBytes: Buffer.byteLength(text, "utf8"),
          outputChars: text.length,
        });
        finishCall(call, "success", false);
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
        };
      }),
  );

  const searchDeclarations = getSearchDeclarations();
  server.registerTool(
    "search",
    {
      title: "Search SafeLine API Schema",
      description: [
        "Run JavaScript (async function body with top-level await and return) inside an isolated QuickJS WASM sandbox with NO network access to discover endpoints and inspect authorized SafeLine OpenAPI schemas.",
        "Prefer `await safeline.catalog(filter?)` for lightweight discovery, then `await safeline.operation(method, path)` for exact parameters/body/response schemas (or `await safeline.schema()` for the full schema document).",
        "Example: `const cat = await safeline.catalog({ query: 'site' }); const op = await safeline.operation('GET', '/api/open/site'); return { matches: cat.operations, parameters: op?.parameters };`",
        "Limits: 64 KiB code, 60s timeout, 64 MiB heap, structured truncation at 24,000 chars / 65,536 bytes (set truncate: false for up to 120,000 chars / 262,144 bytes).",
        "",
        searchDeclarations,
      ].join("\n"),
      inputSchema: z.object({
        instance: z
          .string()
          .optional()
          .describe(
            "Target SafeLine instance name (optional for single-instance setups, required for multi-instance).",
          ),
        code: z
          .string()
          .min(1)
          .describe("JavaScript async function body executed in QuickJS WASM sandbox."),
        truncate: z
          .boolean()
          .optional()
          .describe("Whether to apply default structured output limits (default true)."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) =>
      calls.run(async () => {
        const call = beginCall(session, "search", manager.getCallInstanceId(args));
        try {
          approvals.rejectUnexpectedInput(ctx);
          const searchContext = await manager.getSearchContext(args.instance, ctx.mcpReq.signal);
          const result = await runSearchSandbox({
            instanceName: searchContext.instanceName,
            schemaDocument: searchContext.schemaDocument,
            catalog: searchContext.catalog,
            operation: searchContext.operation,
            code: args.code,
            ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
            signal: ctx.mcpReq.signal,
            ...(options.workerPool === undefined ? {} : { workerPool: options.workerPool }),
            secrets: manager.secrets,
          });
          recordOutput(call.scope, {
            truncated: result.structuredContent["truncated"] === true,
            dropped: false,
            outputBytes: Buffer.byteLength(result.text, "utf8"),
            outputChars: result.text.length,
          });
          finishCall(
            call,
            result.termination?.source === "cancellation"
              ? "cancelled"
              : result.isError
                ? "failure"
                : "success",
            result.isError,
            result.termination ??
              scriptTermination(
                typeof result.structuredContent === "object" &&
                  result.structuredContent !== null &&
                  "error" in result.structuredContent
                  ? result.structuredContent["error"]
                  : undefined,
              ),
          );
          return {
            isError: result.isError,
            content: [{ type: "text", text: result.text }],
            structuredContent: result.structuredContent,
          };
        } catch (error) {
          const result = buildToolErrorResult(args.instance, error, manager);
          failCall(call, ctx.mcpReq.signal.aborted ? "cancelled" : "failure", result);
          return result;
        }
      }),
  );

  const executeDeclarations = getExecuteDeclarations();
  server.registerTool(
    "execute",
    {
      title: "Execute SafeLine API Script",
      description: [
        "Run JavaScript (async function body with top-level await and return) inside an isolated QuickJS WASM sandbox to query or manage a SafeLine WAF instance via `await safeline.request({ method, path, query?, body?, headers?, requestApproval? })`.",
        "Paths must be canonical SafeLine API paths verified via `search`, not arbitrary URLs. `safeline.request()` returns `{ data }`. Failures throw Error with `detail.kind/source/stage/dispatch/outcome/retry` and observed HTTP/upstream facts. Local rejection has `dispatch: 'not-dispatched'`; `outcome: 'unknown'` forbids blind write replay.",
        "Best practice: use native API filters/pagination declared in the operation schema, project/aggregate in JS to return only needed fields, and inspect `truncationInfo.cuts` if `truncated: true`. Requests beyond four run through a bounded per-execution FIFO queue. `runtime.sleep(ms)` is a host-controlled wait (non-negative integer, 0-30000; 100 calls / 15000ms total wait budget), and `runtime.budget()` reports observed remaining time, requests, response bytes, waits, request slots, and host calls without consuming an API request. Snapshots are not reservations; waits and budget checks end with this execution.",
        "Every execute result includes `executionSummary`: requested = succeeded + failed + unknown + unsettled; notDispatched = requested - dispatched - unknownDispatch. `httpAttempts` includes transport retries independently. `termination` identifies timeout, budget, cancellation, or host failure. On a 429 use its `retry.afterSeconds` to choose an explicit bounded wait; no automatic pacing or write replay occurs.",
        "Example after inspecting a matching operation: `const res = await safeline.request({ method: 'GET', path: '/api/open/site' }); await runtime.sleep(100); const again = await safeline.request({ method: 'GET', path: '/api/open/site' }); return { first: res.data, second: again.data };`. Supply only parameters declared by that operation; empty data means the upstream returned no records, not a local failure.",
        "Limits: 64 KiB code, 60s timeout, 64 MiB heap, max 50 API requests, 4 active HTTP requests with bounded FIFO queueing, 16 MiB cumulative decompressed response budget, 256 total / 64 pending host calls, structured truncation at 24,000 chars / 65,536 bytes.",
        "",
        executeDeclarations,
      ].join("\n"),
      inputSchema: z.object({
        instance: z
          .string()
          .optional()
          .describe(
            "Target SafeLine instance name (optional for single-instance setups, required for multi-instance).",
          ),
        code: z
          .string()
          .min(1)
          .describe("JavaScript async function body executed in QuickJS WASM sandbox."),
        truncate: z
          .boolean()
          .optional()
          .describe("Whether to apply structured ~24k-char output truncation (default true)."),
      }),
      annotations: {
        readOnlyHint: allReadonly,
        destructiveHint: !allReadonly,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, ctx) =>
      calls.run(async () => {
        try {
          return await approvals.run(
            server.server,
            ctx,
            { name: "execute", arguments: args },
            async (channel, signal): Promise<ApprovalWork> => {
              const call = beginCall(session, "execute", manager.getCallInstanceId(args));
              let instance = args.instance;
              let completed = false;
              const work = (result: CallToolResult): ApprovalWork => ({
                result,
                deliver: () => {
                  if (completed) return;
                  completed = true;
                  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
                  const structured: unknown = result.structuredContent;
                  recordOutput(call.scope, {
                    truncated:
                      typeof structured === "object" &&
                      structured !== null &&
                      "truncated" in structured &&
                      structured["truncated"] === true,
                    dropped: false,
                    outputBytes: Buffer.byteLength(text, "utf8"),
                    outputChars: text.length,
                  });
                  finishCall(
                    call,
                    result.isError === true ? "failure" : "success",
                    result.isError === true,
                    readEventTermination(
                      typeof structured === "object" &&
                        structured !== null &&
                        "termination" in structured
                        ? structured["termination"]
                        : undefined,
                    ) ??
                      scriptTermination(
                        typeof structured === "object" &&
                          structured !== null &&
                          "error" in structured
                          ? structured.error
                          : undefined,
                      ),
                  );
                },
                abandon: () => {
                  if (completed) return;
                  completed = true;
                  finishCall(call, "cancelled", true);
                },
              });
              try {
                const resolvedInstance = manager.resolveInstanceName(instance);
                instance = resolvedInstance;
                const resources = {
                  session: resourceSession,
                  instance: resolvedInstance,
                  signal,
                  observe: (fact: Parameters<typeof recordResource>[1]) =>
                    recordResource(call.scope, fact),
                  secrets: manager.secrets,
                };
                const result = await runExecuteSandbox({
                  instanceName: resolvedInstance,
                  chainQuery: (input, readSignal) =>
                    chains.query(input, readSignal, resolvedInstance),
                  feedbackDraft: (input, readSignal) =>
                    drafts.draft(input, readSignal, resolvedInstance),
                  code: args.code,
                  executeRequest: (request, requestSignal, onResponseBytes, onHttpAttempt) =>
                    manager.executeRequest(
                      resolvedInstance,
                      request,
                      requestSignal,
                      onResponseBytes,
                      onHttpAttempt,
                      call.scope,
                      channel,
                    ),
                  ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
                  signal,
                  approvalNotices: () => channel.notices(),
                  ...(options.workerPool === undefined ? {} : { workerPool: options.workerPool }),
                  secrets: manager.secrets,
                  resourceRead: resources,
                  ...(options.outputResources === false ? {} : { outputResources: resources }),
                });
                return work({
                  isError: result.isError,
                  content: [
                    { type: "text", text: result.text },
                    ...resourceLinkBlocks(server.server, result.structuredContent),
                  ],
                  structuredContent: result.structuredContent,
                });
              } catch (error) {
                return work(buildToolErrorResult(instance, error, manager));
              }
            },
          );
        } catch (error) {
          const result = buildToolErrorResult(args.instance, error, manager);
          if (isAbandonedApproval(error)) return result;
          const call = beginCall(session, "execute");
          failCall(call, ctx.mcpReq.signal.aborted ? "cancelled" : "failure", result);
          return result;
        }
      }),
  );

  return server;
}
