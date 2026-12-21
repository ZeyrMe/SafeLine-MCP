import type { ApprovalMode } from "../approval/policy-types.js";

export type PermissionLevel = "readonly" | "full";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export type LogMode = "memory" | "file" | "off";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogConfig {
  readonly mode: LogMode;
  readonly level: LogLevel;
  /** Absolute directory for `--log=file`; undefined in memory/off modes. */
  readonly directory?: string;
}

type WhitelistTier = "readonly" | "full" | "denied";

export type JsonSchema = Record<string, unknown> | boolean;

export interface SshConfig {
  readonly username: string;
  readonly host: string;
  readonly port: number;
  readonly keyPath?: string;
  readonly fingerprint?: string;
}

export interface InstanceConfig {
  readonly name: string;
  readonly url: string;
  readonly origin: string;
  readonly tokenEnv: string;
  readonly token: string;
  readonly permission: PermissionLevel;
  readonly ssh?: SshConfig;
  readonly insecure: boolean;
  readonly swaggerUrl?: string;
}

export interface CliConfig {
  readonly instances: readonly InstanceConfig[];
  readonly codemode: boolean;
  readonly approval: ApprovalMode;
  readonly warnings: readonly string[];
  readonly log: LogConfig;
}

export interface WhitelistEntry {
  readonly method: HttpMethod;
  readonly path: string;
  readonly tier: WhitelistTier;
  readonly category: string;
  readonly reason: string;
  readonly redactResponseFields?: readonly string[];
  readonly notes?: string;
}

export interface NormalizedParameter {
  readonly name: string;
  readonly in: "path" | "query" | "header";
  readonly required: boolean;
  readonly description?: string;
  readonly deprecated?: boolean;
  readonly example?: unknown;
  readonly examples?: Readonly<Record<string, unknown>>;
  readonly style?: string;
  readonly explode?: boolean;
  readonly allowReserved?: boolean;
  readonly parameterMediaType?: string;
  readonly schema: JsonSchema;
}

export interface NormalizedMediaType {
  readonly contentType: string;
  readonly schema?: JsonSchema;
  readonly example?: unknown;
  readonly examples?: Readonly<Record<string, unknown>>;
}

export interface NormalizedResponse {
  readonly status: string;
  readonly description?: string;
  readonly content: readonly NormalizedMediaType[];
  readonly headers: Readonly<Record<string, JsonSchema>>;
}

export interface NormalizedOperation {
  readonly method: HttpMethod;
  readonly path: string;
  readonly operationKey: string;
  readonly operationId?: string;
  readonly deprecated?: boolean;
  readonly summary?: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly parameters: readonly NormalizedParameter[];
  readonly requestBodySchema?: JsonSchema;
  readonly requestBodyRequired: boolean;
  readonly contentType?: string;
  readonly contentTypes?: readonly string[];
  readonly responseSchema?: JsonSchema;
  readonly requestContent?: readonly NormalizedMediaType[];
  readonly responses?: readonly NormalizedResponse[];
  readonly tier: "readonly" | "full";
  readonly category: string;
  readonly redactResponseFields?: readonly string[];
}

export interface OpenApiIndex {
  readonly title?: string;
  readonly version?: string;
  readonly basePath: string;
  readonly totalDiscovered: number;
  readonly skippedOperations?: number;
  readonly warnings?: readonly string[];
  readonly operations: readonly NormalizedOperation[];
  readonly byKey: ReadonlyMap<string, NormalizedOperation>;
}

export interface ApiCatalogEntry {
  readonly method: HttpMethod;
  readonly path: string;
  readonly summary?: string;
  readonly category: string;
  readonly tags: readonly string[];
  readonly tier: "readonly" | "full";
  readonly deprecated?: boolean;
}

export interface ApiCatalogFilter {
  readonly query?: string;
  readonly path?: string;
  readonly category?: string;
  readonly tag?: string;
  readonly method?: string;
  readonly tier?: "readonly" | "full";
  readonly offset?: number;
  readonly limit?: number;
}

