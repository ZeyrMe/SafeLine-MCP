import { redactSecrets } from "../security/redact.js";
import type { HttpMethod } from "../types/contracts.js";

export type ExecutionSource =
  | "local"
  | "instance"
  | "transport"
  | "upstream"
  | "business"
  | "response"
  | "budget"
  | "sandbox"
  | "cancellation";

export type ExecutionStage =
  | "selection"
  | "validation"
  | "authorization"
  | "dispatch"
  | "request"
  | "response"
  | "parse"
  | "budget"
  | "script";

export type DispatchState = "not-dispatched" | "dispatched" | "unknown";
export type ExecutionOutcome = "failure" | "unknown";

export interface RetryGuidance {
  readonly later: boolean;
  readonly replay: "safe" | "unsafe" | "unknown";
  readonly afterSeconds?: number;
}

export interface UpstreamDiagnostics {
  readonly code?: string;
  readonly message?: string;
  readonly details?: readonly string[];
  readonly requestId?: string;
}

export interface ApiExecutionFailure {
  readonly kind: string;
  readonly source: ExecutionSource;
  readonly stage: ExecutionStage;
  readonly instance?: string;
  readonly method?: HttpMethod;
  readonly path?: string;
  readonly dispatch: DispatchState;
  readonly outcome: ExecutionOutcome;
  readonly message: string;
  readonly status?: number;
  readonly contentType?: string;
  readonly upstream?: UpstreamDiagnostics;
  readonly retry: RetryGuidance;
  readonly attempts?: number;
}

export class ApiExecutionError extends Error {
  override readonly name = "ApiExecutionError";
  readonly detail: ApiExecutionFailure;

  constructor(detail: ApiExecutionFailure) {
    super(detail.message);
    this.detail = detail;
  }
}

export function localExecutionError(
  kind: string,
  message: string,
  options: {
    readonly source?: ExecutionSource;
    readonly stage?: ExecutionStage;
    readonly instance?: string;
    readonly method?: HttpMethod;
    readonly path?: string;
    readonly dispatch?: DispatchState;
    readonly outcome?: ExecutionOutcome;
  } = {},
): ApiExecutionError {
  return new ApiExecutionError({
    kind,
    source: options.source ?? "local",
    stage: options.stage ?? "validation",
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.path === undefined ? {} : { path: options.path }),
    dispatch: options.dispatch ?? "not-dispatched",
    outcome: options.outcome ?? "failure",
    message,
    retry: { later: false, replay: "safe" },
  });
}

export function asApiExecutionError(
  error: unknown,
  options: {
    readonly secrets?: readonly string[];
    readonly instance?: string;
    readonly method?: HttpMethod;
    readonly path?: string;
    readonly source?: ExecutionSource;
    readonly stage?: ExecutionStage;
    readonly dispatch?: DispatchState;
    readonly outcome?: ExecutionOutcome;
  } = {},
): ApiExecutionError {
  if (isApiExecutionError(error)) return error;
  if (isTransportError(error)) {
    return new ApiExecutionError({
      ...error.detail,
      ...(options.instance === undefined ? {} : { instance: options.instance }),
      ...(options.method === undefined ? {} : { method: options.method }),
      ...(options.path === undefined ? {} : { path: options.path }),
    });
  }
  return new ApiExecutionError({
    kind: errorCode(error),
    source: options.source ?? "local",
    stage: options.stage ?? "validation",
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.path === undefined ? {} : { path: options.path }),
    dispatch: options.dispatch ?? "not-dispatched",
    outcome: options.outcome ?? "failure",
    message: sanitizeExecutionText(errorMessage(error), options.secrets),
    retry: { later: false, replay: "safe" },
  });
}

function executionKind(code: string): string {
  return code
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

export function executionFailurePayload(
  error: unknown,
  secrets?: readonly string[],
): { readonly kind: string; readonly message: string; readonly detail: ApiExecutionFailure } {
  const detail = sanitizeExecutionFailure(
    asApiExecutionError(error, secrets === undefined ? {} : { secrets }).detail,
    secrets,
  );
  return { kind: detail.kind, message: detail.message, detail };
}

function sanitizeExecutionFailure(
  detail: ApiExecutionFailure,
  secrets?: readonly string[],
): ApiExecutionFailure {
  return {
    ...detail,
    ...(detail.instance === undefined
      ? {}
      : { instance: sanitizeExecutionText(detail.instance, secrets, 128) }),
    ...(detail.path === undefined
      ? {}
      : { path: sanitizeExecutionText(detail.path.split(/[?#]/, 1)[0] ?? "/", secrets, 1_024) }),
    ...(detail.contentType === undefined
      ? {}
      : { contentType: sanitizeExecutionText(detail.contentType, secrets, 120) }),
    message: sanitizeExecutionText(detail.message, secrets),
    ...(detail.upstream === undefined
      ? {}
      : {
          upstream: {
            ...(detail.upstream.code === undefined
              ? {}
              : { code: sanitizeExecutionText(detail.upstream.code, secrets, 128) }),
            ...(detail.upstream.message === undefined
              ? {}
              : { message: sanitizeExecutionText(detail.upstream.message, secrets) }),
            ...(detail.upstream.details === undefined
              ? {}
              : {
                  details: detail.upstream.details
                    .slice(0, 8)
                    .map((entry) => sanitizeExecutionText(entry, secrets, 256)),
                }),
            ...(detail.upstream.requestId === undefined
              ? {}
              : { requestId: sanitizeExecutionText(detail.upstream.requestId, secrets, 128) }),
          },
        }),
  };
}

function sanitizeExecutionText(
  text: string,
  secrets?: readonly string[],
  maxChars = 1_000,
): string {
  const singleLine = stripControlAndBidi(redactSecrets(text, secrets)).trim();
  return singleLine.length <= maxChars ? singleLine : `${singleLine.slice(0, maxChars - 1)}…`;
}

function stripControlAndBidi(text: string): string {
  let result = "";
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    result +=
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2066 && codePoint <= 0x2069)
        ? " "
        : character;
  }
  return result;
}

function isTransportError(
  error: unknown,
): error is { readonly detail: ApiExecutionFailure; readonly message: string } {
  if (!(error instanceof Error) || error.name !== "SafeLineHttpError" || !("detail" in error)) {
    return false;
  }
  const detail = (error as { readonly detail: unknown }).detail;
  if (typeof detail !== "object" || detail === null) return false;
  const candidate = detail as Partial<ApiExecutionFailure>;
  return (
    typeof candidate.kind === "string" &&
    typeof candidate.source === "string" &&
    typeof candidate.stage === "string" &&
    typeof candidate.message === "string" &&
    (candidate.dispatch === "not-dispatched" ||
      candidate.dispatch === "dispatched" ||
      candidate.dispatch === "unknown") &&
    (candidate.outcome === "failure" || candidate.outcome === "unknown") &&
    typeof candidate.retry === "object" &&
    candidate.retry !== null
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { readonly message: unknown }).message === "string"
  ) {
    return (error as { readonly message: string }).message;
  }
  return "Execution failed without a textual reason";
}

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return "execution_failed";
  }
  const code = (error as { readonly code: unknown }).code;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(code)
    ? executionKind(code)
    : "execution_failed";
}

export function isApiExecutionError(error: unknown): error is ApiExecutionError {
  return error instanceof ApiExecutionError;
}
