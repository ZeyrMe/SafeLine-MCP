import type { SafeLineClient } from "../types/contracts.js";

export interface DiscoveredSwaggerDocument {
  readonly sourcePath: string;
  readonly document: Record<string, unknown>;
}

const DEFAULT_SWAGGER_DOCUMENT_PATH = "/swagger/doc.json";
const DEFAULT_SWAGGER_INDEX_PATH = "/swagger/index.html";

export async function discoverSwaggerDocument(
  client: SafeLineClient,
  instanceOrigin: string,
  explicitSwaggerUrl?: string,
  signal?: AbortSignal,
): Promise<DiscoveredSwaggerDocument> {
  if (explicitSwaggerUrl !== undefined) {
    const explicitPath = resolveSameOriginPath(explicitSwaggerUrl, "/", instanceOrigin);
    if (explicitPath === null) {
      throw new Error("Explicit Swagger URL is not a same-origin URL");
    }
    return await fetchValidatedDocument(client, explicitPath, signal);
  }

  let canonicalError: unknown;
  try {
    return await fetchValidatedDocument(client, DEFAULT_SWAGGER_DOCUMENT_PATH, signal);
  } catch (error) {
    signal?.throwIfAborted();
    // The canonical document is optional; continue with Swagger UI discovery.
    canonicalError = error;
  }

  const indexHtml = await fetchTextIfOk(client, DEFAULT_SWAGGER_INDEX_PATH, signal);
  if (indexHtml === null) {
    return await fetchFallbackDocument(client, signal, canonicalError);
  }

  for (const candidate of extractSwaggerSpecPaths(
    indexHtml,
    DEFAULT_SWAGGER_INDEX_PATH,
    instanceOrigin,
  )) {
    try {
      return await fetchValidatedDocument(client, candidate, signal);
    } catch {
      signal?.throwIfAborted();
      // Non-spec url: candidates (HTML pages, wrong documents) are skipped.
    }
  }

  for (const initializerPath of extractInitializerPaths(
    indexHtml,
    DEFAULT_SWAGGER_INDEX_PATH,
    instanceOrigin,
  )) {
    const initializer = await fetchTextIfOk(client, initializerPath, signal);
    if (initializer === null) {
      continue;
    }
    for (const candidate of extractSwaggerSpecPaths(initializer, initializerPath, instanceOrigin)) {
      try {
        return await fetchValidatedDocument(client, candidate, signal);
      } catch {
        signal?.throwIfAborted();
        // Try the next candidate before falling back further.
      }
    }
  }

  return await fetchFallbackDocument(client, signal, canonicalError);
}

const FALLBACK_DOCUMENT_PATHS: readonly string[] = ["/openapi.json", "/v3/api-docs"];

async function fetchFallbackDocument(
  client: SafeLineClient,
  signal: AbortSignal | undefined,
  canonicalError: unknown,
): Promise<DiscoveredSwaggerDocument> {
  for (const path of FALLBACK_DOCUMENT_PATHS) {
    try {
      return await fetchValidatedDocument(client, path, signal);
    } catch {
      signal?.throwIfAborted();
      // Continue to the next safe same-origin fallback.
    }
  }
  throw discoveryError(canonicalError);
}

export function extractSwaggerSpecPathFromHtml(
  html: string,
  basePath: string,
  instanceOrigin: string,
): string | null {
  const paths = extractSwaggerSpecPaths(html, basePath, instanceOrigin);
  return paths.length > 0 ? (paths[0] ?? null) : null;
}

function extractSwaggerSpecPaths(
  html: string,
  basePath: string,
  instanceOrigin: string,
): readonly string[] {
  const paths: string[] = [];
  for (const candidate of extractUrlCandidates(html)) {
    const specPath = resolveSameOriginPath(candidate, toDirectoryPath(basePath), instanceOrigin);
    if (specPath !== null && !paths.includes(specPath)) {
      paths.push(specPath);
    }
  }
  return paths;
}

