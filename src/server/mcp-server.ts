import { McpServer, type Server } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CHAIN_QUERY_DESCRIPTION } from "../chains/inspector.js";
import {
  getExecuteDeclarations,
  getSearchDeclarations,
  runExecuteSandbox,
  runSearchSandbox,
  type WorkerPool,
} from "../codemode/sandbox.js";
import { executionFailurePayload } from "../execution/results.js";
import { FEEDBACK_DESCRIPTION } from "../feedback/draft.js";
import type { InstanceManager } from "../instances/manager.js";
import { recordHostDiagnostic, recordResource } from "../observability/context.js";
import { type EventTermination, readEventTermination } from "../observability/events.js";
import {
  beginCall,
  failCall,
  finishCall,
  operationWork,
  recordTextOutput,
} from "./call-lifecycle.js";
import { prepareConnection } from "./connection.js";
import {
  createConventionalMcpServer,
  type CreateConventionalMcpServerOptions,
} from "./conventional-server.js";
import { resourceLinkBlocks } from "./resources.js";

export interface CreateSafeLineMcpServerOptions extends CreateConventionalMcpServerOptions {
  readonly workerPool?: WorkerPool;
  readonly codemode?: boolean;
}

const CODE_DESCRIPTION =
  "QuickJS async function body. Write top-level await and return directly, without an async () => { ... } wrapper.";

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
    "1. Use instances() for health, permissions and operation counts. Both search and execute take { instance?, code, truncate? }. " +
      CODE_DESCRIPTION,
    "2. For common reads use execute with safeline.sites.list(), safeline.events.list(query) or safeline.rules.list(). Check await safeline.capabilities() in the same script for availability, required inputs and pagination on this instance.",
    "3. For other operations use search with safeline.find({query}) or safeline.catalog(filter), then safeline.example(method, path) or safeline.operation(method, path). In execute use safeline.query for readonly GETs or safeline.request for the raw API. Return only needed fields.",
    "4. Large permitted execute results can include a host-generated `resources` table. Recover retained bytes with `await artifact.read({ uri, offset?, length? })`; each Base64 chunk decodes independently and reads never repeat the upstream request.",
    "5. Verify the response shape and time range before reporting zero records. Missing fields and partial results leave the total uncertain. Check truncated, executionSummary and error.detail. Use text() to retain partial results before risky work. Never replay a write when outcome is unknown.",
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

function scriptTermination(error: unknown): EventTermination | undefined {
  if (typeof error !== "object" || error === null || !("kind" in error)) return;
  if (error.kind === "script" || error.kind === "timeout")
    return { kind: error.kind, source: "sandbox", stage: "script" };
  if (error.kind === "aborted") return { kind: "aborted", source: "cancellation", stage: "script" };
  return undefined;
}

