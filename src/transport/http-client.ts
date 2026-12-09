import { type ClientRequestArgs, Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { connect as tlsConnect } from "node:tls";
import { createGunzip } from "node:zlib";
import type { ClientChannel } from "ssh2";
import { redactSecrets } from "../security/redact.js";
import type {
  HttpMethod,
  InstanceConfig,
  SafeLineClient,
  SafeLineHttpResponse,
} from "../types/contracts.js";
import { SshTunnelManager } from "./ssh-tunnel.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const RETRY_BACKOFF_MS = 50;
const KEEP_ALIVE_MSEC = 1_000;
const MAX_SOCKETS = 8;
const MAX_FREE_SOCKETS = 4;
const CONTROLLED_HEADERS = new Set([
  "x-slce-api-token",
  "authorization",
  "cookie",
  "host",
  "accept-encoding",
]);

export class SafeLineHttpError extends Error {
  public readonly status: number | undefined;
  public readonly code: string;
  public readonly instanceName: string;
  public readonly retryable: boolean;
  public readonly safeMessage: string;

  public constructor(options: {
    readonly status?: number;
    readonly code: string;
    readonly instanceName: string;
    readonly retryable: boolean;
    readonly safeMessage: string;
  }) {
    super(options.safeMessage);
    this.name = "SafeLineHttpError";
    this.status = options.status;
    this.code = options.code;
    this.instanceName = options.instanceName;
    this.retryable = options.retryable;
    this.safeMessage = options.safeMessage;
  }
}

export interface SafeLineClientOptions {
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly knownHostsPaths?: readonly string[];
  readonly defaultKeyPaths?: readonly string[];
  readonly agentSocket?: string;
  readonly ca?: string | Buffer | readonly (string | Buffer)[];
}

interface ParsedOrigin {
  readonly protocol: "http:" | "https:";
  /** Unbracketed network host (e.g. `::1`, `127.0.0.1`, `waf.example.com`). */
  readonly host: string;
  /** URL-safe authority host (IPv6 literals bracketed, e.g. `[::1]`). */
  readonly authorityHost: string;
  readonly port: number;
}

interface InternalResponse {
  readonly response: SafeLineHttpResponse;
  readonly rawBody: Buffer;
}

class ResponseTooLargeError extends Error {
  public constructor(limitBytes: number) {
    super(`SafeLine response exceeded the ${limitBytes}-byte limit.`);
    this.name = "ResponseTooLargeError";
  }
}

/** Wraps gunzip failures so they surface as non-retryable HTTP errors. */
class GzipCorruptionError extends Error {
  public constructor(cause: unknown) {
    super(`Corrupted gzip stream: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "GzipCorruptionError";
    this.cause = cause;
  }
}

class RequestTimeoutError extends Error {
  public constructor(timeoutMs: number) {
    super(`SafeLine request timed out after ${timeoutMs}ms.`);
    this.name = "RequestTimeoutError";
  }
}

export function createSafeLineClient(
  config: InstanceConfig,
  options: SafeLineClientOptions = {},
): SafeLineClient {
  return new SafeLineClientImplementation(config, options);
}

class SafeLineClientImplementation implements SafeLineClient {
  readonly #config: InstanceConfig;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #origin: ParsedOrigin;
  readonly #tunnel: SshTunnelManager | undefined;
  readonly #agent: HttpAgent | HttpsAgent | undefined;
  readonly #sockets = new Set<TLSSocket | Duplex>();
  readonly #channels = new Set<ClientChannel>();
  readonly #shutdownController = new AbortController();
  #closed = false;

  public constructor(config: InstanceConfig, options: SafeLineClientOptions) {
    this.#config = config;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.#origin = parseOrigin(config.origin);
    this.#tunnel =
      config.ssh === undefined
        ? undefined
        : new SshTunnelManager({
            ssh: config.ssh,
            ...(options.knownHostsPaths === undefined
              ? {}
              : { knownHostsPaths: options.knownHostsPaths }),
            ...(options.defaultKeyPaths === undefined
              ? {}
              : { defaultKeyPaths: options.defaultKeyPaths }),
            agentSocket: options.agentSocket ?? process.env["SSH_AUTH_SOCK"],
          });
    this.#agent = createTransportAgent(
      this.#origin,
      this.#config.insecure,
      this.#tunnel,
      this.#sockets,
      this.#channels,
      options.ca,
    );
    // Closing active sockets can make the Agent allocate a replacement for an
    // already-aborted queued request. Do not retain sockets released after close.
    this.#agent?.on("free", (socket: Duplex) => {
      if (this.#closed) socket.destroy();
    });
  }

  public async request(input: {
    readonly method: HttpMethod;
    readonly path: string;
    readonly query?: Record<
      string,
      string | number | boolean | readonly (string | number | boolean)[]
    >;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly allowRetry?: boolean;
    readonly onResponseBytes?: (deltaBytes: number) => void;
  }): Promise<SafeLineHttpResponse> {
    const { response } = await this.#executeWithRetry(input);
    return response;
  }

  public async fetchText(
    path: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly status: number;
    readonly contentType: string;
    readonly text: string;
  }> {
    const { response, rawBody } = await this.#executeWithRetry(
      signal === undefined ? { method: "GET", path } : { method: "GET", path, signal },
      true,
    );
    return {
      status: response.status,
      contentType: response.contentType,
      text: rawBody.toString("utf8"),
    };
  }

  public async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#shutdownController.abort(
      new SafeLineHttpError({
        code: "CLOSED",
        instanceName: this.#config.name,
        retryable: false,
        safeMessage: `Client for instance "${this.#config.name}" is closed.`,
      }),
    );
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    this.#sockets.clear();
    for (const channel of this.#channels) {
      channel.destroy();
    }
    this.#channels.clear();
    this.#agent?.destroy();
    if (this.#tunnel !== undefined) {
      await this.#tunnel.close();
    }
  }

  async #executeWithRetry(
    input: Parameters<SafeLineClient["request"]>[0],
    override?: boolean,
  ): Promise<InternalResponse> {
    if (this.#closed) {
      throw new SafeLineHttpError({
        code: "CLOSED",
        instanceName: this.#config.name,
        retryable: false,
        safeMessage: `Client for instance "${this.#config.name}" is closed.`,
      });
    }

    const url = buildUrl(this.#origin, input.path, input.query);
    const allowRetry = override ?? input.allowRetry === true;
    const maxRetries = allowRetry && input.method === "GET" ? 1 : 0;
    const shutdownSignal = this.#shutdownController.signal;
    const combinedSignal =
      input.signal === undefined ? shutdownSignal : AbortSignal.any([input.signal, shutdownSignal]);
    let attempt = 0;

    while (true) {
      if (this.#closed) {
        throw new SafeLineHttpError({
          code: "CLOSED",
          instanceName: this.#config.name,
          retryable: false,
          safeMessage: `Client for instance "${this.#config.name}" is closed.`,
        });
      }
      try {
        return await this.#requestOnce(url, input, combinedSignal);
      } catch (error: unknown) {
        const shouldRetry =
          !this.#closed &&
          attempt < maxRetries &&
          error instanceof SafeLineHttpError &&
          error.retryable &&
          error.code === "CONNECTION";
        if (!shouldRetry) {
          throw error;
        }
        attempt += 1;
        await delay(RETRY_BACKOFF_MS, combinedSignal, () => this.#closed, this.#config.name);
      }
    }
  }

  async #requestOnce(
    url: URL,
    input: Parameters<SafeLineClient["request"]>[0],
    requestSignal: AbortSignal,
  ): Promise<InternalResponse> {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => {
      controller.abort(requestSignal.reason ?? new Error("SafeLine request was aborted."));
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new RequestTimeoutError(this.#timeoutMs));
    }, this.#timeoutMs);
    timeout.unref();

    if (requestSignal.aborted) {
      clearTimeout(timeout);
      onExternalAbort();
    } else {
      requestSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      return await this.#performRequest(
        url,
        input,
        controller.signal,
        () => timedOut,
        () => this.#closed,
      );
    } finally {
      clearTimeout(timeout);
      requestSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  async #performRequest(
    url: URL,
    input: Parameters<SafeLineClient["request"]>[0],
    signal: AbortSignal,
    didTimeout: () => boolean,
    isClosed: () => boolean,
  ): Promise<InternalResponse> {
    const serialized = serializeBody(input.body);
    const headers = buildHeaders(this.#config, input.headers, serialized?.defaultContentType);
    if (serialized !== undefined) {
      headers.set("content-length", String(Buffer.byteLength(serialized.payload)));
    }

    const requestOptions: ClientRequestArgs = {
      protocol: this.#origin.protocol,
      hostname: this.#origin.host,
      port: this.#origin.port,
      path: `${url.pathname}${url.search}`,
      method: input.method,
      headers: Object.fromEntries(headers),
      ...(this.#agent === undefined ? {} : { agent: this.#agent }),
      signal,
    };
    const send = this.#origin.protocol === "https:" ? httpsRequest : httpRequest;

    return await new Promise<InternalResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      const chunks: Buffer[] = [];

      const rejectOnce = (error: unknown, status?: number): void => {
        if (settled) {
          return;
        }
        settled = true;
        rejectPromise(
          toClientError(this.#config, toError(error), status, didTimeout(), isClosed()),
        );
      };

      const request = send(requestOptions, (response) => {
        const status = response.statusCode ?? 0;
        const responseHeaders = response.headers;
        if (status >= 300 && status < 400) {
          response.destroy();
          request.destroy();
          rejectOnce(
            new SafeLineHttpError({
              status,
              code: "REDIRECT",
              instanceName: this.#config.name,
              retryable: false,
              safeMessage: `SafeLine rejected HTTP ${status} redirect (redirects are disabled).`,
            }),
            status,
          );
          return;
        }

        let wireBytes = 0;
        let rawBytes = 0;

        const contentEncoding = (headerValue(responseHeaders, "content-encoding") ?? "")
          .trim()
          .toLowerCase();

        if (
          contentEncoding !== "" &&
          contentEncoding !== "identity" &&
          contentEncoding !== "gzip" &&
          contentEncoding !== "x-gzip"
        ) {
          response.destroy();
          request.destroy();
          rejectOnce(
            new SafeLineHttpError({
              status,
              code: "UNSUPPORTED_ENCODING",
              instanceName: this.#config.name,
              retryable: false,
              safeMessage: `SafeLine returned unsupported Content-Encoding "${contentEncoding}".`,
            }),
            status,
          );
          return;
        }

        const gunzip =
          contentEncoding === "gzip" || contentEncoding === "x-gzip" ? createGunzip() : undefined;
        const source = gunzip ?? response;
        const isGunzip = gunzip !== undefined;

        const abortStreams = (): void => {
          response.destroy();
          gunzip?.destroy();
          request.destroy();
        };

        if (isGunzip) {
          gunzip.on("error", (error: Error) => {
            abortStreams();
            rejectOnce(new GzipCorruptionError(error), status);
          });
          response.pipe(gunzip);
          response.on("error", (error: Error) => {
            gunzip.destroy();
            abortStreams();
            rejectOnce(error, status);
          });
        } else {
          response.on("error", (error: Error) => {
            abortStreams();
            rejectOnce(error, status);
          });
        }

        response.on("data", (chunk: Buffer | string) => {
          wireBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
          if (wireBytes > this.#maxResponseBytes) {
            const limitError = new ResponseTooLargeError(this.#maxResponseBytes);
            abortStreams();
            rejectOnce(limitError, status);
          }
        });

        source.on("data", (chunk: Buffer | string) => {
          if (settled) {
            return;
          }
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          rawBytes += buffer.length;
          if (input.onResponseBytes !== undefined) {
            try {
              input.onResponseBytes(buffer.length);
            } catch (budgetError: unknown) {
              abortStreams();
              rejectOnce(budgetError, status);
              return;
            }
          }
          if (rawBytes > this.#maxResponseBytes) {
            const limitError = new ResponseTooLargeError(this.#maxResponseBytes);
            abortStreams();
            rejectOnce(limitError, status);
            return;
          }
          chunks.push(buffer);
        });

        const endStream = isGunzip ? gunzip : response;
        endStream.on("end", () => {
          if (settled) {
            return;
          }
          settled = true;
          try {
            const rawBody = Buffer.concat(chunks);
            resolvePromise({
              response: readResponse(
                status,
                responseHeaders,
                rawBody,
                this.#config,
                isGunzip ? wireBytes : rawBytes,
              ),
              rawBody,
            });
          } catch (error: unknown) {
            rejectPromise(toError(error));
          }
        });
      });

      request.on("error", (error: Error) => {
        rejectOnce(error);
      });

      if (serialized !== undefined) {
        request.end(serialized.payload);
      } else {
        request.end();
      }
    });
  }
}

/**
 * ssh2 channels are plain `Duplex` streams without the socket-shaped helpers
 * (`setKeepAlive`, `setNoDelay`, `setTimeout`, `ref`, `unref`) Node's agent
 * calls on pooled sockets. Mirror ssh2's own agent decorations so keep-alive
 * pooling works on forwarded channels.
 */
function decorateChannelForAgent(channel: Duplex): void {
  const decorated = channel as Duplex & {
    setKeepAlive?: () => unknown;
    setNoDelay?: () => unknown;
    setTimeout?: () => unknown;
    ref?: () => unknown;
    unref?: () => unknown;
  };
  decorated.setKeepAlive = () => decorated;
  decorated.setNoDelay = () => decorated;
  decorated.setTimeout = () => decorated;
  decorated.ref = () => decorated;
  decorated.unref = () => decorated;
}

class TunneledHttpAgent extends HttpAgent {
  readonly #tunnel: SshTunnelManager;
  readonly #targetHost: string;
  readonly #targetPort: number;
  readonly #sockets: Set<TLSSocket | Duplex>;
  readonly #channels: Set<ClientChannel>;

  public constructor(
    tunnel: SshTunnelManager,
    targetHost: string,
    targetPort: number,
    sockets: Set<TLSSocket | Duplex>,
    channels: Set<ClientChannel>,
  ) {
    super({
      keepAlive: true,
      keepAliveMsecs: KEEP_ALIVE_MSEC,
      maxSockets: MAX_SOCKETS,
      maxFreeSockets: MAX_FREE_SOCKETS,
      scheduling: "lifo",
    });
    this.#tunnel = tunnel;
    this.#targetHost = targetHost;
    this.#targetPort = targetPort;
    this.#sockets = sockets;
    this.#channels = channels;
  }

  public override createConnection(
    _options: ClientRequestArgs,
    callback: (error: Error | null, stream?: Duplex) => void,
  ): Duplex | undefined {
    void this.#tunnel.openChannel(this.#targetHost, this.#targetPort).then(
      (channel) => {
        this.#channels.add(channel);
        channel.once("close", () => {
          this.#channels.delete(channel);
          this.#sockets.delete(channel);
        });
        decorateChannelForAgent(channel);
        callback(null, channel);
      },
      (error: unknown) => callback(toError(error)),
    );
    return undefined;
  }
}

class TunneledHttpsAgent extends HttpsAgent {
  readonly #tunnel: SshTunnelManager;
  readonly #targetHost: string;
  readonly #targetPort: number;
  readonly #rejectUnauthorized: boolean;
  readonly #ca: string | Buffer | (string | Buffer)[] | undefined;
  readonly #sockets: Set<TLSSocket | Duplex>;
  readonly #channels: Set<ClientChannel>;

  public constructor(
    tunnel: SshTunnelManager,
    targetHost: string,
    targetPort: number,
    rejectUnauthorized: boolean,
    sockets: Set<TLSSocket | Duplex>,
    channels: Set<ClientChannel>,
    ca?: string | Buffer | readonly (string | Buffer)[],
  ) {
    const normalizedCa = toMutableCa(ca);
    super({
      keepAlive: true,
      keepAliveMsecs: KEEP_ALIVE_MSEC,
      maxSockets: MAX_SOCKETS,
      maxFreeSockets: MAX_FREE_SOCKETS,
      scheduling: "lifo",
      rejectUnauthorized,
      ...(normalizedCa === undefined ? {} : { ca: normalizedCa }),
    });
    this.#tunnel = tunnel;
    this.#targetHost = targetHost;
    this.#targetPort = targetPort;
    this.#rejectUnauthorized = rejectUnauthorized;
    this.#ca = normalizedCa;
    this.#sockets = sockets;
    this.#channels = channels;
  }

  public override createConnection(
    _options: ClientRequestArgs,
    callback: (error: Error | null, stream?: Duplex) => void,
  ): Duplex | undefined {
    // Always pass `host` so Node verifies certificate identity against literal
    // IP SANs as well as hostnames; omit SNI `servername` for literal IPs per RFC 6066.
    const servernameOption = isIP(this.#targetHost) === 0 ? { servername: this.#targetHost } : {};
    const caOption = this.#ca === undefined ? {} : { ca: this.#ca };
    void this.#tunnel.openChannel(this.#targetHost, this.#targetPort).then(
      (channel) => {
        this.#channels.add(channel);
        channel.once("close", () => {
          this.#channels.delete(channel);
          this.#sockets.delete(channel);
        });
        const socket = tlsConnect({
          socket: channel,
          host: this.#targetHost,
          ...servernameOption,
          ...caOption,
          rejectUnauthorized: this.#rejectUnauthorized,
        });
        this.#sockets.add(socket);
        socket.once("close", () => this.#sockets.delete(socket));
        callback(null, socket);
      },
      (error: unknown) => callback(toError(error)),
    );
    return undefined;
  }
}

function toMutableCa(
  ca: string | Buffer | readonly (string | Buffer)[] | undefined,
): string | Buffer | (string | Buffer)[] | undefined {
  if (ca === undefined) {
    return undefined;
  }
  if (typeof ca === "string" || Buffer.isBuffer(ca)) {
    return ca;
  }
  return [...ca];
}

function createTransportAgent(
  origin: ParsedOrigin,
  insecure: boolean,
  tunnel: SshTunnelManager | undefined,
  sockets: Set<TLSSocket | Duplex>,
  channels: Set<ClientChannel>,
  ca?: string | Buffer | readonly (string | Buffer)[],
): HttpAgent | HttpsAgent | undefined {
  if (tunnel === undefined) {
    if (origin.protocol !== "https:") {
      return new HttpAgent({
        keepAlive: true,
        keepAliveMsecs: KEEP_ALIVE_MSEC,
        maxSockets: MAX_SOCKETS,
        maxFreeSockets: MAX_FREE_SOCKETS,
        scheduling: "lifo",
      });
    }
    const normalizedCa = toMutableCa(ca);
    return new HttpsAgent({
      keepAlive: true,
      keepAliveMsecs: KEEP_ALIVE_MSEC,
      maxSockets: MAX_SOCKETS,
      maxFreeSockets: MAX_FREE_SOCKETS,
      scheduling: "lifo",
      rejectUnauthorized: !insecure,
      ...(normalizedCa === undefined ? {} : { ca: normalizedCa }),
    });
  }

  if (origin.protocol === "http:") {
    return new TunneledHttpAgent(tunnel, origin.host, origin.port, sockets, channels);
  }

  return new TunneledHttpsAgent(tunnel, origin.host, origin.port, !insecure, sockets, channels, ca);
}

function parseOrigin(origin: string): ParsedOrigin {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error("Invalid SafeLine origin.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("SafeLine origin must use HTTP or HTTPS.");
  }
  const port = url.port.length > 0 ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const authorityHost = url.hostname;
  const host =
    authorityHost.startsWith("[") && authorityHost.endsWith("]")
      ? authorityHost.slice(1, -1)
      : authorityHost;
  return { protocol: url.protocol, host, authorityHost, port };
}

function buildUrl(
  origin: ParsedOrigin,
  path: string,
  query: Parameters<SafeLineClient["request"]>[0]["query"],
): URL {
  const url = new URL(`${origin.protocol}//${origin.authorityHost}:${origin.port}`);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const queryIndex = normalizedPath.indexOf("?");
  if (queryIndex === -1) {
    url.pathname = normalizedPath;
  } else {
    url.pathname = normalizedPath.slice(0, queryIndex);
    const existingParams = new URLSearchParams(normalizedPath.slice(queryIndex + 1));
    for (const [key, value] of existingParams.entries()) {
      url.searchParams.append(key, value);
    }
  }
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url;
}

function buildHeaders(
  config: InstanceConfig,
  callerHeaders: Record<string, string> | undefined,
  defaultContentType: string | undefined,
): Headers {
  const headers = new Headers();
  if (defaultContentType !== undefined) {
    headers.set("content-type", defaultContentType);
  }
  if (callerHeaders !== undefined) {
    for (const [key, value] of Object.entries(callerHeaders)) {
      if (CONTROLLED_HEADERS.has(key.toLowerCase())) {
        continue;
      }
      headers.set(key, value);
    }
  }
  headers.set("x-slce-api-token", config.token);
  headers.set("accept-encoding", "gzip, x-gzip, identity");
  return headers;
}

function serializeBody(
  body: unknown,
): { readonly payload: string | Uint8Array; readonly defaultContentType?: string } | undefined {
  if (body === undefined) {
    return undefined;
  }
  if (typeof body === "string") {
    return { payload: body };
  }
  if (body instanceof Uint8Array) {
    return { payload: body };
  }
  return {
    payload: JSON.stringify(body),
    defaultContentType: "application/json",
  };
}

function readResponse(
  status: number,
  headers: NodeJS.Dict<string | string[]>,
  rawBody: Buffer,
  config: InstanceConfig,
  wireBytes: number,
): SafeLineHttpResponse {
  const contentType = headerValue(headers, "content-type") ?? "";
  if (status >= 300 && status < 400) {
    throw new SafeLineHttpError({
      status,
      code: "REDIRECT",
      instanceName: config.name,
      retryable: false,
      safeMessage: `SafeLine rejected HTTP ${status} redirect (redirects are disabled).`,
    });
  }
  if (status >= 400) {
    throw new SafeLineHttpError({
      status,
      code: status === 401 || status === 403 ? "AUTHORIZATION" : "HTTP",
      instanceName: config.name,
      retryable: false,
      safeMessage: `SafeLine returned HTTP ${status}.`,
    });
  }

  const data = rawBody.length === 0 ? null : parseJsonBody(rawBody, contentType);
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    const businessError = record["err"];
    if (isTruthyError(businessError)) {
      const msgText =
        typeof record["msg"] === "string" && record["msg"].length > 0 ? `: ${record["msg"]}` : "";
      const detail = redactSecrets(`${String(businessError)}${msgText}`, [config.token]);
      throw new SafeLineHttpError({
        status,
        code: "BUSINESS",
        instanceName: config.name,
        retryable: false,
        safeMessage: `SafeLine returned business error (${detail}).`,
      });
    }
  }

  return {
    status,
    headers: normalizeHeaders(headers),
    data,
    rawBytes: rawBody.length,
    wireBytes,
    contentType,
  };
}

function parseJsonBody(rawBody: Buffer, contentType: string): unknown {
  if (!contentType.includes("application/json") && !looksLikeJson(rawBody)) {
    return rawBody.toString("utf8");
  }
  try {
    return JSON.parse(rawBody.toString("utf8")) as unknown;
  } catch {
    return rawBody.toString("utf8");
  }
}

function looksLikeJson(rawBody: Buffer): boolean {
  const first = rawBody.find(
    (byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d,
  );
  return first === 0x7b || first === 0x5b;
}

function isTruthyError(value: unknown): boolean {
  if (typeof value === "string") {
    return value.length > 0;
  }
  return value !== null && value !== undefined && value !== false;
}

function normalizeHeaders(headers: NodeJS.Dict<string | string[]>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      result[key] = value;
    } else if (value !== undefined) {
      result[key] = value.join(", ");
    }
  }
  return result;
}

function headerValue(headers: NodeJS.Dict<string | string[]>, name: string): string | undefined {
  const value = headers[name];
  if (typeof value === "string") {
    return value;
  }
  if (value !== undefined) {
    return value.join(", ");
  }
  return undefined;
}

function toClientError(
  config: InstanceConfig,
  error: Error,
  status: number | undefined,
  timedOut: boolean,
  closed: boolean,
): SafeLineHttpError {
  if (error instanceof SafeLineHttpError) {
    return error;
  }
  if (closed) {
    return new SafeLineHttpError({
      ...(status === undefined ? {} : { status }),
      code: "CLOSED",
      instanceName: config.name,
      retryable: false,
      safeMessage: `Client for instance "${config.name}" is closed.`,
    });
  }
  if (error instanceof ResponseTooLargeError) {
    return new SafeLineHttpError({
      ...(status === undefined ? {} : { status }),
      code: "RESPONSE_TOO_LARGE",
      instanceName: config.name,
      retryable: false,
      safeMessage: error.message,
    });
  }
  if (error instanceof GzipCorruptionError) {
    return new SafeLineHttpError({
      ...(status === undefined ? {} : { status }),
      code: "HTTP",
      instanceName: config.name,
      retryable: false,
      safeMessage: error.message,
    });
  }
  if (timedOut || error instanceof RequestTimeoutError) {
    return new SafeLineHttpError({
      ...(status === undefined ? {} : { status }),
      code: "TIMEOUT",
      instanceName: config.name,
      retryable: false,
      safeMessage: `SafeLine request timed out.`,
    });
  }
  if (error.name === "AbortError" || error.message.toLowerCase().includes("aborted")) {
    return new SafeLineHttpError({
      ...(status === undefined ? {} : { status }),
      code: "ABORTED",
      instanceName: config.name,
      retryable: false,
      safeMessage: "SafeLine request was aborted.",
    });
  }

  const safeDetail = redactSecrets(error.message, [config.token]);
  return new SafeLineHttpError({
    ...(status === undefined ? {} : { status }),
    code: "CONNECTION",
    instanceName: config.name,
    retryable: true,
    safeMessage: `SafeLine connection failed: ${safeDetail}`,
  });
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function delay(
  milliseconds: number,
  signal: AbortSignal | undefined,
  isClosed: () => boolean,
  instanceName: string,
): Promise<void> {
  if (isClosed()) {
    throw new SafeLineHttpError({
      code: "CLOSED",
      instanceName,
      retryable: false,
      safeMessage: `Client for instance "${instanceName}" is closed.`,
    });
  }
  if (signal?.aborted === true) {
    throw new SafeLineHttpError({
      code: "ABORTED",
      instanceName,
      retryable: false,
      safeMessage: "SafeLine request was aborted.",
    });
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = (): void =>
      finish(() =>
        rejectPromise(
          isClosed()
            ? new SafeLineHttpError({
                code: "CLOSED",
                instanceName,
                retryable: false,
                safeMessage: `Client for instance "${instanceName}" is closed.`,
              })
            : new SafeLineHttpError({
                code: "ABORTED",
                instanceName,
                retryable: false,
                safeMessage: "SafeLine request was aborted.",
              }),
        ),
      );
    const timer = setTimeout(() => finish(resolvePromise), milliseconds);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
