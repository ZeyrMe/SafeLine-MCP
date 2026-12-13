import {
  asApiExecutionError,
  isApiExecutionError,
  localExecutionError,
} from "../execution/results.js";
import {
  buildOpenApiIndex,
  getApiOperation,
  getVisibleOperations,
  toApiCatalog,
  toSanitizedSchemaDocument,
} from "../openapi/converter.js";
import { discoverSwaggerDocument } from "../openapi/discovery.js";
import { serializeConventionalPath } from "../security/parameter-serialization.js";
import { formatSafeError, redactObjectFields, redactSecretsInValue } from "../security/redact.js";
import { RequestGuardError, validateAndPrepareRequest } from "../security/request-guard.js";
import { resolveWhitelistTier } from "../security/whitelist.js";
import { createSafeLineClient } from "../transport/http-client.js";
import type {
  ApiCatalog,
  ApiCatalogFilter,
  ApiOperation,
  HttpMethod,
  InstanceConfig,
  InstanceConnectionState,
  InstanceOperationSnapshot,
  InstanceStatusSummary,
  NormalizedOperation,
  OpenApiIndex,
  SafeLineClient,
  SanitizedSchemaDocument,
} from "../types/contracts.js";

type ClientFactory = (config: InstanceConfig) => SafeLineClient;

export interface InstanceManagerOptions {
  readonly clientFactory?: ClientFactory;
}

export interface ExecutedApiResult {
  readonly data: unknown;
  readonly rawBytes: number;
  readonly wireBytes: number;
  readonly httpAttempts: number;
}

export interface SearchContext {
  readonly instanceName: string;
  readonly schemaDocument: SanitizedSchemaDocument;
  readonly catalog: (filter?: ApiCatalogFilter) => ApiCatalog;
  readonly operation: (method: string, path: string) => ApiOperation | null;
}

interface Initialization {
  readonly controller: AbortController;
  readonly waiters: Set<() => void>;
}

interface ManagedInstance {
  readonly config: InstanceConfig;
  readonly client: SafeLineClient;
  status: InstanceConnectionState;
  docsStatus: "loaded" | "pending" | "error";
  index: OpenApiIndex | undefined;
  schemaDocument: SanitizedSchemaDocument | undefined;
  availableOperations: number;
  error: string | undefined;
  inFlightInit: Initialization | undefined;
}

export class InstanceManager {
  readonly #instances = new Map<string, ManagedInstance>();
  readonly #orderedNames: string[] = [];
  readonly #secrets: string[] = [];
  readonly #shutdownController = new AbortController();
  #closed = false;

