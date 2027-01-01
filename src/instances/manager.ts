import { performance } from "node:perf_hooks";
import type { ApprovalChannel, ApprovalMode } from "../approval/contracts.js";
import { ApprovalService } from "../approval/service.js";
import {
  type ApiExecutionFailure,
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
import {
  type AttemptScope,
  type CallScope,
  endAttempt,
  endDiscovery,
  endOperation,
  recordOperationDelivery,
  operationKeyHash,
  type OperationScope,
  startAttempt,
  startDiscovery,
  startOperation,
  toEventTermination,
} from "../observability/context.js";
import { disabledRecorder, type EventRecorder } from "../observability/record.js";
import { ResourceStore } from "../resources/store.js";
import { serializeConventionalPath } from "../security/parameter-serialization.js";
import { redactValue, safeErrorText, type SecretRef } from "../security/redaction-policy.js";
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

function readApprovalIntent(request: unknown): boolean {
  if (typeof request !== "object" || request === null) return false;
  const descriptor = Object.getOwnPropertyDescriptor(request, "requestApproval");
  if (descriptor === undefined) return false;
  if (!("value" in descriptor) || typeof descriptor.value !== "boolean") {
    throw localExecutionError(
      "invalid_approval_intent",
      'The host field "requestApproval" must be a boolean',
    );
  }
  return descriptor.value;
}

// Matches the transport response cap (4 MiB): legitimate large responses are
// narrowed by the caller's output budget, not collapsed by the redactor.
const RESPONSE_TEXT_BUDGET_CHARS = 4 * 1024 * 1024;

export interface InstanceManagerOptions {
  readonly clientFactory?: ClientFactory;
  /** Process-owned recorder. Omitted in unit tests and library embedding. */
  readonly recorder?: EventRecorder;
  readonly approval?: ApprovalMode;
}

export interface ExecutedApiResult {
  /** Host-only capability; never serialized to a guest. */
  readonly observeDelivery?: (
    delivery: import("../observability/events.js").OperationDelivery,
  ) => void;
  readonly data: unknown;
  readonly rawBytes: number;
  readonly wireBytes: number;
  readonly httpAttempts: number;
}

export interface SearchContext {
  readonly validateExample: (request: unknown) => boolean;
  readonly instanceName: string;
  readonly schemaDocument: SanitizedSchemaDocument;
  readonly catalog: (filter?: ApiCatalogFilter) => ApiCatalog;
  readonly operation: (method: string, path: string) => ApiOperation | null;
}

interface Initialization {
  readonly controller: AbortController;
  readonly waiters: Set<() => void>;
}

type AuthorityOperation = { method: HttpMethod; path: string };

export interface DiagnosticAuthority {
  readonly instanceId: string;
  readonly status: InstanceConnectionState;
  readonly transport: "direct" | "ssh";
  readonly operations: ReadonlyMap<string, AuthorityOperation>;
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
  /** Host-generated opaque id used by diagnostic events; never the configured name. */
  readonly observabilityId: string;
}

function authorityOperations(
  instance: ManagedInstance,
): ReadonlyMap<string, AuthorityOperation> | undefined {
  if (instance.status !== "ready" || instance.docsStatus !== "loaded") return undefined;
  const operations = new Map<string, AuthorityOperation>();
  const ambiguous = new Set<string>();
  for (const operation of instance.index?.byKey.values() ?? []) {
    const tier = resolveWhitelistTier(operation.method, operation.path);
    if (!tier.allowed || (tier.tier === "full" && instance.config.permission !== "full")) continue;
    const hash = operationKeyHash(operation.operationKey);
    if (operations.has(hash)) ambiguous.add(hash);
    operations.set(hash, { method: operation.method, path: operation.path });
  }
  for (const hash of ambiguous) operations.delete(hash);
  return operations;
}

export class InstanceManager {
  /** Shared process quota; every SDK factory invocation creates a separate session. */
  public readonly resourceStore = new ResourceStore();
  readonly #instances = new Map<string, ManagedInstance>();
  readonly #orderedNames: string[] = [];
  readonly #secrets: string[] = [];
  readonly #secretRefs: readonly SecretRef[];
  readonly #shutdownController = new AbortController();
  readonly #recorder: EventRecorder;
  readonly #approval: ApprovalService;
  public readonly approvalMode: ApprovalMode;
  #closed = false;

  public constructor(configs: readonly InstanceConfig[], options: InstanceManagerOptions = {}) {
    if (configs.length === 0) {
      throw new Error("At least one instance configuration is required");
    }
    const clientFactory = options.clientFactory ?? ((config) => createSafeLineClient(config));
    this.#recorder = options.recorder ?? disabledRecorder();
    this.approvalMode = options.approval ?? "auto";
    this.#approval = new ApprovalService(this.approvalMode);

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
        observabilityId: this.#recorder.newId(),
      });
    }
    this.#secretRefs = [...new Set(this.#secrets.filter((secret) => secret.length > 0))].map(
      (value, index) => ({ value, id: `instance-${String(index)}` }),
    );
  }

  /** The recorder shared by this process, for call scopes created by the servers. */
  public get recorder(): EventRecorder {
    return this.#recorder;
  }

  /** Opaque host-generated id for an instance, or `undefined` when unknown. */
  public getObservabilityInstanceId(name: string): string | undefined {
    return this.#instances.get(name)?.observabilityId;
  }

  /** Passive mapping for a fixed-instance tool call; never accepts an opaque event id. */
  public getCallInstanceId(args: unknown): string | undefined {
    const field =
      typeof args === "object" && args !== null
        ? Object.getOwnPropertyDescriptor(args, "instance")
        : undefined;
    if (field !== undefined && !("value" in field)) return undefined;
    const requested: unknown = field?.value;
    const name =
      typeof requested === "string"
        ? requested.trim()
        : requested === undefined && this.#orderedNames.length === 1
          ? this.#orderedNames[0]
          : undefined;
    return name === undefined ? undefined : this.#instances.get(name)?.observabilityId;
  }

  public get instanceNames(): readonly string[] {
    return this.#orderedNames;
  }

  public get secrets(): readonly string[] {
    return this.#secrets;
  }

  /** Registered secrets as policy references, for shared redaction call sites. */
  public get secretRefs(): readonly SecretRef[] {
    return this.#secretRefs;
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

  /** Rechecked on resource admission/read; instance configuration is immutable for this manager. */
  public isResourceAuthorized(name: string): boolean {
    const instance = this.#instances.get(name);
    return !this.#closed && instance?.status === "ready" && instance.docsStatus === "loaded";
  }

  #canReadAuthorities(): boolean {
    if (this.#closed || this.#instances.size > 64) return false;
    let descriptorWork = 0;
    for (const instance of this.#instances.values()) {
      descriptorWork += instance.index?.byKey.size ?? 0;
      if (descriptorWork > 16384) return false;
    }
    return true;
  }

  public getDiagnosticAuthority(name: string): DiagnosticAuthority | undefined {
    const instance = this.#instances.get(name);
    if (instance === undefined || !this.#canReadAuthorities()) return undefined;
    return {
      instanceId: instance.observabilityId,
      status: instance.status,
      transport: instance.config.ssh === undefined ? "direct" : "ssh",
      operations: authorityOperations(instance) ?? new Map(),
    };
  }

  public getChainAuthorities(): readonly {
    name: string;
    instanceId: string;
    operations: ReadonlyMap<string, AuthorityOperation>;
  }[] {
    if (!this.#canReadAuthorities()) return [];
    return [...this.#instances.values()].flatMap((instance) => {
      const operations = authorityOperations(instance);
      return operations === undefined
        ? []
        : [{ name: instance.config.name, instanceId: instance.observabilityId, operations }];
    });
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
      validateExample: (request) => {
        try {
          validateAndPrepareRequest({
            request,
            permission,
            index,
            allowedTierCheck: resolveWhitelistTier,
          });
          return true;
        } catch {
          return false;
        }
      },
    };
  }

  public async executeRequest(
    requestedInstance: string | undefined,
    rawRequest: unknown,
    signal?: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
    onHttpAttempt?: (attempt: number) => void,
    callScope?: CallScope,
    approvalChannel?: ApprovalChannel,
    expectedReadKey?: string,
  ): Promise<ExecutedApiResult> {
    const method = readRequestMethod(rawRequest);
    const rawOperationKey = readRequestOperationKey(rawRequest);
    const requestedInstanceId =
      requestedInstance === undefined
        ? undefined
        : this.getObservabilityInstanceId(this.#safeResolve(requestedInstance));
    const operation =
      callScope === undefined
        ? undefined
        : startOperation(callScope, {
            method,
            ...(rawOperationKey === undefined ? {} : { operationKey: rawOperationKey }),
            ...(requestedInstanceId === undefined ? {} : { instanceId: requestedInstanceId }),
          });
    let instance: ManagedInstance;
    try {
      instance = await this.#getReadyInstance(requestedInstance, signal);
    } catch (error) {
      const failure = asApiExecutionError(error, {
        secrets: this.#secrets,
        ...(requestedInstance === undefined ? {} : { instance: requestedInstance }),
        source: "instance",
        stage: "selection",
      });
      this.#recordRejected(operation, failure.detail);
      throw failure;
    }
    return this.#executeReadyRequest(instance, rawRequest, signal, onResponseBytes, {
      ...(expectedReadKey === undefined
        ? {}
        : { expectedOperationKey: expectedReadKey, readOnly: true }),
      ...(onHttpAttempt === undefined ? {} : { onAttempt: onHttpAttempt }),
      ...(operation === undefined ? {} : { operation }),
      ...(approvalChannel === undefined ? {} : { approvalChannel }),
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
      readonly requestApproval?: boolean;
    },
    signal?: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
    callScope?: CallScope,
    approvalChannel?: ApprovalChannel,
  ): Promise<ExecutedApiResult> {
    const requestedInstanceId =
      requestedInstance === undefined
        ? undefined
        : this.getObservabilityInstanceId(this.#safeResolve(requestedInstance));
    const operation =
      callScope === undefined
        ? undefined
        : startOperation(callScope, {
            method: operationKey.split(" ", 1)[0] as HttpMethod,
            operationKey,
            ...(requestedInstanceId === undefined ? {} : { instanceId: requestedInstanceId }),
          });
    const rejectWith: (error: unknown) => never = (error): never => {
      const failure = asApiExecutionError(error, { secrets: this.#secrets });
      this.#recordRejected(operation, failure.detail);
      throw failure;
    };
    let instance: ManagedInstance;
    try {
      instance = await this.#getReadyInstance(requestedInstance, signal);
    } catch (error) {
      const failure = asApiExecutionError(error, {
        secrets: this.#secrets,
        ...(requestedInstance === undefined ? {} : { instance: requestedInstance }),
        source: "instance",
        stage: "selection",
      });
      rejectWith(failure);
    }
    if (instance.index === undefined) {
      rejectWith(
        localExecutionError(
          "instance_unavailable",
          `Instance "${instance.config.name}" OpenAPI index is unavailable`,
          { source: "instance", stage: "selection", instance: instance.config.name },
        ),
      );
    }

    const resolved = instance.index.byKey.get(operationKey);
    if (resolved === undefined) {
      rejectWith(
        localExecutionError(
          "operation_not_allowed",
          `Operation ${operationKey} is not available on instance "${instance.config.name}"`,
          {
            stage: "authorization",
            instance: instance.config.name,
            method: operationKey.split(" ", 1)[0] as HttpMethod,
            path: operationKey.slice(operationKey.indexOf(" ") + 1),
          },
        ),
      );
    }
    if (instance.config.permission !== "full" && resolved.tier !== "readonly") {
      rejectWith(
        localExecutionError(
          "permission_denied",
          `Operation ${operationKey} requires full permission on instance "${instance.config.name}" (readonly instance)`,
          {
            stage: "authorization",
            instance: instance.config.name,
            method: resolved.method,
            path: resolved.path,
          },
        ),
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
      rejectWith(
        asApiExecutionError(error, {
          secrets: this.#secrets,
          instance: instance.config.name,
          method: resolved.method,
          path: resolved.path,
        }),
      );
    }

    try {
      validateOperationHeaders(headers, resolved, operationKey, instance.config.name);
    } catch (error) {
      rejectWith(
        asApiExecutionError(error, {
          secrets: this.#secrets,
          instance: instance.config.name,
          method: resolved.method,
          path: resolved.path,
        }),
      );
    }
    let concretePath: string;
    try {
      const pathNames = new Set(pathTemplateNames(resolved.path));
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
      concretePath = serializeConventionalPath(resolved, pathValues);
    } catch (error) {
      rejectWith(
        asApiExecutionError(error, {
          secrets: this.#secrets,
          instance: instance.config.name,
          method: resolved.method,
          path: resolved.path,
        }),
      );
    }

    try {
      return await this.#executeReadyRequest(
        instance,
        {
          method: resolved.method,
          path: concretePath,
          ...(Object.keys(query).length === 0 ? {} : { query }),
          ...(Object.keys(headers).length === 0 ? {} : { headers }),
          ...(input.bodyProvided ? { body: input.body } : {}),
          ...(input.requestApproval === undefined
            ? {}
            : { requestApproval: input.requestApproval }),
        },
        signal,
        onResponseBytes,
        {
          expectedOperationKey: operationKey,
          ...(operation === undefined ? {} : { operation }),
          ...(approvalChannel === undefined ? {} : { approvalChannel }),
        },
      );
    } catch (error) {
      const failure = asApiExecutionError(error, {
        secrets: this.#secrets,
        instance: instance.config.name,
        method: resolved.method,
        path: resolved.path,
      });
      this.#recordRejected(operation, failure.detail);
      throw failure;
    }
  }

  async #executeReadyRequest(
    instance: ManagedInstance,
    rawRequest: unknown,
    signal?: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
    options: {
      readonly expectedOperationKey?: string;
      readonly readOnly?: boolean;
      readonly onAttempt?: (attempt: number) => void;
      readonly operation?: OperationScope;
      readonly approvalChannel?: ApprovalChannel;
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
        permission: options.readOnly ? "readonly" : instance.config.permission,
        index: instance.index,
        allowedTierCheck: resolveWhitelistTier,
      });
    } catch (error) {
      const failure = asApiExecutionError(error, {
        secrets: this.#secrets,
        instance: instance.config.name,
        ...(error instanceof RequestGuardError && error.method !== undefined
          ? { method: error.method }
          : {}),
        ...(error instanceof RequestGuardError && error.path !== undefined
          ? { path: error.path }
          : {}),
      });
      this.#recordRejected(options.operation, failure.detail);
      throw failure;
    }
    if (
      options.expectedOperationKey !== undefined &&
      prepared.operation.operationKey !== options.expectedOperationKey
    ) {
      const failure = localExecutionError(
        "operation_binding_mismatch",
        `Operation binding mismatch on instance "${instance.config.name}": registered ${options.expectedOperationKey}, resolved ${prepared.operation.operationKey}`,
        {
          instance: instance.config.name,
          method: prepared.method,
          path: prepared.operation.path,
        },
      );
      this.#recordRejected(options.operation, failure.detail);
      throw failure;
    }

    const combinedSignal = combineAbortSignals(this.#shutdownController.signal, signal);
    let dispatchRequest = prepared;
    try {
      const intent = readApprovalIntent(rawRequest);
      const approved = await this.#approval.authorize({
        instanceName: instance.config.name,
        instanceId: instance.observabilityId,
        prepared,
        requested: intent,
        signal: combinedSignal,
        secrets: this.#secretRefs,
        ...(options.approvalChannel === undefined ? {} : { channel: options.approvalChannel }),
        ...(options.operation === undefined ? {} : { operation: options.operation }),
      });
      if (approved !== undefined) dispatchRequest = { ...prepared, ...approved };
    } catch (error) {
      const failure = asApiExecutionError(error, { secrets: this.#secrets });
      this.#recordRejected(options.operation, failure.detail, 0, prepared.operation.operationKey);
      throw failure;
    }
    if (combinedSignal.aborted) {
      const failure = localExecutionError(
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
      this.#recordRejected(options.operation, failure.detail, 0, prepared.operation.operationKey);
      throw failure;
    }

    let httpAttempts = 0;
    let currentAttempt: AttemptScope | undefined;
    const operationScope = options.operation;
    try {
      const response = await instance.client.request({
        method: dispatchRequest.method,
        path: dispatchRequest.resolvedPath,
        query: dispatchRequest.query,
        body: dispatchRequest.body,
        headers: dispatchRequest.headers,
        signal: combinedSignal,
        allowRetry: prepared.method === "GET",
        ...(onResponseBytes === undefined ? {} : { onResponseBytes }),
        onAttempt: () => {
          httpAttempts += 1;
          options.onAttempt?.(httpAttempts);
        },
        ...(operationScope === undefined
          ? {}
          : {
              observation: {
                onAttemptStart: (attemptNo: number): void => {
                  if (operationScope !== undefined) {
                    currentAttempt = startAttempt(operationScope, attemptNo);
                  }
                },
                onAttemptEnd: (facts): void => {
                  if (currentAttempt === undefined) return;
                  endAttempt(currentAttempt, facts);
                },
              },
            }),
      });

      const data = redactValue(response.data, "business", {
        secrets: this.#secretRefs,
        ...(prepared.redactResponseFields === undefined ||
        prepared.redactResponseFields.length === 0
          ? {}
          : { sensitiveFields: prepared.redactResponseFields }),
        budget: { maxTextChars: RESPONSE_TEXT_BUDGET_CHARS },
      });

      if (operationScope !== undefined) {
        endOperation(operationScope, {
          operationKey: prepared.operation.operationKey,
          source: "response",
          stage: "response",
          dispatch: "dispatched",
          outcome: "success",
          status: response.status,
          httpAttempts,
          responseBytes: response.rawBytes,
        });
      }
      return {
        ...(operationScope === undefined
          ? {}
          : {
              observeDelivery: (delivery: import("../observability/events.js").OperationDelivery) =>
                recordOperationDelivery(operationScope, delivery),
            }),
        data,
        rawBytes: response.rawBytes,
        wireBytes: response.wireBytes ?? response.rawBytes,
        httpAttempts,
      };
    } catch (error) {
      const failure = isApiExecutionError(error)
        ? error
        : asApiExecutionError(error, {
            secrets: this.#secrets,
            instance: instance.config.name,
            method: prepared.method,
            path: prepared.operation.path,
            source: "transport",
            stage: "request",
            dispatch: "unknown",
            outcome: "unknown",
          });
      this.#recordRejected(
        operationScope,
        failure.detail,
        httpAttempts,
        prepared.operation.operationKey,
      );
      throw failure;
    }
  }

  public async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#approval.close();
    this.resourceStore.close();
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

  /** Resolves a configured instance name without throwing; used only for opaque event ids. */
  #safeResolve(name: string): string {
    try {
      return this.resolveInstanceName(name);
    } catch {
      return name;
    }
  }

  /**
   * Emits the single terminal `operation.end` for a rejected operation using only
   * #22 failure facts. `httpAttempts` is 0 unless a real transport attempt was counted.
   */
  #recordRejected(
    operation: OperationScope | undefined,
    detail: ApiExecutionFailure,
    httpAttempts = 0,
    operationKey?: string,
  ): void {
    if (operation === undefined) return;
    endOperation(operation, {
      source: detail.source,
      stage: detail.stage,
      ...(operationKey === undefined ? {} : { operationKey }),
      dispatch: detail.dispatch,
      outcome: detail.outcome,
      ...(detail.status === undefined ? {} : { status: detail.status }),
      errorKind: detail.kind,
      httpAttempts,
      ...(detail.source === "cancellation" || detail.source === "budget"
        ? {
            termination: toEventTermination({
              kind: detail.kind,
              source: detail.source,
              stage: detail.stage,
            }),
          }
        : {}),
    });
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
    const discovery = startDiscovery(this.#recorder, instance.observabilityId);
    const discoveryStartedAt = performance.now();
    const finishDiscovery = () => {
      if (instance.inFlightInit !== initialization) return;
      instance.inFlightInit = undefined;
      if (signal.aborted) {
        instance.status = instance.docsStatus === "error" ? "error" : "initializing";
      }
      const loaded = instance.docsStatus === "loaded";
      endDiscovery(this.#recorder, discovery, {
        outcome: signal.aborted ? "cancelled" : loaded ? "success" : "failure",
        durationUs: durationUsSince(discoveryStartedAt),
        ...(loaded
          ? {
              operationCount: instance.availableOperations,
              warningCount: instance.index?.warnings?.length ?? 0,
            }
          : {}),
      });
      for (const finish of initialization.waiters) finish();
    };
    signal.addEventListener("abort", finishDiscovery, { once: true });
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
          const safeWarning = safeErrorText(warning, {
            context: "diagnostic",
            secrets: this.#secretRefs,
          });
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
      instance.error = safeErrorText(error, { context: "diagnostic", secrets: this.#secretRefs });
    } finally {
      signal.removeEventListener("abort", finishDiscovery);
      finishDiscovery();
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

function durationUsSince(startedAtMs: number): number {
  const elapsed = Math.max(0, performance.now() - startedAtMs);
  return Number.isFinite(elapsed) ? Math.round(elapsed * 1_000) : 0;
}

/** Best-effort HTTP method for events; the guard remains the authority. */
function readRequestMethod(rawRequest: unknown): HttpMethod {
  if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
    return "GET";
  }
  const method = (rawRequest as { readonly method?: unknown }).method;
  return typeof method === "string" &&
    (method === "GET" ||
      method === "POST" ||
      method === "PUT" ||
      method === "DELETE" ||
      method === "PATCH")
    ? method
    : "GET";
}

/** Opaque operation key template for hashing; raw user paths never reach events. */
function readRequestOperationKey(rawRequest: unknown): string | undefined {
  if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
    return undefined;
  }
  const record = rawRequest as { readonly method?: unknown; readonly path?: unknown };
  const method = readRequestMethod(rawRequest);
  const path = record.path;
  if (method === "GET" && record.method !== "GET") {
    return undefined;
  }
  return typeof path === "string" && path.length <= 512 ? `${method} ${path}` : undefined;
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