export interface ApiCatalog {
  readonly instance: string;
  readonly permission: PermissionLevel;
  readonly totalOperations: number;
  readonly matchedOperations: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly operations: readonly ApiCatalogEntry[];
}

export interface ApiOperation {
  readonly method: HttpMethod;
  readonly path: string;
  readonly operationId?: string;
  readonly deprecated?: boolean;
  readonly summary?: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly category: string;
  readonly tier: "readonly" | "full";
  readonly parameters: readonly NormalizedParameter[];
  readonly requestBodySchema?: JsonSchema;
  readonly requestBodyRequired: boolean;
  readonly contentType?: string;
  readonly contentTypes?: readonly string[];
  readonly responseSchema?: JsonSchema;
  readonly requestContent?: readonly NormalizedMediaType[];
  readonly responses?: readonly NormalizedResponse[];
}

export interface SanitizedSchemaDocument {
  readonly instance: string;
  readonly permission: PermissionLevel;
  readonly totalOperations: number;
  readonly operations: readonly ApiOperation[];
}

export interface InstanceOperationSnapshot {
  readonly name: string;
  readonly permission: PermissionLevel;
  readonly status: InstanceConnectionState;
  readonly docsStatus: "loaded" | "pending" | "error";
  readonly operations: readonly ApiOperation[] | undefined;
}

export type TruncationCut =
  | {
      readonly path: string;
      readonly kind: "array";
      readonly originalCount: number;
      readonly retainedCount: number;
    }
  | {
      readonly path: string;
      readonly kind: "string";
      readonly originalChars: number;
      readonly retainedChars: number;
    }
  | {
      readonly path: string;
      readonly kind: "object";
      readonly originalKeys: number;
      readonly retainedKeys: number;
      readonly omittedKeys?: readonly string[];
    };

export interface TruncationInfo {
  readonly originalChars: number;
  readonly finalChars: number;
  readonly originalBytes: number;
  readonly finalBytes: number;
  readonly reason: string;
  readonly cuts: readonly TruncationCut[];
  readonly cutsTruncated?: boolean;
}

export interface SafeLineHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly data: unknown;
  readonly wireBytes?: number;
  readonly rawBytes: number;
  readonly contentType: string;
}

/**
 * Per-attempt transport facts. `onAttemptStart` fires exactly once per real HTTP
 * attempt, immediately before the request object is created. `onAttemptEnd` fires
 * at most once per started attempt with only what the transport observed:
 * `dispatched` means response bytes or the request `finish` event were seen; it
 * never proves upstream receipt or execution.
 */
interface AttemptObservation {
  readonly onAttemptStart?: (attemptNo: number) => void;
  readonly onAttemptEnd?: (facts: {
    readonly attemptNo: number;
    readonly dispatch: "not-dispatched" | "dispatched" | "unknown";
    readonly status?: number;
    readonly responseBytes?: number;
    readonly wireBytes?: number;
    readonly errorKind?: string;
  }) => void;
}

export interface SafeLineClient {
  request(input: {
    readonly method: HttpMethod;
    readonly path: string;
    readonly query?: Record<string, readonly string[]>;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly allowRetry?: boolean;
    readonly onResponseBytes?: (deltaBytes: number) => void;
    readonly onAttempt?: (attempt: number) => void;
    readonly observation?: AttemptObservation;
  }): Promise<SafeLineHttpResponse>;
  fetchText(
    path: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly status: number;
    readonly contentType: string;
    readonly text: string;
  }>;
  close(): Promise<void>;
}

export type InstanceConnectionState = "ready" | "initializing" | "error";

export interface InstanceStatusSummary {
  readonly name: string;
  readonly status: InstanceConnectionState;
  readonly permission: PermissionLevel;
  readonly docsStatus: "loaded" | "pending" | "error";
  readonly availableOperations: number;
  readonly error?: string;
}