export function createSafeLineMcpServer(
  manager: InstanceManager,
  options: CreateSafeLineMcpServerOptions = {},
): McpServer | Server {
  if (options.codemode === false) {
    return createConventionalMcpServer(manager, options);
  }

  const connection = prepareConnection(manager, options, "codemode");
  const server = new McpServer(connection.identity, {
    ...connection.settings,
    instructions: buildServerInstructions(manager),
    logger: {
      warn: () => {
        recordHostDiagnostic(manager.recorder, "sdk.warning", "warn");
        process.stderr.write("[safeline-mcp] SDK warning\n");
      },
    },
  });
  const host = connection.attach(server.server);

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
      host.calls.run(async () =>
        host.listInstances(ctx, (error) => buildToolErrorResult(undefined, error, manager)),
      ),
  );

  const searchDeclarations = getSearchDeclarations();
  server.registerTool(
    "search",
    {
      title: "Search SafeLine API Schema",
      description: [
        "Discover authorized operations offline with safeline.find({query}), safeline.example(method, path) and safeline.capabilities(). Read live data in execute.",
        CODE_DESCRIPTION,
        "Example: `const [op] = (await safeline.find({query:'certificate', method:'GET'})).operations; return op ? await safeline.example(op.method, op.path) : null;`",
        "Check missing and validated. For exact inputs, return (await safeline.operation(method, path))?.parameters. Verify time units and enums per instance. An integer alone gives no unit.",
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
        code: z.string().min(1).describe(CODE_DESCRIPTION),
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
      host.calls.run(async () => {
        const call = beginCall(host.session, "search", manager.getCallInstanceId(args));
        try {
          host.rejectUnexpectedInput(ctx);
          const searchContext = await manager.getSearchContext(args.instance, ctx.mcpReq.signal);
          const result = await runSearchSandbox({
            instanceName: searchContext.instanceName,
            schemaDocument: searchContext.schemaDocument,
            catalog: searchContext.catalog,
            operation: searchContext.operation,
            validateExample: searchContext.validateExample,
            code: args.code,
            ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
            signal: ctx.mcpReq.signal,
            ...(options.workerPool === undefined ? {} : { workerPool: options.workerPool }),
            secrets: manager.secrets,
          });
          recordTextOutput(call, result.text, result.structuredContent["truncated"] === true);
          finishCall(
            call,
            result.termination?.source === "cancellation"
              ? "cancelled"
              : result.isError
                ? "failure"
                : "success",
            result.isError,
            result.termination ?? scriptTermination(result.structuredContent["error"]),
          );
          return {
            isError: result.isError,
            content: [{ type: "text", text: result.text }],
            structuredContent: result.structuredContent,
          };
        } catch (error) {
          return failCall(
            call,
            ctx.mcpReq.signal.aborted ? "cancelled" : "failure",
            buildToolErrorResult(args.instance, error, manager),
          );
        }
      }),
  );

  const executeDeclarations = getExecuteDeclarations();
  server.registerTool(
    "execute",
    {
      title: "Execute SafeLine API Script",
      description: [
        "Read sites with safeline.sites.list(), events with safeline.events.list(query) and rules with safeline.rules.list(). Check safeline.capabilities() in the same call. Use safeline.query({method:'GET',path}) for other readonly reads and safeline.request for raw API calls and changes.",
        CODE_DESCRIPTION,
        "Example: `const cap = (await safeline.capabilities())['sites.list']; if (!cap.available || cap.required.length) return cap; const r = await safeline.sites.list(); return r.kind === 'collection' ? {total:r.total, received:r.items.length} : {kind:r.kind};`",
        "Only collection has items. Count received rows separately from total. Missing fields or unrecognized shapes cannot establish zero. Check start/end units (seconds vs milliseconds) for events/records. If unclear, report the time window as unverified.",
        "Verify raw paths and filters in search. Use only declared parameters. For a response body {data:{nodes,total}}, request() exposes res.data.data.nodes and res.data.data.total. Project needed fields in JS. If truncated, inspect truncationInfo.cuts.",
        "Local rejection has dispatch: 'not-dispatched'. Never replay writes with unknown outcome. runtime.sleep allows 100 waits / 15000ms total per execution.",
        "Every execute result includes `executionSummary`: requested = succeeded + failed + unknown + unsettled; notDispatched = requested - dispatched - unknownDispatch. `httpAttempts` includes transport retries independently. `termination` identifies timeout, budget, cancellation, or host failure. On a 429 use its `retry.afterSeconds` to choose an explicit bounded wait; no automatic pacing or write replay occurs.",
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
        code: z.string().min(1).describe(CODE_DESCRIPTION),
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
      host.calls.run(() =>
        host.runOperation(
          ctx,
          { name: "execute", arguments: args },
          (error) => buildToolErrorResult(args.instance, error, manager),
          async (call, channel, signal) => {
            let instance = args.instance;
            try {
              const resolvedInstance = manager.resolveInstanceName(instance);
              instance = resolvedInstance;
              const resources = {
                session: host.resourceSession,
                instance: resolvedInstance,
                signal,
                observe: (fact: Parameters<typeof recordResource>[1]) =>
                  recordResource(call.scope, fact),
                secrets: manager.secrets,
              };
              const result = await runExecuteSandbox({
                instanceName: resolvedInstance,
                chainQuery: (input, readSignal) =>
                  host.chains.query(input, readSignal, resolvedInstance),
                feedbackDraft: (input, readSignal) =>
                  host.drafts.draft(input, readSignal, resolvedInstance),
                code: args.code,
                readContext: (readSignal) => manager.getSearchContext(resolvedInstance, readSignal),
                executeRequest: (
                  request,
                  requestSignal,
                  onResponseBytes,
                  onHttpAttempt,
                  expectedReadKey,
                ) =>
                  manager.executeRequest(
                    resolvedInstance,
                    request,
                    requestSignal,
                    onResponseBytes,
                    onHttpAttempt,
                    call.scope,
                    channel,
                    expectedReadKey,
                  ),
                ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
                signal,
                approvalNotices: () => channel.notices(),
                ...(options.workerPool === undefined ? {} : { workerPool: options.workerPool }),
                secrets: manager.secrets,
                resourceRead: resources,
                ...(options.outputResources === false ? {} : { outputResources: resources }),
              });
              return operationWork(
                call,
                {
                  isError: result.isError,
                  content: [
                    { type: "text", text: result.text },
                    ...resourceLinkBlocks(server.server, result.structuredContent),
                  ],
                  structuredContent: result.structuredContent,
                },
                {
                  termination:
                    readEventTermination(result.structuredContent["termination"]) ??
                    scriptTermination(result.structuredContent["error"]),
                },
              );
            } catch (error) {
              const result = buildToolErrorResult(instance, error, manager);
              return operationWork(call, result, {
                termination: scriptTermination(result.structuredContent.error),
              });
            }
          },
        ),
      ),
  );

  return server;
}
