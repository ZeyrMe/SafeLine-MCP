import {
  type ClientRequest,
  type ClientRequestArgs,
  Agent as HttpAgent,
  request as httpRequest,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { connect as tlsConnect } from "node:tls";
import { createGunzip } from "node:zlib";
import type { ClientChannel } from "ssh2";
import type {
  ApiExecutionFailure,
  DispatchState,
  ExecutionOutcome,
  ExecutionSource,
  ExecutionStage,
  RetryGuidance,
  UpstreamDiagnostics,
} from "../execution/results.js";
import { redactObjectFields, redactSecrets } from "../security/redact.js";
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
const MAX_SAFE_MESSAGE_CHARS = 600;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 300;
const MAX_DIAGNOSTIC_CODE_CHARS = 80;
const MAX_DIAGNOSTIC_DETAIL_CHARS = 200;
const MAX_DIAGNOSTIC_DETAILS = 8;
const MAX_DIAGNOSTIC_REQUEST_ID_CHARS = 120;
const MAX_DIAGNOSTIC_CONTENT_TYPE_CHARS = 120;
const MAX_DIAGNOSTIC_PATH_CHARS = 1_024;
const MAX_DIAGNOSTIC_TEXT_BYTES = 4_096;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+):([^\s/@]+)@/gi;
const URL_QUERY_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/?#]+(?:\/[^\s?#]*)?)\?[^\s#]*/gi;
const SENSITIVE_SUMMARY_FIELDS = [
  "access_token",
  "api_key",
  "apikey",
  "authorization",
  "client_secret",
  "cookie",
  "password",
  "passwd",
  "private_key",
  "privatekey",
  "refresh_token",
  "secret",
  "set-cookie",
  "token",
] as const;
const NOT_DISPATCHED_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);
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
  public readonly detail: ApiExecutionFailure | undefined;

  public constructor(options: {
    readonly status?: number;
    readonly code: string;
    readonly instanceName: string;
    readonly retryable: boolean;
    readonly safeMessage: string;
    readonly detail?: ApiExecutionFailure;
  }) {
    super(options.safeMessage);
    this.name = "SafeLineHttpError";
    this.status = options.status;
    this.code = options.code;
    this.instanceName = options.instanceName;
    this.retryable = options.retryable;
    this.safeMessage = options.safeMessage;
    this.detail = options.detail;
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
  /** Percent-encoded base path from the configured origin (usually `/`). */
  readonly pathname: string;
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

class RequestCreationError extends Error {
  public constructor(cause: unknown) {
    super(
      `SafeLine request could not be created: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "RequestCreationError";
    this.cause = cause;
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
    readonly query?: Record<string, readonly string[]>;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly allowRetry?: boolean;
    readonly onResponseBytes?: (deltaBytes: number) => void;
    readonly onAttempt?: (attempt: number) => void;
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
      createClientError({
        config: this.#config,
        kind: "client-closed",
        code: "CLOSED",
        dispatch: "not-dispatched",
        outcome: "failure",
        source: "local",
        stage: "dispatch",
        retryable: false,
        retry: { later: false, replay: "safe" },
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
      throw closedClientError(this.#config, input.method, input.path);
    }

    const requestPath = buildRequestPath(this.#origin, input.path, input.query);
    const allowRetry = override ?? input.allowRetry === true;
    const maxRetries = allowRetry && input.method === "GET" ? 1 : 0;
    const shutdownSignal = this.#shutdownController.signal;
    const combinedSignal =
      input.signal === undefined ? shutdownSignal : AbortSignal.any([input.signal, shutdownSignal]);
    let retry = 0;
    let attempts = 0;

    while (true) {
      if (this.#closed) {
        throw closedClientError(this.#config, input.method, input.path);
      }
      const attemptNo = attempts + 1;
      try {
        return await this.#requestOnce(
          requestPath,
          {
            ...input,
            onAttempt: (attempt) => {
              attempts += 1;
              input.onAttempt?.(attempt);
            },
          },
          combinedSignal,
          attemptNo,
        );
      } catch (error: unknown) {
        const shouldRetry =
          !this.#closed &&
          retry < maxRetries &&
          error instanceof SafeLineHttpError &&
          error.retryable &&
          error.code === "CONNECTION" &&
          (override === true || error.detail?.dispatch === "not-dispatched");
        if (!shouldRetry) {
          throw withAttemptCount(error, attempts);
        }
        retry += 1;
        await delay(
          RETRY_BACKOFF_MS,
          combinedSignal,
          () => this.#closed,
          this.#config,
          input.method,
          input.path,
        );
      }
    }
  }

  async #requestOnce(
    requestPath: string,
    input: Parameters<SafeLineClient["request"]>[0],
    requestSignal: AbortSignal,
    attemptNo: number,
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
        requestPath,
        input,
        controller.signal,
        () => timedOut,
        () => this.#closed,
        attemptNo,
      );
    } finally {
      clearTimeout(timeout);
      requestSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  async #performRequest(
    requestPath: string,
    input: Parameters<SafeLineClient["request"]>[0],
    signal: AbortSignal,
    didTimeout: () => boolean,
    isClosed: () => boolean,
    attemptNo: number,
  ): Promise<InternalResponse> {
    let serialized: ReturnType<typeof serializeBody>;
    try {
      serialized = serializeBody(input.body);
    } catch (error: unknown) {
      const safeDetail = sanitizeDiagnosticText(
        toError(error).message,
        MAX_DIAGNOSTIC_MESSAGE_CHARS,
        this.#config.token,
      );
      throw createClientError({
        config: this.#config,
        kind: "request-serialization",
        code: "REQUEST",
        method: input.method,
        path: input.path,
        dispatch: "not-dispatched",
        outcome: "failure",
        source: "local",
        stage: "dispatch",
        retryable: false,
        retry: { later: false, replay: replayGuidance(input.method, "not-dispatched") },
        safeMessage: `SafeLine request body could not be serialized: ${safeDetail}`,
      });
    }
    const headers = buildHeaders(this.#config, input.headers, serialized?.defaultContentType);
    if (serialized !== undefined) {
      headers.set("content-length", String(Buffer.byteLength(serialized.payload)));
    }

    const requestOptions: ClientRequestArgs = {
      protocol: this.#origin.protocol,
      hostname: this.#origin.host,
      port: this.#origin.port,
      path: requestPath,
      method: input.method,
      headers: Object.fromEntries(headers),
      ...(this.#agent === undefined ? {} : { agent: this.#agent }),
      signal,
    };
    const send = this.#origin.protocol === "https:" ? httpsRequest : httpRequest;

    return await new Promise<InternalResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      let responseReceived = false;
      let requestFinished = false;
      let socketAssigned = false;
      let request: ClientRequest | undefined;
      const chunks: Buffer[] = [];
      let attemptCounted = false;
      let observedWireBytes = 0;
      let observedRawBytes = 0;
      let observedStatus: number | undefined;
      let observedEnd = false;

      const countAttempt = (): void => {
        if (attemptCounted) return;
        attemptCounted = true;
        input.observation?.onAttemptStart?.(attemptNo);
        input.onAttempt?.(attemptNo);
      };

      const observeEnd = (dispatch: DispatchState, errorKind?: string): void => {
        if (observedEnd) return;
        observedEnd = true;
        input.observation?.onAttemptEnd?.({
          attemptNo,
          dispatch,
          ...(observedStatus === undefined ? {} : { status: observedStatus }),
          ...(dispatch === "not-dispatched" ? {} : { responseBytes: observedRawBytes }),
          ...(dispatch === "not-dispatched" || observedWireBytes === 0
            ? {}
            : { wireBytes: observedWireBytes }),
          ...(errorKind === undefined ? {} : { errorKind }),
        });
      };

      const rejectOnce = (error: unknown, status?: number, contentType?: string): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (status !== undefined) {
          observedStatus = status;
        }
        const normalized = toError(error);
        const dispatch = resolveDispatchState(
          {
            responseReceived,
            requestFinished: requestFinished || request?.writableFinished === true,
            socketAssigned,
          },
          normalized,
        );
        const failure = toClientError({
          config: this.#config,
          method: input.method,
          path: input.path,
          dispatch,
          ...(status === undefined ? {} : { status }),
          ...(contentType === undefined ? {} : { contentType }),
          timedOut: didTimeout(),
          closed: isClosed(),
          error: normalized,
        });
        observeEnd(dispatch, failure.detail?.kind);
        rejectPromise(failure);
      };

      try {
        countAttempt();
        request = send(requestOptions, (response) => {
          responseReceived = true;
          const status = response.statusCode ?? 0;
          const responseHeaders = response.headers;
          const responseContentType = headerValue(responseHeaders, "content-type");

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
            request?.destroy();
            rejectOnce(
              createClientError({
                config: this.#config,
                kind: "unsupported-encoding",
                status,
                code: "UNSUPPORTED_ENCODING",
                method: input.method,
                path: input.path,
                dispatch: "dispatched",
                outcome: "unknown",
                source: "response",
                stage: "response",
                retryable: false,
                ...(responseContentType === undefined ? {} : { contentType: responseContentType }),
                retry: {
                  later: false,
                  replay: replayGuidance(input.method, "dispatched"),
                },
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
            request?.destroy();
          };

          if (isGunzip) {
            gunzip.on("error", (error: Error) => {
              abortStreams();
              rejectOnce(new GzipCorruptionError(error), status, responseContentType);
            });
            response.pipe(gunzip);
            response.on("error", (error: Error) => {
              gunzip.destroy();
              abortStreams();
              rejectOnce(error, status, responseContentType);
            });
          } else {
            response.on("error", (error: Error) => {
              abortStreams();
              rejectOnce(error, status, responseContentType);
            });
          }

          response.on("data", (chunk: Buffer | string) => {
            const delta = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
            wireBytes += delta;
            observedWireBytes = wireBytes;
            if (wireBytes > this.#maxResponseBytes) {
              const limitError = new ResponseTooLargeError(this.#maxResponseBytes);
              abortStreams();
              rejectOnce(limitError, status, responseContentType);
            }
          });

          source.on("data", (chunk: Buffer | string) => {
            if (settled) {
              return;
            }
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            rawBytes += buffer.length;
            observedRawBytes = rawBytes;
            if (input.onResponseBytes !== undefined) {
              try {
                input.onResponseBytes(buffer.length);
              } catch (budgetError: unknown) {
                abortStreams();
                rejectOnce(budgetError, status, responseContentType);
                return;
              }
            }
            if (rawBytes > this.#maxResponseBytes) {
              const limitError = new ResponseTooLargeError(this.#maxResponseBytes);
              abortStreams();
              rejectOnce(limitError, status, responseContentType);
              return;
            }
            chunks.push(buffer);
          });

          const endStream = isGunzip ? gunzip : response;
          endStream.on("end", () => {
            if (settled) {
              return;
            }
            observedStatus = status;
            try {
              const rawBody = Buffer.concat(chunks);
              const responseBody = readResponse(
                status,
                responseHeaders,
                rawBody,
                this.#config,
                isGunzip ? wireBytes : rawBytes,
                input.method,
                input.path,
              );
              settled = true;
              observeEnd("dispatched");
              resolvePromise({ response: responseBody, rawBody });
            } catch (error: unknown) {
              observedStatus = status;
              rejectOnce(error, status, responseContentType);
            }
          });
        });
      } catch (error: unknown) {
        rejectOnce(new RequestCreationError(error));
        return;
      }

      if (request === undefined) {
        rejectOnce(new RequestCreationError(new Error("SafeLine request could not be created.")));
        return;
      }

      request.on("socket", () => {
        socketAssigned = true;
      });
      request.on("finish", () => {
        requestFinished = true;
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
  const pathname = url.pathname === "" ? "/" : url.pathname;
  return { protocol: url.protocol, host, authorityHost, port, pathname };
}

function buildRequestPath(
  origin: ParsedOrigin,
  path: string,
  query: Parameters<SafeLineClient["request"]>[0]["query"],
): string {
  // Paths arrive already percent-encoded from the request guard. Assigning
  // them to `URL.pathname` would encode `%` to `%25` (double encoding), so the
  // request target is assembled manually from the pinned origin base path.
  const rawPath = path.startsWith("/") ? path : `/${path}`;
  const fragmentIndex = rawPath.indexOf("#");
  const withoutFragment = fragmentIndex === -1 ? rawPath : rawPath.slice(0, fragmentIndex);
  const queryIndex = withoutFragment.indexOf("?");
  const pathname = queryIndex === -1 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  const inheritedSearch = queryIndex === -1 ? "" : withoutFragment.slice(queryIndex + 1);
  const pairs: string[] = [];
  if (query !== undefined) {
    for (const [key, values] of Object.entries(query)) {
      const encodedKey = encodeURIComponent(key);
      for (const value of values) {
        if (value.includes("#")) {
          throw new Error("Prepared query value contains an unsafe fragment delimiter.");
        }
        pairs.push(`${encodedKey}=${value}`);
      }
    }
  }
  const search = [inheritedSearch, ...pairs].filter((part) => part.length > 0).join("&");
  const basePath = origin.pathname === "/" ? "" : origin.pathname.replace(/\/+$/, "");
  return search.length === 0 ? `${basePath}${pathname}` : `${basePath}${pathname}?${search}`;
}

function withAttemptCount(error: unknown, attempts: number): unknown {
  if (!(error instanceof SafeLineHttpError) || error.detail === undefined) {
    return error;
  }
  return new SafeLineHttpError({
    ...(error.status === undefined ? {} : { status: error.status }),
    code: error.code,
    instanceName: error.instanceName,
    retryable: error.retryable,
    safeMessage: error.safeMessage,
    detail: { ...error.detail, attempts },
  });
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
  const payload = JSON.stringify(body);
  if (payload === undefined) {
    throw new TypeError("SafeLine request body is not JSON-serializable.");
  }
  return {
    payload,
    defaultContentType: "application/json",
  };
}

function readResponse(
  status: number,
  headers: NodeJS.Dict<string | string[]>,
  rawBody: Buffer,
  config: InstanceConfig,
  wireBytes: number,
  method: HttpMethod,
  path: string,
): SafeLineHttpResponse {
  const contentType = headerValue(headers, "content-type") ?? "";
  const contentTypeFields =
    contentType.length === 0 ? {} : { contentType: safeContentType(contentType, config.token) };
  if (status < 200 || status >= 300) {
    const diagnostics = collectResponseDiagnostics(rawBody, contentType, headers, config.token);
    if (status >= 300 && status < 400) {
      throw createClientError({
        config,
        kind: "redirect",
        code: "REDIRECT",
        status,
        ...contentTypeFields,
        method,
        path,
        dispatch: "dispatched",
        outcome: replayGuidance(method, "dispatched") === "safe" ? "failure" : "unknown",
        source: "upstream",
        stage: "response",
        retryable: false,
        retry: { later: false, replay: replayGuidance(method, "dispatched") },
        safeMessage: `SafeLine rejected HTTP ${status} redirect (redirects are disabled).`,
        ...(diagnostics.upstream === undefined ? {} : { upstream: diagnostics.upstream }),
      });
    }
    const upstreamMessage = diagnostics.upstream?.message;
    const safeMessage =
      upstreamMessage === undefined
        ? `SafeLine returned HTTP ${status}.`
        : `SafeLine returned HTTP ${status}: ${upstreamMessage}.`;
    throw createClientError({
      config,
      kind: status === 429 ? "rate-limit" : status >= 500 ? "upstream-5xx" : "http-status",
      code: status === 401 || status === 403 ? "AUTHORIZATION" : "HTTP",
      status,
      ...contentTypeFields,
      method,
      path,
      dispatch: "dispatched",
      outcome: replayGuidance(method, "dispatched") === "safe" ? "failure" : "unknown",
      source: "upstream",
      stage: "response",
      retryable: false,
      retry: {
        later: statusRetryLater(status) || diagnostics.retryAfterSeconds !== undefined,
        replay: replayGuidance(method, "dispatched"),
        ...(diagnostics.retryAfterSeconds === undefined
          ? {}
          : { afterSeconds: diagnostics.retryAfterSeconds }),
      },
      safeMessage,
      ...(diagnostics.upstream === undefined ? {} : { upstream: diagnostics.upstream }),
    });
  }

  let data: unknown;
  try {
    data = parseSuccessBody(rawBody, contentType);
  } catch (error: unknown) {
    if (error instanceof DeclaredJsonParseError) {
      throw createClientError({
        config,
        kind: "response-parse",
        code: "PARSE",
        status,
        ...contentTypeFields,
        method,
        path,
        dispatch: "dispatched",
        outcome: "unknown",
        source: "response",
        stage: "parse",
        retryable: false,
        retry: { later: false, replay: replayGuidance(method, "dispatched") },
        safeMessage: "SafeLine response declared JSON but the body could not be parsed.",
      });
    }
    throw error;
  }

  if (isPlainObject(data)) {
    const businessError = businessErrorInfo(data["err"], readStringField(data, ["msg", "message"]));
    if (businessError !== undefined) {
      const safeDetail = sanitizeDiagnosticText(
        businessError.detail,
        MAX_DIAGNOSTIC_MESSAGE_CHARS,
        config.token,
      );
      const safeCode =
        businessError.code === undefined
          ? undefined
          : sanitizeDiagnosticText(businessError.code, MAX_DIAGNOSTIC_CODE_CHARS, config.token);
      const retryAfterSeconds = parseRetryAfterSeconds(headers);
      throw createClientError({
        config,
        kind: "business-error",
        code: "BUSINESS",
        status,
        ...contentTypeFields,
        method,
        path,
        dispatch: "dispatched",
        outcome: replayGuidance(method, "dispatched") === "safe" ? "failure" : "unknown",
        source: "business",
        stage: "response",
        retryable: false,
        retry: {
          later: retryAfterSeconds !== undefined,
          replay: replayGuidance(method, "dispatched"),
          ...(retryAfterSeconds === undefined ? {} : { afterSeconds: retryAfterSeconds }),
        },
        safeMessage: `SafeLine returned business error (${safeDetail}).`,
        upstream: {
          message: safeDetail,
          ...(safeCode === undefined || safeCode.length === 0 ? {} : { code: safeCode }),
        },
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

class DeclaredJsonParseError extends Error {
  public constructor() {
    super("SafeLine response declared JSON but the body could not be parsed.");
    this.name = "DeclaredJsonParseError";
  }
}

function parseSuccessBody(rawBody: Buffer, contentType: string): unknown {
  if (rawBody.length === 0) {
    return null;
  }
  if (isJsonContentType(contentType)) {
    try {
      return JSON.parse(rawBody.toString("utf8")) as unknown;
    } catch {
      throw new DeclaredJsonParseError();
    }
  }
  if (looksLikeJson(rawBody)) {
    try {
      return JSON.parse(rawBody.toString("utf8")) as unknown;
    } catch {
      return rawBody.toString("utf8");
    }
  }
  return rawBody.toString("utf8");
}

interface ExtractedJsonDiagnostics {
  readonly message?: string;
  readonly code?: string;
  readonly details?: readonly string[];
}

interface ResponseDiagnostics {
  readonly upstream?: UpstreamDiagnostics;
  readonly retryAfterSeconds?: number;
}

function collectResponseDiagnostics(
  rawBody: Buffer,
  contentType: string,
  headers: NodeJS.Dict<string | string[]>,
  token: string,
): ResponseDiagnostics {
  let message: string | undefined;
  let code: string | undefined;
  let details: readonly string[] | undefined;
  const jsonLike =
    isJsonContentType(contentType) || (contentType.trim() === "" && looksLikeJson(rawBody));

  if (rawBody.length > 0 && jsonLike) {
    try {
      const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
      const extracted = extractJsonDiagnostics(parsed);
      if (extracted !== undefined) {
        message = extracted.message;
        code = extracted.code;
        details = extracted.details;
      }
    } catch {
      // Non-2xx responses may still be reported as HTTP status plus headers.
    }
  } else if (rawBody.length > 0 && mediaTypeOf(contentType) === "text/plain") {
    message = rawBody.subarray(0, MAX_DIAGNOSTIC_TEXT_BYTES).toString("utf8");
  }

  const requestId = pickRequestId(headers);
  const upstream = sanitizeUpstreamDiagnostics(
    {
      ...(message === undefined ? {} : { message }),
      ...(code === undefined ? {} : { code }),
      ...(details === undefined ? {} : { details }),
      ...(requestId === undefined ? {} : { requestId }),
    },
    token,
  );
  const retryAfterSeconds = parseRetryAfterSeconds(headers);
  return {
    ...(upstream === undefined ? {} : { upstream }),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  };
}

function extractJsonDiagnostics(value: unknown): ExtractedJsonDiagnostics | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  let message = readStringField(value, ["msg", "message", "error"]);
  let code = readCodeField(value);
  let details = readDetailsField(value["details"]);

  for (const nested of [value["err"], value["error"]] as const) {
    if (typeof nested === "string" && nested.length > 0) {
      if (message === undefined) {
        message = nested;
      }
      if (code === undefined) {
        code = nested;
      }
      continue;
    }
    if (isPlainObject(nested)) {
      if (message === undefined) {
        message = readStringField(nested, ["msg", "message"]);
      }
      if (code === undefined) {
        code = readCodeField(nested);
      }
      if (details === undefined) {
        details = readDetailsField(nested["details"]);
      }
    }
  }

  if (message === undefined && code === undefined && details === undefined) {
    return undefined;
  }
  return {
    ...(message === undefined ? {} : { message }),
    ...(code === undefined ? {} : { code }),
    ...(details === undefined ? {} : { details }),
  };
}

function sanitizeUpstreamDiagnostics(
  upstream: UpstreamDiagnostics,
  token: string,
): UpstreamDiagnostics | undefined {
  const message =
    upstream.message === undefined
      ? undefined
      : sanitizeDiagnosticText(upstream.message, MAX_DIAGNOSTIC_MESSAGE_CHARS, token);
  const code =
    upstream.code === undefined
      ? undefined
      : sanitizeDiagnosticText(upstream.code, MAX_DIAGNOSTIC_CODE_CHARS, token);
  const requestId =
    upstream.requestId === undefined
      ? undefined
      : sanitizeDiagnosticText(upstream.requestId, MAX_DIAGNOSTIC_REQUEST_ID_CHARS, token);
  const details =
    upstream.details === undefined
      ? undefined
      : upstream.details
          .slice(0, MAX_DIAGNOSTIC_DETAILS)
          .map((detail) => sanitizeDiagnosticText(detail, MAX_DIAGNOSTIC_DETAIL_CHARS, token))
          .filter((detail) => detail.length > 0);
  if (
    isEmpty(message) &&
    isEmpty(code) &&
    isEmpty(requestId) &&
    (details === undefined || details.length === 0)
  ) {
    return undefined;
  }
  return {
    ...(isEmpty(code) ? {} : { code }),
    ...(isEmpty(message) ? {} : { message }),
    ...(details === undefined || details.length === 0 ? {} : { details }),
    ...(isEmpty(requestId) ? {} : { requestId }),
  };
}

function businessErrorInfo(
  value: unknown,
  topLevelMessage?: string,
): { readonly detail: string; readonly code?: string } | undefined {
  if (typeof value === "string") {
    if (value.length === 0) {
      return undefined;
    }
    return {
      detail: topLevelMessage === undefined ? value : `${value}: ${topLevelMessage}`,
    };
  }
  if (!isPlainObject(value)) {
    return undefined;
  }
  const message = readStringField(value, ["msg", "message"]) ?? topLevelMessage;
  const code = readCodeField(value);
  return {
    detail: message ?? safeJsonSummary(value),
    ...(code === undefined ? {} : { code }),
  };
}

function safeJsonSummary(value: unknown): string {
  try {
    const json = JSON.stringify(redactObjectFields(value, SENSITIVE_SUMMARY_FIELDS));
    return typeof json === "string" ? json : String(value);
  } catch {
    return "[unserializable error object]";
  }
}

function readStringField(
  record: Record<string, unknown>,
  names: readonly string[],
): string | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function readCodeField(record: Record<string, unknown>): string | undefined {
  const value = record["code"];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function readDetailsField(value: unknown): readonly string[] | undefined {
  if (typeof value === "string") {
    return value.length === 0 ? undefined : [value];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const details: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      continue;
    }
    details.push(item);
    if (details.length >= MAX_DIAGNOSTIC_DETAILS) {
      break;
    }
  }
  return details.length === 0 ? undefined : details;
}

function parseRetryAfterSeconds(headers: NodeJS.Dict<string | string[]>): number | undefined {
  const raw = headerValue(headers, "retry-after");
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  // HTTP-dates are intentionally omitted: clock skew makes a derived delay
  // unreliable, and only the delta-seconds form is safe to surface.
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds > MAX_RETRY_AFTER_SECONDS) {
    return undefined;
  }
  return seconds;
}

function pickRequestId(headers: NodeJS.Dict<string | string[]>): string | undefined {
  for (const name of ["x-request-id", "cf-ray"] as const) {
    const value = headerValue(headers, name);
    if (value !== undefined && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function statusRetryLater(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isJsonContentType(contentType: string): boolean {
  const mediaType = mediaTypeOf(contentType);
  return (
    mediaType === "application/json" || mediaType === "text/json" || mediaType.endsWith("+json")
  );
}

function mediaTypeOf(contentType: string): string {
  const [mediaType] = contentType.split(";");
  return (mediaType ?? "").trim().toLowerCase();
}

function safeContentType(contentType: string, token: string): string {
  return sanitizeDiagnosticText(contentType, MAX_DIAGNOSTIC_CONTENT_TYPE_CHARS, token);
}

function sanitizeDiagnosticText(text: string, maxChars: number, token: string): string {
  let result = redactSecrets(text, [token]);
  result = result.replace(URL_QUERY_PATTERN, "$1?[REDACTED]");
  result = result.replace(URL_USERINFO_PATTERN, "$1[REDACTED]@");
  result = stripControlAndBidi(result).replace(/\s+/g, " ").trim();
  return truncateText(result, maxChars);
}

function stripControlAndBidi(text: string): string {
  let result = "";
  let sliceStart = 0;
  for (let index = 0; index < text.length; index += 1) {
    const codePoint = text.charCodeAt(index);
    const isControl =
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2066 && codePoint <= 0x2069);
    if (!isControl) {
      continue;
    }
    result += `${text.slice(sliceStart, index)} `;
    sliceStart = index + 1;
  }
  return sliceStart === 0 ? text : `${result}${text.slice(sliceStart)}`;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  let result = "";
  for (const character of text) {
    if (result.length + character.length > maxChars - 1) {
      break;
    }
    result += character;
  }
  return `${result}…`;
}

function safeDiagnosticPath(path: string, token: string): string {
  let candidate = path;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).pathname;
    } catch {
      candidate = "/";
    }
  }
  const cutIndexes = [candidate.indexOf("?"), candidate.indexOf("#")].filter((index) => index >= 0);
  if (cutIndexes.length > 0) {
    candidate = candidate.slice(0, Math.min(...cutIndexes));
  }
  if (!candidate.startsWith("/")) {
    candidate = `/${candidate}`;
  }
  const safe = sanitizeDiagnosticText(candidate, MAX_DIAGNOSTIC_PATH_CHARS, token);
  return safe.length === 0 ? "/" : safe;
}

function isEmpty(value: string | undefined): value is undefined {
  return value === undefined || value.length === 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function looksLikeJson(rawBody: Buffer): boolean {
  const first = rawBody.find(
    (byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d,
  );
  return first === 0x7b || first === 0x5b;
}

interface DispatchTracker {
  readonly responseReceived: boolean;
  readonly requestFinished: boolean;
  readonly socketAssigned: boolean;
}

function resolveDispatchState(tracker: DispatchTracker, error: Error): DispatchState {
  if (tracker.responseReceived || tracker.requestFinished) {
    return "dispatched";
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string" && NOT_DISPATCHED_ERROR_CODES.has(code)) {
    return "not-dispatched";
  }
  return tracker.socketAssigned ? "unknown" : "not-dispatched";
}

function replayGuidance(method: HttpMethod, dispatch: DispatchState): RetryGuidance["replay"] {
  if (dispatch === "not-dispatched" || method === "GET") {
    return "safe";
  }
  if (dispatch === "dispatched" && (method === "POST" || method === "PATCH")) {
    return "unsafe";
  }
  return "unknown";
}

function transportOutcome(dispatch: DispatchState): ExecutionOutcome {
  return dispatch === "not-dispatched" ? "failure" : "unknown";
}

function requestStage(dispatch: DispatchState): ExecutionStage {
  return dispatch === "not-dispatched" ? "dispatch" : "request";
}

interface CreateClientErrorOptions {
  readonly config: InstanceConfig;
  readonly kind: string;
  readonly code: string;
  readonly method?: HttpMethod;
  readonly path?: string;
  readonly dispatch: DispatchState;
  readonly outcome: ExecutionOutcome;
  readonly source: ExecutionSource;
  readonly stage: ExecutionStage;
  readonly retry: RetryGuidance;
  readonly retryable: boolean;
  readonly safeMessage: string;
  readonly status?: number;
  readonly contentType?: string;
  readonly upstream?: UpstreamDiagnostics;
}

function createClientError(options: CreateClientErrorOptions): SafeLineHttpError {
  const sanitizedMessage = sanitizeDiagnosticText(
    options.safeMessage,
    MAX_SAFE_MESSAGE_CHARS,
    options.config.token,
  );
  const safeMessage = sanitizedMessage.length === 0 ? "SafeLine request failed." : sanitizedMessage;
  const upstream =
    options.upstream === undefined
      ? undefined
      : sanitizeUpstreamDiagnostics(options.upstream, options.config.token);
  const detail: ApiExecutionFailure = {
    kind: options.kind,
    source: options.source,
    stage: options.stage,
    instance: options.config.name,
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.path === undefined
      ? {}
      : { path: safeDiagnosticPath(options.path, options.config.token) }),
    dispatch: options.dispatch,
    outcome: options.outcome,
    message: safeMessage,
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.contentType === undefined
      ? {}
      : { contentType: safeContentType(options.contentType, options.config.token) }),
    ...(upstream === undefined ? {} : { upstream }),
    retry: options.retry,
  };
  return new SafeLineHttpError({
    ...(options.status === undefined ? {} : { status: options.status }),
    code: options.code,
    instanceName: options.config.name,
    retryable: options.retryable,
    safeMessage,
    detail,
  });
}

function closedClientError(
  config: InstanceConfig,
  method: HttpMethod,
  path: string,
  dispatch: DispatchState = "not-dispatched",
  status?: number,
  contentType?: string,
): SafeLineHttpError {
  return createClientError({
    config,
    kind: "client-closed",
    code: "CLOSED",
    method,
    path,
    dispatch,
    outcome: transportOutcome(dispatch),
    source: "local",
    stage: requestStage(dispatch),
    retryable: false,
    retry: { later: false, replay: replayGuidance(method, dispatch) },
    safeMessage: `Client for instance "${config.name}" is closed.`,
    ...(status === undefined ? {} : { status }),
    ...(contentType === undefined ? {} : { contentType }),
  });
}

function abortedClientError(
  config: InstanceConfig,
  method: HttpMethod,
  path: string,
  dispatch: DispatchState = "not-dispatched",
): SafeLineHttpError {
  return createClientError({
    config,
    kind: "aborted",
    code: "ABORTED",
    method,
    path,
    dispatch,
    outcome: transportOutcome(dispatch),
    source: "cancellation",
    stage: requestStage(dispatch),
    retryable: false,
    retry: { later: false, replay: replayGuidance(method, dispatch) },
    safeMessage: "SafeLine request was aborted.",
  });
}

interface ClientErrorContext {
  readonly config: InstanceConfig;
  readonly method: HttpMethod;
  readonly path: string;
  readonly dispatch: DispatchState;
  readonly status?: number;
  readonly contentType?: string;
  readonly timedOut: boolean;
  readonly closed: boolean;
  readonly error: Error;
}

function toClientError(context: ClientErrorContext): SafeLineHttpError {
  const { config, method, path, dispatch, status, contentType, timedOut, closed, error } = context;
  const contentTypeFields = contentType === undefined ? {} : { contentType };
  if (error instanceof SafeLineHttpError) {
    // A shutdown abort reason is created before the in-flight dispatch state is
    // known; rebuild CLOSED errors with the state observed by this request.
    if (closed && error.code === "CLOSED") {
      return closedClientError(config, method, path, dispatch, status, contentType);
    }
    return error;
  }
  if (closed) {
    return closedClientError(config, method, path, dispatch, status, contentType);
  }
  if (error instanceof ResponseTooLargeError) {
    return createClientError({
      config,
      kind: "response-too-large",
      code: "RESPONSE_TOO_LARGE",
      method,
      path,
      dispatch,
      outcome: transportOutcome(dispatch),
      source: "response",
      stage: "response",
      retryable: false,
      ...contentTypeFields,
      retry: { later: false, replay: replayGuidance(method, dispatch) },
      safeMessage: error.message,
      ...(status === undefined ? {} : { status }),
    });
  }
  if (error instanceof GzipCorruptionError) {
    return createClientError({
      config,
      kind: "gzip-corruption",
      code: "HTTP",
      method,
      path,
      dispatch,
      outcome: transportOutcome(dispatch),
      source: "response",
      stage: "response",
      retryable: false,
      ...contentTypeFields,
      retry: { later: false, replay: replayGuidance(method, dispatch) },
      safeMessage: error.message,
      ...(status === undefined ? {} : { status }),
    });
  }
  if (error instanceof RequestCreationError) {
    return createClientError({
      config,
      kind: "request-creation",
      code: "REQUEST",
      method,
      path,
      dispatch,
      outcome: transportOutcome(dispatch),
      source: "local",
      stage: "dispatch",
      retryable: false,
      ...contentTypeFields,
      retry: { later: false, replay: replayGuidance(method, dispatch) },
      safeMessage: error.message,
      ...(status === undefined ? {} : { status }),
    });
  }
  if (timedOut || error instanceof RequestTimeoutError) {
    return createClientError({
      config,
      kind: "timeout",
      code: "TIMEOUT",
      method,
      path,
      dispatch,
      outcome: transportOutcome(dispatch),
      source: "transport",
      stage: requestStage(dispatch),
      retryable: false,
      ...contentTypeFields,
      retry: { later: true, replay: replayGuidance(method, dispatch) },
      safeMessage: "SafeLine request timed out.",
      ...(status === undefined ? {} : { status }),
    });
  }
  if (error.name === "AbortError" || error.message.toLowerCase().includes("aborted")) {
    return createClientError({
      config,
      kind: "aborted",
      code: "ABORTED",
      method,
      path,
      dispatch,
      outcome: transportOutcome(dispatch),
      source: "cancellation",
      stage: requestStage(dispatch),
      retryable: false,
      ...contentTypeFields,
      retry: { later: false, replay: replayGuidance(method, dispatch) },
      safeMessage: "SafeLine request was aborted.",
      ...(status === undefined ? {} : { status }),
    });
  }

  const safeDetail = sanitizeDiagnosticText(
    error.message,
    MAX_DIAGNOSTIC_MESSAGE_CHARS,
    config.token,
  );
  return createClientError({
    config,
    kind: "connection",
    code: "CONNECTION",
    method,
    path,
    dispatch,
    outcome: transportOutcome(dispatch),
    source: "transport",
    stage: requestStage(dispatch),
    retryable: true,
    ...contentTypeFields,
    retry: { later: true, replay: replayGuidance(method, dispatch) },
    safeMessage: `SafeLine connection failed: ${safeDetail}`,
    ...(status === undefined ? {} : { status }),
  });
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

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function delay(
  milliseconds: number,
  signal: AbortSignal | undefined,
  isClosed: () => boolean,
  config: InstanceConfig,
  method: HttpMethod,
  path: string,
): Promise<void> {
  if (isClosed()) {
    throw closedClientError(config, method, path);
  }
  if (signal?.aborted === true) {
    throw abortedClientError(config, method, path);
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
            ? closedClientError(config, method, path)
            : abortedClientError(config, method, path),
        ),
      );
    const timer = setTimeout(() => finish(resolvePromise), milliseconds);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
