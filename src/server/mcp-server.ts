import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getExecuteDeclarations,
  getSearchDeclarations,
  runExecuteSandbox,
  runSearchSandbox,
  type WorkerPool,
} from "../codemode/sandbox.js";
import type { InstanceManager } from "../instances/manager.js";
import { formatSafeError } from "../security/redact.js";

export interface CreateSafeLineMcpServerOptions {
  readonly version?: string;
  readonly workerPool?: WorkerPool;
}

const DEFAULT_VERSION = "1.0.0";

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
    "2. Call search({ instance?, code, truncate? }) with an async JS function body calling `await safeline.schema()` (no network access) to locate authorized endpoints and schemas.",
    "3. Call execute({ instance?, code, truncate? }) with an async JS function body calling `await safeline.request({ method, path, query?, body?, headers? })` to run queries or (when permission is full) audited mutations.",
    "Readonly instances allow only audited non-mutating operations; auth/token/user/TOTP/license/private-key endpoints are denied in all modes.",
  ].join("\n");
}

function buildToolErrorResult(instanceName: string | undefined, message: string) {
  const payload = {
    ...(instanceName === undefined ? {} : { instance: instanceName }),
    ok: false,
    error: { message },
  };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

export function createSafeLineMcpServer(
  manager: InstanceManager,
  options: CreateSafeLineMcpServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: "safeline-mcp",
      version: options.version ?? DEFAULT_VERSION,
    },
    {
      instructions: buildServerInstructions(manager),
    },
  );

  const allReadonly = manager.instanceNames.every(
    (name) => manager.getPermission(name) === "readonly",
  );

  server.registerTool(
    "instances",
    {
      title: "List SafeLine Instances",
      description:
        "List configured SafeLine WAF instances with connection status, permission level (readonly|full), OpenAPI doc status, available operation count, and sanitized error message. Never exposes tokens or internal host addresses.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const statuses = manager.getStatuses();
      const structured = { instances: statuses };
      return {
        content: [{ type: "text", text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured,
      };
    },
  );

  const searchDeclarations = getSearchDeclarations();
  server.registerTool(
    "search",
    {
      title: "Search SafeLine API Schema",
      description: [
        "Run JavaScript (async function body with top-level await and return) inside an isolated QuickJS WASM sandbox with NO network access to inspect and filter the authorized SafeLine OpenAPI schema via `await safeline.schema()`.",
        "Example: `const s = await safeline.schema(); return s.operations.filter(o => o.path.includes('/site')).map(o => ({ method: o.method, path: o.path, summary: o.summary }));`",
        "Limits: 64 KiB code, 60s timeout, 64 MiB heap, structured truncation at ~24,000 chars (set truncate: false for up to 120,000 chars).",
        "",
        searchDeclarations,
      ].join("\n"),
      inputSchema: {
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
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const { instanceName, schemaDocument } = await manager.getSchemaDocument(
          args.instance,
          extra.signal,
        );
        const result = await runSearchSandbox({
          instanceName,
          schemaDocument,
          code: args.code,
          ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
          ...(extra.signal === undefined ? {} : { signal: extra.signal }),
          ...(options.workerPool === undefined ? {} : { workerPool: options.workerPool }),
          secrets: manager.secrets,
        });
        return {
          isError: result.isError,
          content: [{ type: "text", text: result.text }],
          structuredContent: result.structuredContent,
        };
      } catch (error) {
        return buildToolErrorResult(args.instance, formatSafeError(error, manager.secrets));
      }
    },
  );

  const executeDeclarations = getExecuteDeclarations();
  server.registerTool(
    "execute",
    {
      title: "Execute SafeLine API Script",
      description: [
        "Run JavaScript (async function body with top-level await and return) inside an isolated QuickJS WASM sandbox to query or manage a SafeLine WAF instance via `await safeline.request({ method, path, query?, body?, headers? })`.",
        "Paths must be canonical SafeLine API paths (e.g. `/api/open/events`), not arbitrary URLs. Readonly instances allow only audited readonly endpoints; full instances also allow audited write endpoints.",
        "Example: `const res = await safeline.request({ method: 'GET', path: '/api/open/events', query: { page: 1, page_size: 20 } }); return res.data;`",
        "Limits: 64 KiB code, 60s timeout, 64 MiB heap, max 50 API requests and 4 concurrent requests per call, structured truncation at ~24,000 chars.",
        "",
        executeDeclarations,
      ].join("\n"),
      inputSchema: {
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
      },
      annotations: {
        readOnlyHint: allReadonly,
        destructiveHint: !allReadonly,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      let resolvedInstance: string;
      try {
        resolvedInstance = manager.resolveInstanceName(args.instance);
      } catch (error) {
        return buildToolErrorResult(args.instance, formatSafeError(error, manager.secrets));
      }

      try {
        const result = await runExecuteSandbox({
          instanceName: resolvedInstance,
          code: args.code,
          executeRequest: (request, signal) =>
            manager.executeRequest(resolvedInstance, request, signal),
          ...(args.truncate === undefined ? {} : { truncate: args.truncate }),
          ...(extra.signal === undefined ? {} : { signal: extra.signal }),
          ...(options.workerPool === undefined ? {} : { workerPool: options.workerPool }),
          secrets: manager.secrets,
        });
        return {
          isError: result.isError,
          content: [{ type: "text", text: result.text }],
          structuredContent: result.structuredContent,
        };
      } catch (error) {
        return buildToolErrorResult(resolvedInstance, formatSafeError(error, manager.secrets));
      }
    },
  );

  return server;
}
