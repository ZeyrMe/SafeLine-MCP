import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";

import {
  type ContentBlock,
  ProtocolError,
  ProtocolErrorCode,
  type Server,
} from "@modelcontextprotocol/server";

import type { InstanceManager } from "../instances/manager.js";
import {
  endCall,
  recordOutput,
  recordResource,
  startCall,
  type CallScope,
  type SessionScope,
} from "../observability/context.js";
import type { ResourceChunk, ResourceReference } from "../resources/contracts.js";
import type { ResourceSession } from "../resources/store.js";
import { redactTextDetailed, type SecretRef } from "../security/redaction-policy.js";

/** `resource_link` became normative in this revision; earlier revisions have no such content. */
const RESOURCE_LINK_MIN_REVISION = "2025-06-18";
const RESOURCE_LINK_LIMIT = 32;

type ResourceErrorCode =
  | "resource_unavailable"
  | "invalid_resource_range"
  | "resource_requires_chunked_read"
  | "aborted";

export interface ResourceErrorInfo {
  readonly code: ResourceErrorCode;
  readonly message: string;
}

interface ObservedResourceCall {
  readonly scope: CallScope;
  readonly startedAtMs: number;
}

function beginResourceCall(session: SessionScope, toolName: string): ObservedResourceCall {
  const started = startCall(session, toolName);
  return { scope: started.scope, startedAtMs: performance.now() };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorCodeText(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code.toLowerCase() : "";
}

function errorNameText(error: unknown): string {
  return error instanceof Error ? error.name.toLowerCase() : "";
}

/**
 * Maps store failures onto the fixed public vocabulary. Raw messages are never
 * reused: they can contain a resource URI or other host-private identity.
 */
export function describeResourceError(error: unknown): ResourceErrorInfo {
  if (isAbortError(error)) {
    return { code: "aborted", message: "The operation was aborted" };
  }
  const code = errorCodeText(error);
  const name = errorNameText(error);
  if (code.includes("chunk") || name.includes("chunk")) {
    return {
      code: "resource_requires_chunked_read",
      message: "Resource requires a chunked read; use artifacts_read or artifact.read",
    };
  }
  if (code.includes("range") || name.includes("range")) {
    return { code: "invalid_resource_range", message: "Invalid resource range" };
  }
  if (code.includes("unavailable") || name.includes("unavailable")) {
    return { code: "resource_unavailable", message: "Resource unavailable" };
  }
  return { code: "resource_unavailable", message: "Resource unavailable" };
}

export function createResourceSession(manager: InstanceManager): ResourceSession {
  return manager.resourceStore.createSession((instance) => manager.isResourceAuthorized(instance));
}

/**
 * Closes only this server's session (and therefore only its own published
 * scope). Probe instances are disposed through the public server lifecycle, so
 * chaining `onclose` is enough; the serveStdio wire callbacks stay untouched.
 */
export function attachResourceLifecycle(server: Server, session: ResourceSession): void {
  const previous = server.onclose;
  server.onclose = () => {
    try {
      previous?.call(server);
    } finally {
      try {
        session.close();
      } catch {
        // Closing diagnostics must never mask shutdown or a probe fallback.
      }
    }
  };
}

function negotiatedRevision(server: Server): string | undefined {
  try {
    const revision = server.getNegotiatedProtocolVersion();
    return typeof revision === "string" ? revision : undefined;
  } catch {
    return undefined;
  }
}

function revisionSupportsResourceLinks(revision: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/u.test(revision) && revision >= RESOURCE_LINK_MIN_REVISION;
}

/**
 * Resource links are emitted only when a real negotiated revision is known and
 * that revision defines `resource_link`. SDK union validation alone is not a
 * normative gate: the client accepts links even on revisions that do not
 * define them.
 */
function resourceLinksAllowed(server: Server): boolean {
  const revision = negotiatedRevision(server);
  return revision !== undefined && revisionSupportsResourceLinks(revision);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function referencesFromResult(value: unknown): readonly ResourceReference[] {
  if (!isRecord(value)) return [];
  const resources = value["resources"];
  if (!Array.isArray(resources)) return [];
  const refs: ResourceReference[] = [];
  for (const candidate of resources) {
    if (refs.length >= RESOURCE_LINK_LIMIT) break;
    if (!isRecord(candidate)) continue;
    const uri = candidate["uri"];
    const mimeType = candidate["mimeType"];
    const bytes = candidate["bytes"];
    const kind = candidate["kind"];
    if (
      typeof uri !== "string" ||
      !uri.startsWith("safeline-resource://") ||
      typeof mimeType !== "string" ||
      (kind !== "text" && kind !== "json" && kind !== "binary")
    ) {
      continue;
    }
    refs.push({
      path: typeof candidate["path"] === "string" ? candidate["path"] : "/value",
      uri,
      kind,
      mimeType,
      bytes: typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0,
      expiresAt:
        typeof candidate["expiresAt"] === "number" && Number.isFinite(candidate["expiresAt"])
          ? candidate["expiresAt"]
          : 0,
    });
  }
  return refs;
}

/** Fixed `resource_link` blocks only for published references retained in the result. */
export function resourceLinkBlocks(server: Server, structuredContent: unknown): ContentBlock[] {
  if (!resourceLinksAllowed(server)) return [];
  return referencesFromResult(structuredContent).map((reference, index) => ({
    type: "resource_link",
    uri: reference.uri,
    name: `SafeLine output resource ${String(index + 1)}`,
    mimeType: reference.mimeType,
    size: reference.bytes,
  }));
}

type NativeResourceContents =
  | { readonly uri: string; readonly mimeType?: string; readonly text: string }
  | { readonly uri: string; readonly mimeType?: string; readonly blob: string };

function nativeContents(chunk: ResourceChunk): readonly NativeResourceContents[] {
  if (chunk.kind === "binary") {
    return [{ uri: chunk.uri, mimeType: chunk.mimeType, blob: chunk.data }];
  }
  try {
    const bytes = Buffer.from(chunk.data, "base64");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return [{ uri: chunk.uri, mimeType: chunk.mimeType, text }];
  } catch {
    return [{ uri: chunk.uri, mimeType: chunk.mimeType, blob: chunk.data }];
  }
}

/**
 * `output.end` measures the logical MCP payload (resources result or protocol
 * error object), not the JSON-RPC envelope or any content invented after a
 * failure. Callers must pass exactly what the handler will deliver.
 */
function recordResourceOutput(call: ObservedResourceCall, payload: unknown): void {
  const text = JSON.stringify(payload);
  recordOutput(call.scope, {
    truncated: false,
    dropped: false,
    outputBytes: Buffer.byteLength(text, "utf8"),
    outputChars: text.length,
  });
}

function resourceUnavailable(): Error {
  const error = new Error("Resource unavailable");
  Object.defineProperty(error, "code", { value: "resource_unavailable" });
  return error;
}

/**
 * Every resource is also readable as Base64 by `artifact.read`, so a Base64
 * representation that the bridge would redact must be rejected before either
 * path can deliver it. Returning the encoded chunk unchanged is the only safe
 * outcome: a redacted value would invalidate the caller's cursor.
 */
export function assertSafeChunkData(chunk: ResourceChunk, secrets: readonly SecretRef[]): void {
  const checked = redactTextDetailed(chunk.data, "business", { secrets });
  if (checked.text !== chunk.data || checked.truncated) {
    throw resourceUnavailable();
  }
}

function finishResourceCall(
  call: ObservedResourceCall,
  outcome: "success" | "failure" | "cancelled",
): void {
  endCall(call.scope, {
    tool: "resources_read",
    outcome,
    isError: outcome !== "success",
    startedAtMs: call.startedAtMs,
  });
}

/**
 * Native resources are private and dynamic: enumeration is intentionally empty,
 * and reads accept only the base URI with no range extension. Reads larger than
 * the native whole-content limit fail with a controlled, fixed fallback error.
 */
export function installResourceHandlers(
  server: Server,
  session: ResourceSession,
  sessionScope: SessionScope,
  secrets: readonly SecretRef[] = [],
): void {
  server.registerCapabilities({ resources: { listChanged: false } });
  server.setRequestHandler("resources/list", async () => ({ resources: [] }));
  server.setRequestHandler("resources/templates/list", async () => ({
    resourceTemplates: [],
  }));
  server.setRequestHandler("resources/read", async (request, ctx) => {
    const call = beginResourceCall(sessionScope, "resources_read");
    try {
      const chunk = session.readNative(request.params.uri, ctx.mcpReq.signal, (fact) =>
        recordResource(call.scope, fact),
      );
      assertSafeChunkData(chunk, secrets);
      const contents = nativeContents(chunk);
      const result = { contents: [...contents] };
      recordResourceOutput(call, result);
      finishResourceCall(call, "success");
      return result;
    } catch (error) {
      const info = describeResourceError(error);
      const payload = {
        code: ProtocolErrorCode.InvalidParams,
        message: info.message,
        data: { code: info.code },
      };
      recordResourceOutput(call, payload);
      finishResourceCall(call, info.code === "aborted" ? "cancelled" : "failure");
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, info.message, {
        code: info.code,
      });
    }
  });
}