  public constructor(configs: readonly InstanceConfig[], options: InstanceManagerOptions = {}) {
    if (configs.length === 0) {
      throw new Error("At least one instance configuration is required");
    }
    const clientFactory = options.clientFactory ?? ((config) => createSafeLineClient(config));

    for (const config of configs) {
      if (this.#instances.has(config.name)) {
        throw new Error(`Duplicate instance name: ${config.name}`);
      }
      this.#orderedNames.push(config.name);
      this.#secrets.push(config.token);
      if (config.ssh?.keyPath !== undefined) {
        this.#secrets.push(config.ssh.keyPath);
      }

      this.#instances.set(config.name, {
        config,
        client: clientFactory(config),
        status: "initializing",
        docsStatus: "pending",
        index: undefined,
        schemaDocument: undefined,
        availableOperations: 0,
        error: undefined,
        inFlightInit: undefined,
      });
    }
  }

  public get instanceNames(): readonly string[] {
    return this.#orderedNames;
  }

  public get secrets(): readonly string[] {
    return this.#secrets;
  }

  public getSecretsForInstance(name: string): readonly string[] {
    const instance = this.#instances.get(name);
    if (instance === undefined) {
      return this.#secrets;
    }
    return this.#secrets;
  }

  public getPermission(name: string): "readonly" | "full" {
    const resolved = this.resolveInstanceName(name);
    const instance = this.#instances.get(resolved);
    if (instance === undefined) {
      throw new Error(`Unknown instance "${resolved}"`);
    }
    return instance.config.permission;
  }

  public async initializeAll(signal?: AbortSignal): Promise<void> {
    await Promise.allSettled(
      this.#orderedNames.map((name) => {
        const instance = this.#instances.get(name);
        return instance === undefined
          ? Promise.resolve()
          : this.#ensureInitialized(instance, signal);
      }),
    );
  }

  public resolveInstanceName(requestedName?: string): string {
    if (requestedName !== undefined) {
      const trimmed = requestedName.trim();
      if (trimmed.length === 0) {
        throw new Error(
          `Instance name must not be empty (available: ${this.#orderedNames.join(", ")})`,
        );
      }
      if (!this.#instances.has(trimmed)) {
        throw new Error(
          `Unknown instance "${trimmed}" (available: ${this.#orderedNames.join(", ")})`,
        );
      }
      return trimmed;
    }

    if (this.#orderedNames.length === 1) {
      const single = this.#orderedNames[0];
      if (single !== undefined) {
        return single;
      }
    }

    throw new Error(
      `Parameter "instance" is required when multiple instances are configured (available: ${this.#orderedNames.join(", ")})`,
    );
  }

  public getStatuses(): readonly InstanceStatusSummary[] {
    const summaries: InstanceStatusSummary[] = [];
    for (const name of this.#orderedNames) {
      const instance = this.#instances.get(name);
      if (instance === undefined) {
        continue;
      }
      summaries.push({
        name: instance.config.name,
        status: instance.status,
        permission: instance.config.permission,
        docsStatus: instance.docsStatus,
        availableOperations: instance.availableOperations,
        ...(instance.error === undefined ? {} : { error: instance.error }),
      });
    }
    return summaries;
  }

  public getOperationSnapshots(): readonly InstanceOperationSnapshot[] {
    const snapshots: InstanceOperationSnapshot[] = [];
    for (const name of this.#orderedNames) {
      const instance = this.#instances.get(name);
      if (instance === undefined) {
        continue;
      }
      snapshots.push({
        name: instance.config.name,
        permission: instance.config.permission,
        status: instance.status,
        docsStatus: instance.docsStatus,
        operations:
          instance.docsStatus === "loaded" && instance.schemaDocument !== undefined
            ? instance.schemaDocument.operations
            : undefined,
      });
    }
    return snapshots;
  }

  public async getSchemaDocument(
    requestedInstance?: string,
    signal?: AbortSignal,
  ): Promise<{ readonly instanceName: string; readonly schemaDocument: SanitizedSchemaDocument }> {
    const context = await this.getSearchContext(requestedInstance, signal);
    return {
      instanceName: context.instanceName,
      schemaDocument: context.schemaDocument,
    };
  }

  public async getSearchContext(
    requestedInstance?: string,
    signal?: AbortSignal,
  ): Promise<SearchContext> {
    const instance = await this.#getReadyInstance(requestedInstance, signal);
    if (instance.index === undefined || instance.schemaDocument === undefined) {
      throw new Error(`Instance "${instance.config.name}" schema is unavailable`);
    }
    const index = instance.index;
    const { name, permission } = instance.config;
    return {
      instanceName: name,
      schemaDocument: instance.schemaDocument,
      catalog: (filter) => toApiCatalog(name, permission, index, filter, this.#secrets),
      operation: (method, path) => getApiOperation(permission, index, method, path, this.#secrets),
    };
  }

  public async executeRequest(
    requestedInstance: string | undefined,
    rawRequest: unknown,
    signal?: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
    onHttpAttempt?: (attempt: number) => void,
  ): Promise<ExecutedApiResult> {
    let instance: ManagedInstance;
    try {
      instance = await this.#getReadyInstance(requestedInstance, signal);
    } catch (error) {
      throw asApiExecutionError(error, {
        secrets: this.#secrets,
        ...(requestedInstance === undefined ? {} : { instance: requestedInstance }),
        source: "instance",
        stage: "selection",
      });
    }
    return this.#executeReadyRequest(instance, rawRequest, signal, onResponseBytes, {
      ...(onHttpAttempt === undefined ? {} : { onAttempt: onHttpAttempt }),
    });
  }

  public async executeOperation(
    requestedInstance: string | undefined,
    operationKey: string,
    input: {
      readonly path?: unknown;
      readonly query?: unknown;
      readonly headers?: unknown;
      readonly bodyProvided: boolean;
      readonly body?: unknown;
    },
    signal?: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
  ): Promise<ExecutedApiResult> {
    let instance: ManagedInstance;
    try {
      instance = await this.#getReadyInstance(requestedInstance, signal);
    } catch (error) {
      throw asApiExecutionError(error, {
        secrets: this.#secrets,
        ...(requestedInstance === undefined ? {} : { instance: requestedInstance }),
        source: "instance",
        stage: "selection",
      });
    }
    if (instance.index === undefined) {
      throw localExecutionError(
        "instance_unavailable",
        `Instance "${instance.config.name}" OpenAPI index is unavailable`,
        { source: "instance", stage: "selection", instance: instance.config.name },
      );
    }

    const operation = instance.index.byKey.get(operationKey);
    if (operation === undefined) {
      throw localExecutionError(
        "operation_not_allowed",
        `Operation ${operationKey} is not available on instance "${instance.config.name}"`,
        {
          stage: "authorization",
          instance: instance.config.name,
          method: operationKey.split(" ", 1)[0] as HttpMethod,
          path: operationKey.slice(operationKey.indexOf(" ") + 1),
        },
      );
    }
    if (instance.config.permission !== "full" && operation.tier !== "readonly") {
      throw localExecutionError(
        "permission_denied",
        `Operation ${operationKey} requires full permission on instance "${instance.config.name}" (readonly instance)`,
        {
          stage: "authorization",
          instance: instance.config.name,
          method: operation.method,
          path: operation.path,
        },
      );
    }

    let pathValues: Record<string, unknown>;
    let query: Record<string, unknown>;
    let headers: Record<string, unknown>;
    try {
      pathValues = requireObject(input.path, "path", operationKey);
      query = requireObject(input.query, "query", operationKey);
      headers = requireObject(input.headers, "headers", operationKey);
    } catch (error) {
      throw asApiExecutionError(error, {
        secrets: this.#secrets,
        instance: instance.config.name,
        method: operation.method,
        path: operation.path,
      });
    }

    validateOperationHeaders(headers, operation, operationKey, instance.config.name);
    let concretePath: string;
    try {
      const pathNames = new Set(pathTemplateNames(operation.path));
      for (const name of Object.keys(pathValues)) {
        if (!pathNames.has(name)) {
          throw new Error(
            `Unknown path parameter "${name}" for ${operationKey}; expected: ${formatNames([...pathNames])}`,
          );
        }
      }
      for (const name of pathNames) {
        if (!Object.hasOwn(pathValues, name)) {
          throw new Error(`Required path parameter "${name}" is missing for ${operationKey}`);
        }
      }
      concretePath = serializeConventionalPath(operation, pathValues);
    } catch (error) {
      throw asApiExecutionError(error, {
        secrets: this.#secrets,
        instance: instance.config.name,
        method: operation.method,
        path: operation.path,
      });
    }

    try {
      return await this.#executeReadyRequest(
        instance,
        {
          method: operation.method,
          path: concretePath,
          ...(Object.keys(query).length === 0 ? {} : { query }),
          ...(Object.keys(headers).length === 0 ? {} : { headers }),
          ...(input.bodyProvided ? { body: input.body } : {}),
        },
        signal,
        onResponseBytes,
        { expectedOperationKey: operationKey },
      );
    } catch (error) {
      throw asApiExecutionError(error, {
        secrets: this.#secrets,
        instance: instance.config.name,
        method: operation.method,
        path: operation.path,
      });
    }
  }

  async #executeReadyRequest(
    instance: ManagedInstance,
    rawRequest: unknown,
    signal?: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
    options: {
      readonly expectedOperationKey?: string;
      readonly onAttempt?: (attempt: number) => void;
    } = {},
  ): Promise<ExecutedApiResult> {
    if (instance.index === undefined) {
      throw localExecutionError(
        "instance_unavailable",
        `Instance "${instance.config.name}" OpenAPI index is unavailable`,
        { source: "instance", stage: "selection", instance: instance.config.name },
      );
    }

    let prepared: ReturnType<typeof validateAndPrepareRequest>;
    try {
      prepared = validateAndPrepareRequest({
        request: rawRequest,
        permission: instance.config.permission,
        index: instance.index,
        allowedTierCheck: resolveWhitelistTier,
      });
    } catch (error) {
      throw asApiExecutionError(error, {
        secrets: this.#secrets,
        instance: instance.config.name,
        ...(error instanceof RequestGuardError && error.method !== undefined
          ? { method: error.method }
          : {}),
        ...(error instanceof RequestGuardError && error.path !== undefined
          ? { path: error.path }
          : {}),
      });
    }
    if (
      options.expectedOperationKey !== undefined &&
      prepared.operation.operationKey !== options.expectedOperationKey
    ) {
      throw localExecutionError(
        "operation_binding_mismatch",
        `Operation binding mismatch on instance "${instance.config.name}": registered ${options.expectedOperationKey}, resolved ${prepared.operation.operationKey}`,
        {
          instance: instance.config.name,
          method: prepared.method,
          path: prepared.operation.path,
        },
      );
    }

    const combinedSignal = combineAbortSignals(this.#shutdownController.signal, signal);
    if (combinedSignal.aborted) {
      throw localExecutionError(
        "cancelled",
        `Request aborted for instance "${instance.config.name}" before dispatch`,
        {
          source: "cancellation",
          stage: "dispatch",
          instance: instance.config.name,
          method: prepared.method,
          path: prepared.operation.path,
        },
      );
    }

    let httpAttempts = 0;
    try {
      const response = await instance.client.request({
        method: prepared.method,
        path: prepared.resolvedPath,
        query: prepared.query,
        body: prepared.body,
        headers: prepared.headers,
        signal: combinedSignal,
        allowRetry: prepared.method === "GET",
        ...(onResponseBytes === undefined ? {} : { onResponseBytes }),
        onAttempt: () => {
          httpAttempts += 1;
          options.onAttempt?.(httpAttempts);
        },
      });

      const fieldRedacted =
        prepared.redactResponseFields !== undefined && prepared.redactResponseFields.length > 0
          ? redactObjectFields(response.data, prepared.redactResponseFields)
          : response.data;
      const data = redactSecretsInValue(fieldRedacted, this.#secrets);

      return {
        data,
        rawBytes: response.rawBytes,
        wireBytes: response.wireBytes ?? response.rawBytes,
        httpAttempts,
      };
    } catch (error) {
      if (isApiExecutionError(error)) throw error;
      throw asApiExecutionError(error, {
        secrets: this.#secrets,
        instance: instance.config.name,
        method: prepared.method,
        path: prepared.operation.path,
        source: "transport",
        stage: "request",
        dispatch: "unknown",
        outcome: "unknown",
      });
    }
  }

  public async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#shutdownController.abort(new Error("InstanceManager closed"));
    await Promise.allSettled(
      this.#orderedNames.map(async (name) => {
        const instance = this.#instances.get(name);
        if (instance !== undefined) {
          await instance.client.close();
        }
      }),
    );
  }

  async #getReadyInstance(
    requestedInstance?: string,
    signal?: AbortSignal,
  ): Promise<ManagedInstance> {
    if (this.#closed) {
      throw new Error("InstanceManager has been closed");
    }

    const name = this.resolveInstanceName(requestedInstance);
    const instance = this.#instances.get(name);
    if (instance === undefined) {
      throw new Error(`Unknown instance "${name}"`);
    }

    if (instance.docsStatus !== "loaded") {
      await this.#ensureInitialized(instance, signal);
    }

    if (instance.docsStatus !== "loaded" || instance.index === undefined) {
      const detail = instance.error ?? "initialization failed";
      throw new Error(`Instance "${name}" is not ready: ${detail}`);
    }

    return instance;
  }

  async #ensureInitialized(instance: ManagedInstance, signal?: AbortSignal): Promise<void> {
    if (this.#closed) {
      return;
    }
    if (instance.docsStatus === "loaded" && instance.index !== undefined) {
      return;
    }
    const shutdown = this.#shutdownController.signal;
    if (signal?.aborted) {
      throw initializationCancelled(instance.config.name);
    }

    const initialization = instance.inFlightInit ?? {
      controller: new AbortController(),
      waiters: new Set<() => void>(),
    };
    const waiting = new Promise<void>((resolve, reject) => {
      const finish = () => {
        signal?.removeEventListener("abort", finish);
        shutdown.removeEventListener("abort", finish);
        initialization.waiters.delete(finish);
        if (!signal?.aborted && !shutdown.aborted) {
          resolve();
          return;
        }
        if (initialization.waiters.size === 0 && instance.inFlightInit === initialization) {
          instance.inFlightInit = undefined;
          instance.status = instance.docsStatus === "error" ? "error" : "initializing";
          initialization.controller.abort();
        }
        reject(initializationCancelled(instance.config.name));
      };
      initialization.waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
      shutdown.addEventListener("abort", finish, { once: true });
    });

    if (instance.inFlightInit === undefined) {
      instance.inFlightInit = initialization;
      instance.status = "initializing";
      void this.#initialize(instance, initialization);
    }
    return waiting;
  }

  async #initialize(instance: ManagedInstance, initialization: Initialization): Promise<void> {
    const { signal } = initialization.controller;
    try {
      const discovered = await discoverSwaggerDocument(
        instance.client,
        instance.config.origin,
        instance.config.swaggerUrl,
        signal,
      );
      if (signal.aborted) return;
      const index = await buildOpenApiIndex(discovered.document, {
        resolveTier: resolveWhitelistTier,
      });
      if (signal.aborted) return;
      if (index.warnings !== undefined && index.warnings.length > 0) {
        const maxWarnings = 20;
        const emitted = index.warnings.slice(0, maxWarnings);
        for (const warning of emitted) {
          const safeWarning = formatSafeError(warning, this.#secrets);
          const clipped = safeWarning.length > 300 ? `${safeWarning.slice(0, 299)}…` : safeWarning;
          process.stderr.write(
            `[safeline-mcp] instance="${instance.config.name}" warning: ${clipped}\n`,
          );
        }
        if (index.warnings.length > maxWarnings) {
          process.stderr.write(
            `[safeline-mcp] instance="${instance.config.name}" warning: ${index.warnings.length - maxWarnings} additional warnings omitted\n`,
          );
        }
      }
      const schemaDocument = toSanitizedSchemaDocument(
        instance.config.name,
        instance.config.permission,
        index,
        this.#secrets,
      );

      instance.index = index;
      instance.schemaDocument = schemaDocument;
      instance.availableOperations = getVisibleOperations(index, instance.config.permission).length;
      instance.status = "ready";
      instance.docsStatus = "loaded";
      instance.error = undefined;
    } catch (error) {
      if (signal.aborted) return;
      instance.index = undefined;
      instance.schemaDocument = undefined;
      instance.availableOperations = 0;
      instance.status = "error";
      instance.docsStatus = "error";
      instance.error = formatSafeError(error, this.#secrets);
    } finally {
      if (instance.inFlightInit === initialization) {
        instance.inFlightInit = undefined;
        for (const finish of initialization.waiters) finish();
      }
    }
  }
}

