export type PermissionLevel = "readonly" | "full";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export type WhitelistTier = "readonly" | "full" | "denied";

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
  readonly warnings: readonly string[];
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
  readonly schema: Record<string, unknown>;
}

export interface NormalizedOperation {
  readonly method: HttpMethod;
  readonly path: string;
  readonly operationKey: string;
  readonly summary?: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly parameters: readonly NormalizedParameter[];
  readonly requestBodySchema?: Record<string, unknown>;
  readonly requestBodyRequired: boolean;
  readonly contentType?: string;
  readonly responseSchema?: Record<string, unknown>;
  readonly tier: "readonly" | "full";
  readonly category: string;
  readonly redactResponseFields?: readonly string[];
}

export interface OpenApiIndex {
  readonly title?: string;
  readonly version?: string;
  readonly basePath: string;
  readonly totalDiscovered: number;
  readonly operations: readonly NormalizedOperation[];
  readonly byKey: ReadonlyMap<string, NormalizedOperation>;
}

export interface SanitizedSchemaDocument {
  readonly instance: string;
  readonly permission: PermissionLevel;
  readonly totalOperations: number;
  readonly operations: readonly {
    readonly method: HttpMethod;
    readonly path: string;
    readonly summary?: string;
    readonly description?: string;
    readonly tags: readonly string[];
    readonly category: string;
    readonly tier: "readonly" | "full";
    readonly parameters: readonly NormalizedParameter[];
    readonly requestBodySchema?: Record<string, unknown>;
    readonly requestBodyRequired: boolean;
    readonly contentType?: string;
    readonly responseSchema?: Record<string, unknown>;
  }[];
}

export interface SafeLineRequestInput {
  readonly method: HttpMethod;
  readonly path: string;
  readonly query?: Record<string, unknown>;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

export interface SafeLineHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly data: unknown;
  readonly rawBytes: number;
  readonly contentType: string;
}

export interface SafeLineClient {
  request(input: {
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