function extractInitializerPaths(
  html: string,
  basePath: string,
  instanceOrigin: string,
): readonly string[] {
  const paths: string[] = [];
  const scriptPattern = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
  for (const match of html.matchAll(scriptPattern)) {
    const source = match[1] ?? match[2] ?? match[3];
    if (source === undefined) {
      continue;
    }
    const basename = source.split(/[?#]/, 1)[0]?.split("/").at(-1)?.toLowerCase();
    if (basename !== "swagger-initializer.js") {
      continue;
    }
    const resolved = resolveSameOriginPath(source, toDirectoryPath(basePath), instanceOrigin);
    if (resolved !== null) {
      paths.push(resolved);
    }
  }
  return paths;
}

function extractUrlCandidates(source: string): readonly string[] {
  const candidates: string[] = [];
  const urlPattern = /\burl\s*:\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`)/gi;
  for (const match of source.matchAll(urlPattern)) {
    const candidate = match[1] ?? match[2] ?? match[3];
    if (candidate !== undefined && candidate.trim() !== "") {
      candidates.push(candidate);
    }
  }
  return candidates;
}

function toDirectoryPath(basePath: string): string {
  let path = basePath.trim();
  if (path === "") {
    return "/";
  }

  try {
    const parsed = new URL(path);
    path = parsed.pathname;
  } catch {
    // Not an absolute URL; treat it as a path.
  }

  if (!path.startsWith("/")) {
    path = `/${path}`;
  }
  if (path.endsWith("/")) {
    return path;
  }

  const lastSegment = path.split("/").at(-1) ?? "";
  if (lastSegment.includes(".")) {
    path = path.slice(0, -lastSegment.length);
  }
  return path.endsWith("/") ? path : `${path}/`;
}

function resolveSameOriginPath(
  candidate: string,
  basePath: string,
  instanceOrigin: string,
): string | null {
  const trimmed = candidate.trim();
  if (
    trimmed === "" ||
    trimmed.startsWith("#") ||
    /^(?:javascript|data|mailto|blob|file):/i.test(trimmed)
  ) {
    return null;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(instanceOrigin);
  } catch {
    return null;
  }
  if (originUrl.protocol !== "https:" && originUrl.protocol !== "http:") {
    return null;
  }

  let resolved: URL;
  try {
    resolved =
      /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")
        ? new URL(trimmed, originUrl)
        : new URL(trimmed, new URL(toDirectoryPath(basePath), originUrl));
  } catch {
    return null;
  }

  if (
    resolved.origin !== originUrl.origin ||
    (resolved.protocol !== "https:" && resolved.protocol !== "http:")
  ) {
    return null;
  }

  return `${resolved.pathname}${resolved.search}`;
}

async function fetchTextIfOk(
  client: SafeLineClient,
  path: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  signal?.throwIfAborted();
  try {
    const response = await client.fetchText(path, signal);
    signal?.throwIfAborted();
    if (response.status < 200 || response.status >= 300) {
      return null;
    }
    return response.text;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function fetchValidatedDocument(
  client: SafeLineClient,
  path: string,
  signal: AbortSignal | undefined,
): Promise<DiscoveredSwaggerDocument> {
  signal?.throwIfAborted();
  const response = await client.fetchText(path, signal);
  signal?.throwIfAborted();
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Failed to fetch Swagger document from ${path} (HTTP ${response.status})`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw new Error(`Swagger document at ${path} is not valid JSON`);
  }

  if (!isValidSwaggerDocument(parsed)) {
    throw new Error(`Swagger document at ${path} is not a supported Swagger/OpenAPI document`);
  }

  return { sourcePath: path, document: parsed };
}

function isValidSwaggerDocument(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    return false;
  }
  if (!isPlainObject(value["paths"])) {
    return false;
  }

  const swagger = value["swagger"];
  const openapi = value["openapi"];
  return swagger === "2.0" || (typeof openapi === "string" && /^3\.\d+/.test(openapi));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function discoveryError(cause: unknown): Error {
  const detail = cause instanceof Error ? `: ${cause.message}` : "";
  return new Error(`Unable to discover a Swagger or OpenAPI document${detail}`, { cause });
}