function initializationCancelled(name: string): Error {
  return localExecutionError("cancelled", `Request aborted while initializing instance "${name}"`, {
    source: "cancellation",
    stage: "selection",
    instance: name,
  });
}

function combineAbortSignals(first: AbortSignal, second?: AbortSignal): AbortSignal {
  if (second === undefined) {
    return first;
  }
  return AbortSignal.any([first, second]);
}

function requireObject(
  value: unknown,
  field: string,
  operationKey: string,
): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${field} for ${operationKey} must be an object`);
  }
  return value as Record<string, unknown>;
}

function validateOperationHeaders(
  headers: Readonly<Record<string, unknown>>,
  operation: NormalizedOperation,
  operationKey: string,
  instanceName: string,
): void {
  const known = new Set(
    operation.parameters
      .filter((parameter) => parameter.in === "header")
      .map((parameter) => parameter.name.toLowerCase()),
  );
  for (const [name, value] of Object.entries(headers)) {
    if (!known.has(name.toLowerCase())) {
      throw localExecutionError(
        "invalid_header",
        `Header "${name}" is not supported by ${operationKey} on instance "${instanceName}"`,
        { method: operation.method, path: operation.path },
      );
    }
    if (typeof value === "string" && hasControlCharacter(value)) {
      throw localExecutionError("invalid_header", `Header "${name}" contains CR, LF, or NUL`, {
        method: operation.method,
        path: operation.path,
      });
    }
  }
  for (const parameter of operation.parameters) {
    if (
      parameter.in === "header" &&
      parameter.required &&
      !Object.keys(headers).some((name) => name.toLowerCase() === parameter.name.toLowerCase())
    ) {
      throw localExecutionError(
        "schema_validation_failed",
        `Required header "${parameter.name}" is missing for ${operationKey} on instance "${instanceName}"`,
        { method: operation.method, path: operation.path },
      );
    }
  }
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function formatNames(names: readonly string[]): string {
  return names.length === 0 ? "(none)" : [...names].sort().join(", ");
}

function pathTemplateNames(path: string): readonly string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);
}
