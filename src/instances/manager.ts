import {
  buildOpenApiIndex,
  getApiOperation,
  getVisibleOperations,
  toApiCatalog,
  toSanitizedSchemaDocument,
} from "../openapi/converter.js";
import { discoverSwaggerDocument } from "../openapi/discovery.js";
import { formatSafeError, redactObjectFields, redactSecretsInValue } from "../security/redact.js";
import { validateAndPrepareRequest } from "../security/request-guard.js";
import { resolveWhitelistTier } from "../security/whitelist.js";
import { createSafeLineClient } from "../transport/http-client.js";
import type {
  ApiCatalog,
  ApiCatalogFilter,
  ApiOperation,
  InstanceConfig,
  InstanceConnectionState,
  InstanceStatusSummary,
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
}

export interface SearchContext {
  readonly instanceName: string;
  readonly schemaDocument: SanitizedSchemaDocument;
  readonly catalog: (filter?: ApiCatalogFilter) => ApiCatalog;
  readonly operation: (method: string, path: string) => ApiOperation | null;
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
  inFlightInit: Promise<void> | undefined;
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
      catalog: (filter) => toApiCatalog(name, permission, index, filter),
      operation: (method, path) => getApiOperation(permission, index, method, path),
    };
  }

  public async executeRequest(
    requestedInstance: string | undefined,
    rawRequest: unknown,
    signal?: AbortSignal,
    onResponseBytes?: (deltaBytes: number) => void,
  ): Promise<ExecutedApiResult> {
    const instance = await this.#getReadyInstance(requestedInstance, signal);
    if (instance.index === undefined) {
      throw new Error(`Instance "${instance.config.name}" OpenAPI index is unavailable`);
    }

    const prepared = validateAndPrepareRequest({
      request: rawRequest,
      permission: instance.config.permission,
      index: instance.index,
      allowedTierCheck: resolveWhitelistTier,
    });

    const combinedSignal = combineAbortSignals(this.#shutdownController.signal, signal);
    if (combinedSignal.aborted) {
      throw new Error(`Request aborted for instance "${instance.config.name}"`);
    }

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
      };
    } catch (error) {
      const safeDetail = formatSafeError(error, this.#secrets);
      throw new Error(
        `Instance "${instance.config.name}" ${prepared.operation.operationKey} failed: ${safeDetail}`,
      );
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
    if (instance.inFlightInit !== undefined) {
      await instance.inFlightInit;
      return;
    }

    instance.status = "initializing";
    const combinedSignal = combineAbortSignals(this.#shutdownController.signal, signal);

    const run = (async () => {
      try {
        const discovered = await discoverSwaggerDocument(
          instance.client,
          instance.config.origin,
          instance.config.swaggerUrl,
          combinedSignal,
        );
        const index = await buildOpenApiIndex(discovered.document, {
          resolveTier: resolveWhitelistTier,
        });
        if (index.warnings !== undefined && index.warnings.length > 0) {
          const maxWarnings = 20;
          const emitted = index.warnings.slice(0, maxWarnings);
          for (const warning of emitted) {
            const safeWarning = formatSafeError(warning, this.#secrets);
            const clipped =
              safeWarning.length > 300 ? `${safeWarning.slice(0, 299)}…` : safeWarning;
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
        );

        instance.index = index;
        instance.schemaDocument = schemaDocument;
        instance.availableOperations = getVisibleOperations(
          index,
          instance.config.permission,
        ).length;
        instance.status = "ready";
        instance.docsStatus = "loaded";
        instance.error = undefined;
      } catch (error) {
        instance.index = undefined;
        instance.schemaDocument = undefined;
        instance.availableOperations = 0;
        instance.status = "error";
        instance.docsStatus = "error";
        instance.error = formatSafeError(error, this.#secrets);
      } finally {
        instance.inFlightInit = undefined;
      }
    })();

    instance.inFlightInit = run;
    await run;
  }
}

function combineAbortSignals(first: AbortSignal, second?: AbortSignal): AbortSignal {
  if (second === undefined) {
    return first;
  }
  return AbortSignal.any([first, second]);
}
