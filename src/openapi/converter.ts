import { convertObj } from "swagger2openapi";
import { redactSecrets, redactSecretsInValue } from "../security/redact.js";
import type {
  ApiCatalog,
  ApiCatalogEntry,
  ApiCatalogFilter,
  ApiOperation,
  HttpMethod,
  NormalizedMediaType,
  NormalizedOperation,
  NormalizedParameter,
  NormalizedResponse,
  OpenApiIndex,
  PermissionLevel,
  SanitizedSchemaDocument,
} from "../types/contracts.js";

type JsonObject = Record<string, unknown>;
type JsonSchemaValue = Record<string, unknown> | boolean;

type TierResolution =
  | {
      readonly allowed: true;
      readonly tier: "readonly" | "full";
      readonly category: string;
      readonly redactResponseFields?: readonly string[];
    }
  | { readonly allowed: false };

export interface BuildOpenApiIndexOptions {
  readonly resolveTier: (method: HttpMethod, normalizedPath: string) => TierResolution;
}

const HTTP_METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "DELETE", "PATCH"];
const CATALOG_FILTER_KEYS: readonly string[] = [
  "query",
  "path",
  "category",
  "tag",
  "method",
  "tier",
  "offset",
  "limit",
];
const MAX_REF_EXPANSION_DEPTH = 8;
const MAX_STRUCTURAL_DEPTH = 32;
const MAX_DOC_SCAN_DEPTH = 128;
const MAX_SCHEMA_NODES_PER_OPERATION = 4_000;
const MAX_TOTAL_SCHEMA_NODES = 100_000;
const REF_METADATA_ONLY_SIBLINGS = new Set([
  "description",
  "title",
  "summary",
  "deprecated",
  "readOnly",
  "writeOnly",
  "example",
  "examples",
  "default",
]);

interface ExpansionBudget {
  operationNodes: number;
  totalNodes: number;
}

function consumeExpansionNode(budget: ExpansionBudget): void {
  budget.operationNodes += 1;
  budget.totalNodes += 1;
  if (budget.operationNodes > MAX_SCHEMA_NODES_PER_OPERATION) {
    throw new Error(
      `OpenAPI schema expansion exceeded per-operation node limit (${MAX_SCHEMA_NODES_PER_OPERATION})`,
    );
  }
  if (budget.totalNodes > MAX_TOTAL_SCHEMA_NODES) {
    throw new Error(
      `OpenAPI schema expansion exceeded document node limit (${MAX_TOTAL_SCHEMA_NODES})`,
    );
  }
}

export function normalizeApiPath(basePath: string, rawPath: string): string {
  const normalizedBase = stripTrailingSlashes(basePath.trim());
  const normalizedRaw = rawPath.trim();

  let joined: string;
  if (normalizedBase === "" || normalizedBase === "/") {
    joined = normalizedRaw.startsWith("/") ? normalizedRaw : `/${normalizedRaw}`;
  } else {
    const base = normalizedBase.startsWith("/") ? normalizedBase : `/${normalizedBase}`;
    const raw = normalizedRaw.replace(/^\/+/, "");
    joined = raw === "" ? base : `${base}/${raw}`;
  }

  joined = joined.replace(/\/{2,}/g, "/");
  if (!joined.startsWith("/")) {
    joined = `/${joined}`;
  }
  if (joined.length > 1) {
    joined = stripTrailingSlashes(joined);
  }

  return joined.replace(/(^|\/):([A-Za-z_][A-Za-z0-9_]*)/g, "$1{$2}");
}

export async function buildOpenApiIndex(
  rawDoc: Record<string, unknown>,
  options: BuildOpenApiIndexOptions,
): Promise<OpenApiIndex> {
  assertNoExternalReferences(rawDoc);

  const swaggerVersion = rawDoc["swagger"];
  const openapiVersion = rawDoc["openapi"];
  let document: JsonObject;
  const documentWarnings: string[] = [];

  if (swaggerVersion === "2.0") {
    const converted = await convertObj(rawDoc as unknown as Parameters<typeof convertObj>[0], {
      resolve: false,
      resolveInternal: false,
      patch: true,
      warnOnly: true,
    });
    document = converted.openapi as unknown as JsonObject;
    collectS2oWarnings(document, documentWarnings);
  } else if (typeof openapiVersion === "string" && /^3\.\d+/.test(openapiVersion)) {
    document = rawDoc;
  } else {
    throw new Error("Unsupported API document: expected Swagger 2.0 or OpenAPI 3.x");
  }

  const basePath = deriveBasePath(rawDoc, document);
  const paths = document["paths"];
  if (!isPlainObject(paths)) {
    throw new Error("API document is missing a paths object");
  }

  const operations: NormalizedOperation[] = [];
  const byKey = new Map<string, NormalizedOperation>();
  const budget: ExpansionBudget = { operationNodes: 0, totalNodes: 0 };
  let totalDiscovered = 0;
  let skippedOperations = 0;
  const warnings = [...documentWarnings];

  const rawPaths =
    swaggerVersion === "2.0" && isPlainObject(rawDoc["paths"]) ? rawDoc["paths"] : undefined;

  for (const [rawPath, rawPathItemCandidate] of Object.entries(paths)) {
    let pathItem: JsonObject | undefined;
    try {
      pathItem = resolveReferenceObject(rawPathItemCandidate, document);
    } catch (error) {
      warnings.push(
        sanitizeUntrustedText(
          `Skipped path ${rawPath}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      continue;
    }
    if (pathItem === undefined) {
      continue;
    }

    const normalizedPath = normalizeApiPath(basePath, rawPath);
    const pathParameters = Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : [];
    const sourcePathItem =
      rawPaths === undefined ? undefined : safeResolveReferenceObject(rawPaths[rawPath], rawDoc);

    for (const method of HTTP_METHODS) {
      const operationCandidate = pathItem[method.toLowerCase()];
      if (!isPlainObject(operationCandidate)) {
        continue;
      }
      totalDiscovered += 1;

      const resolution = options.resolveTier(method, normalizedPath);
      if (!resolution.allowed) {
        continue;
      }

      budget.operationNodes = 0;
      const operationKey = `${method} ${normalizedPath}`;
      if (byKey.has(operationKey)) {
        skippedOperations += 1;
        warnings.push(
          sanitizeUntrustedText(`Skipped duplicate canonical operation ${operationKey}`),
        );
        continue;
      }
      try {
        const operation = resolveReferenceObject(operationCandidate, document);
        if (operation === undefined) {
          throw new Error("Unable to resolve operation object");
        }
        const normalizedOperation = normalizeOperation(
          document,
          method,
          normalizedPath,
          operation,
          pathParameters,
          buildSwaggerParameterSource(rawDoc, sourcePathItem, method),
          resolution,
          budget,
          warnings,
        );
        operations.push(normalizedOperation);
        byKey.set(normalizedOperation.operationKey, normalizedOperation);
      } catch (error) {
        skippedOperations += 1;
        warnings.push(
          sanitizeUntrustedText(
            `Skipped operation ${method} ${normalizedPath}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
      }
    }
  }

  const info = isPlainObject(document["info"]) ? document["info"] : undefined;
  const title = typeof info?.["title"] === "string" ? info["title"] : undefined;
  const version = typeof info?.["version"] === "string" ? info["version"] : undefined;

  return {
    ...(title !== undefined ? { title } : {}),
    ...(version !== undefined ? { version } : {}),
    basePath,
    totalDiscovered,
    skippedOperations,
    warnings,
    operations,
    byKey,
  };
}

export function getVisibleOperations(
  index: OpenApiIndex,
  permission: PermissionLevel,
): readonly NormalizedOperation[] {
  return permission === "full"
    ? index.operations
    : index.operations.filter((operation) => operation.tier === "readonly");
}

export function toApiCatalog(
  instanceName: string,
  permission: PermissionLevel,
  index: OpenApiIndex,
  filter: ApiCatalogFilter = {},
  secrets: readonly string[] = [],
): ApiCatalog {
  for (const key of Object.keys(filter)) {
    if (!CATALOG_FILTER_KEYS.includes(key)) {
      throw new Error(`Unknown catalog filter key: ${key}`);
    }
  }

  const offset = normalizeCatalogOffset(filter.offset);
  const limit = normalizeCatalogLimit(filter.limit);
  const query = filter.query?.trim().toLowerCase();
  const pathFragment = filter.path?.trim().toLowerCase();
  const category = filter.category?.trim().toLowerCase();
  const tag = filter.tag?.trim().toLowerCase();
  const method = filter.method?.trim().toUpperCase();

  const matched = getVisibleOperations(index, permission).filter((operation) => {
    const entry = toRedactedCatalogEntry(operation, secrets);
    if (method !== undefined && operation.method !== method) {
      return false;
    }
    if (filter.tier !== undefined && operation.tier !== filter.tier) {
      return false;
    }
    if (category !== undefined && entry.category.toLowerCase() !== category) {
      return false;
    }
    if (tag !== undefined && !entry.tags.some((tagEntry) => tagEntry.toLowerCase() === tag)) {
      return false;
    }
    if (pathFragment !== undefined && !entry.path.toLowerCase().includes(pathFragment)) {
      return false;
    }
    if (query !== undefined) {
      const haystack = [entry.path, entry.summary ?? "", entry.category, ...entry.tags].join(
        "\u0000",
      );
      if (!haystack.toLowerCase().includes(query)) {
        return false;
      }
    }
    return true;
  });

  const limitValue = limit ?? matched.length;
  const page = matched.slice(offset, offset + limitValue);

  return {
    instance: instanceName,
    permission,
    totalOperations: getVisibleOperations(index, permission).length,
    matchedOperations: matched.length,
    offset,
    limit: limitValue,
    hasMore: offset + limitValue < matched.length,
    operations: page.map((operation) => toRedactedCatalogEntry(operation, secrets)),
  };
}

export function getApiOperation(
  permission: PermissionLevel,
  index: OpenApiIndex,
  method: string,
  path: string,
  secrets: readonly string[] = [],
): ApiOperation | null {
  const operationKey = `${method.trim().toUpperCase()} ${normalizeApiPath("", path)}`;
  const operation = index.byKey.get(operationKey);
  if (operation === undefined) {
    return null;
  }
  if (permission === "readonly" && operation.tier !== "readonly") {
    return null;
  }
  return redactSecretsInValue(toApiOperation(operation), secrets, redactSchemaText, {
    schemaMetadata: true,
  }) as ApiOperation;
}

export function toSanitizedSchemaDocument(
  instanceName: string,
  permission: PermissionLevel,
  index: OpenApiIndex,
  secrets: readonly string[] = [],
): SanitizedSchemaDocument {
  const operations = getVisibleOperations(index, permission).map(toApiOperation);

  return redactSecretsInValue(
    {
      instance: instanceName,
      permission,
      totalOperations: operations.length,
      operations,
    },
    secrets,
    redactSchemaText,
    { schemaMetadata: true },
  ) as SanitizedSchemaDocument;
}

function toApiOperation(operation: NormalizedOperation): ApiOperation {
  return {
    method: operation.method,
    path: operation.path,
    ...(operation.operationId !== undefined
      ? { operationId: sanitizeUntrustedText(operation.operationId) }
      : {}),
    ...(operation.deprecated !== undefined ? { deprecated: operation.deprecated } : {}),
    ...(operation.summary !== undefined
      ? { summary: sanitizeUntrustedText(operation.summary) }
      : {}),
    ...(operation.description !== undefined
      ? { description: sanitizeUntrustedText(operation.description) }
      : {}),
    tags: operation.tags.map(sanitizeUntrustedText),
    category: operation.category,
    tier: operation.tier,
    parameters: operation.parameters.map(sanitizeParameter),
    ...(operation.requestBodySchema !== undefined
      ? { requestBodySchema: sanitizeSchemaValue(operation.requestBodySchema) }
      : {}),
    requestBodyRequired: operation.requestBodyRequired,
    ...(operation.contentType !== undefined ? { contentType: operation.contentType } : {}),
    ...(operation.contentTypes !== undefined ? { contentTypes: [...operation.contentTypes] } : {}),
    ...(operation.responseSchema !== undefined
      ? { responseSchema: sanitizeSchemaValue(operation.responseSchema) }
      : {}),
    ...(operation.requestContent !== undefined
      ? { requestContent: sanitizeMediaTypes(operation.requestContent) }
      : {}),
    ...(operation.responses !== undefined
      ? { responses: sanitizeResponses(operation.responses) }
      : {}),
  };
}

function toRedactedCatalogEntry(
  operation: NormalizedOperation,
  secrets: readonly string[],
): ApiCatalogEntry {
  return redactSecretsInValue(
    {
      method: operation.method,
      path: operation.path,
      ...(operation.summary !== undefined
        ? { summary: sanitizeUntrustedText(operation.summary) }
        : {}),
      category: operation.category,
      tags: operation.tags.map(sanitizeUntrustedText),
      tier: operation.tier,
      ...(operation.deprecated !== undefined ? { deprecated: operation.deprecated } : {}),
    },
    secrets,
    redactSchemaText,
  ) as ApiCatalogEntry;
}

function normalizeCatalogOffset(value: number | undefined): number {
  if (value === undefined) {
    return 0;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid catalog filter offset: ${String(value)}`);
  }
  return value;
}

function normalizeCatalogLimit(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid catalog filter limit: ${String(value)}`);
  }
  return value;
}
function normalizeOperation(
  document: JsonObject,
  method: HttpMethod,
  path: string,
  operation: JsonObject,
  pathParameters: readonly unknown[],
  swaggerParameterSource: SwaggerParameterSource | undefined,
  resolution: Extract<TierResolution, { readonly allowed: true }>,
  budget: ExpansionBudget,
  warnings: string[],
): NormalizedOperation {
  const summary = typeof operation["summary"] === "string" ? operation["summary"] : undefined;
  const description =
    typeof operation["description"] === "string" ? operation["description"] : undefined;
  const rawOperationId = operation["operationId"];
  const operationId =
    typeof rawOperationId === "string" && rawOperationId.trim() !== "" ? rawOperationId : undefined;
  const deprecated =
    typeof operation["deprecated"] === "boolean" ? operation["deprecated"] : undefined;
  const tags = Array.isArray(operation["tags"])
    ? operation["tags"].filter((tag): tag is string => typeof tag === "string")
    : [];
  const parameters = normalizeParameters(
    document,
    pathParameters,
    Array.isArray(operation["parameters"]) ? operation["parameters"] : [],
    budget,
    method,
    path,
    swaggerParameterSource,
    warnings,
  );
  const requestBody = normalizeRequestBody(document, operation["requestBody"], budget);
  const responses = normalizeResponses(document, operation["responses"], budget);
  const responseSchema = compatibilityResponseSchema(responses);

  return {
    method,
    path,
    operationKey: `${method} ${path}`,
    ...(operationId !== undefined ? { operationId } : {}),
    ...(deprecated !== undefined ? { deprecated } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(description !== undefined ? { description } : {}),
    tags,
    parameters,
    ...(requestBody?.schema !== undefined ? { requestBodySchema: requestBody.schema } : {}),
    requestBodyRequired: requestBody?.required ?? false,
    ...(requestBody?.contentType !== undefined ? { contentType: requestBody.contentType } : {}),
    ...(requestBody?.content !== undefined
      ? { contentTypes: requestBody.content.map((media) => media.contentType) }
      : {}),
    ...(responseSchema !== undefined ? { responseSchema } : {}),
    ...(requestBody?.content !== undefined ? { requestContent: requestBody.content } : {}),
    ...(responses.length > 0 ? { responses } : {}),
    tier: resolution.tier,
    category: resolution.category,
    ...(resolution.redactResponseFields !== undefined
      ? { redactResponseFields: resolution.redactResponseFields }
      : {}),
  };
}

function normalizeParameters(
  document: JsonObject,
  pathParameters: readonly unknown[],
  operationParameters: readonly unknown[],
  budget: ExpansionBudget,
  method: HttpMethod,
  path: string,
  swaggerParameterSource: SwaggerParameterSource | undefined,
  warnings: string[],
): readonly NormalizedParameter[] {
  const merged = new Map<string, NormalizedParameter>();

  for (const [index, candidate] of [...pathParameters, ...operationParameters].entries()) {
    const parameter = resolveReferenceObject(candidate, document);
    if (parameter === undefined) {
      continue;
    }

    const location = parameter["in"];
    const name = parameter["name"];
    if (location === "cookie" && typeof name === "string" && name !== "") {
      warnings.push(
        sanitizeUntrustedText(
          `Unsupported parameter location "cookie" for parameter "${name}" on ${method} ${path}; cookie parameters are not supported`,
        ),
      );
      continue;
    }
    if (
      (location !== "path" && location !== "query" && location !== "header") ||
      typeof name !== "string" ||
      name === ""
    ) {
      continue;
    }

    const description =
      typeof parameter["description"] === "string" ? parameter["description"] : undefined;
    const rawSchema = parameter["schema"];
    const fromPathLevel = index < pathParameters.length;
    const sourceParameter =
      swaggerParameterSource === undefined
        ? undefined
        : findSourceParameter(swaggerParameterSource, parameter, fromPathLevel);
    const selectedContent = selectContent(document, parameter["content"], budget);
    const schema =
      selectedContent?.schema !== undefined
        ? selectedContent.schema
        : rawSchema !== undefined
          ? expandSchema(rawSchema, document, 0, 0, [], budget)
          : buildSchemaFromParameter(parameter);
    const example =
      parameter["example"] !== undefined ? parameter["example"] : selectedContent?.example;
    const examples = isPlainObject(parameter["examples"])
      ? parameter["examples"]
      : selectedContent?.examples;
    const explicitStyle = typeof parameter["style"] === "string" ? parameter["style"] : undefined;
    const collectionFormat =
      typeof sourceParameter?.["collectionFormat"] === "string"
        ? sourceParameter["collectionFormat"]
        : undefined;
    const collectionMapping =
      sourceParameter === undefined
        ? undefined
        : swaggerCollectionMapping(location, collectionFormat ?? "csv");
    const convertedExplode =
      typeof parameter["explode"] === "boolean" ? parameter["explode"] : undefined;
    const style =
      (selectedContent === undefined ? collectionMapping?.style : undefined) ??
      explicitStyle ??
      (selectedContent === undefined
        ? defaultParameterStyle(location, swaggerParameterSource !== undefined)
        : undefined);
    const explode =
      selectedContent !== undefined
        ? undefined
        : (collectionMapping?.explode ??
          convertedExplode ??
          (style === "form" && swaggerParameterSource === undefined));
    const allowReserved =
      location === "query"
        ? typeof parameter["allowReserved"] === "boolean"
          ? parameter["allowReserved"]
          : false
        : undefined;

    merged.set(`${location}\u0000${name}`, {
      name,
      in: location,
      required: location === "path" ? true : parameter["required"] === true,
      ...(description !== undefined ? { description } : {}),
      ...(typeof parameter["deprecated"] === "boolean"
        ? { deprecated: parameter["deprecated"] }
        : {}),
      ...(example !== undefined ? { example } : {}),
      ...(examples !== undefined ? { examples } : {}),
      ...(style !== undefined ? { style } : {}),
      ...(explode !== undefined ? { explode } : {}),
      ...(allowReserved !== undefined ? { allowReserved } : {}),
      ...(selectedContent?.contentType !== undefined
        ? { parameterMediaType: selectedContent.contentType }
        : {}),
      schema,
    });
  }

  return [...merged.values()];
}

interface SwaggerParameterSource {
  readonly document: JsonObject;
  readonly pathParameters: readonly unknown[];
  readonly operationParameters: readonly unknown[];
}

function buildSwaggerParameterSource(
  rawDoc: JsonObject,
  rawPathItem: JsonObject | undefined,
  method: HttpMethod,
): SwaggerParameterSource | undefined {
  if (rawPathItem === undefined) {
    return undefined;
  }
  const rawOperation = safeResolveReferenceObject(rawPathItem[method.toLowerCase()], rawDoc);
  return {
    document: rawDoc,
    pathParameters: Array.isArray(rawPathItem["parameters"]) ? rawPathItem["parameters"] : [],
    operationParameters:
      rawOperation !== undefined && Array.isArray(rawOperation["parameters"])
        ? rawOperation["parameters"]
        : [],
  };
}

function findSourceParameter(
  source: SwaggerParameterSource,
  normalized: JsonObject,
  fromPathLevel: boolean,
): JsonObject | undefined {
  const candidates = fromPathLevel ? source.pathParameters : source.operationParameters;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = safeResolveReferenceObject(candidates[index], source.document);
    if (
      candidate !== undefined &&
      candidate["name"] === normalized["name"] &&
      candidate["in"] === normalized["in"]
    ) {
      return candidate;
    }
  }
  return undefined;
}

function swaggerCollectionMapping(
  location: string,
  collectionFormat: string,
): { readonly style?: string; readonly explode?: boolean } | undefined {
  if (collectionFormat === "multi") {
    return location === "query"
      ? { style: "form", explode: true }
      : { style: "unsupported-collection-multi" };
  }
  if (collectionFormat === "csv") {
    return location === "query"
      ? { style: "form", explode: false }
      : { style: "simple", explode: false };
  }
  if (collectionFormat === "ssv") {
    return location === "query"
      ? { style: "spaceDelimited", explode: false }
      : { style: "unsupported-collection-ssv" };
  }
  if (collectionFormat === "tsv") {
    return location === "query"
      ? { style: "tabDelimited", explode: false }
      : { style: "unsupported-collection-tsv" };
  }
  if (collectionFormat === "pipes") {
    return location === "query"
      ? { style: "pipeDelimited", explode: false }
      : { style: "unsupported-collection-pipes" };
  }
  return undefined;
}

function defaultParameterStyle(location: string, swaggerSource: boolean): string {
  if (location === "query") {
    return "form";
  }
  if (location === "path" || location === "header") {
    return "simple";
  }
  return swaggerSource ? "simple" : "form";
}

function collectS2oWarnings(document: JsonObject, warnings: string[]): void {
  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_DOC_SCAN_DEPTH) {
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        visit(entry, depth + 1);
      }
      return;
    }
    if (!isPlainObject(value)) {
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (key.startsWith("x-s2o-warning") && typeof entry === "string") {
        warnings.push(sanitizeUntrustedText(entry));
      }
      visit(entry, depth + 1);
    }
  };
  visit(document, 0);
}

function buildSchemaFromParameter(parameter: JsonObject): JsonObject {
  const schema: JsonObject = {};
  const keys = [
    "type",
    "format",
    "items",
    "enum",
    "default",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "pattern",
    "uniqueItems",
  ] as const;
  for (const key of keys) {
    const value = parameter[key];
    if (value !== undefined) {
      schema[key] = value;
    }
  }
  if (schema["type"] === undefined) {
    schema["type"] = "string";
  }
  return schema;
}

interface NormalizedRequestBody {
  readonly schema?: JsonSchemaValue;
  readonly required: boolean;
  readonly contentType?: string;
  readonly content?: readonly NormalizedMediaType[];
}

function normalizeRequestBody(
  document: JsonObject,
  rawRequestBody: unknown,
  budget: ExpansionBudget,
): NormalizedRequestBody | undefined {
  const requestBody = resolveReferenceObject(rawRequestBody, document);
  if (requestBody === undefined) {
    return undefined;
  }

  const content = selectAllContent(document, requestBody["content"], budget);
  const selected = content[0];
  return {
    ...(selected?.schema !== undefined ? { schema: selected.schema } : {}),
    required: requestBody["required"] === true,
    ...(selected?.contentType !== undefined ? { contentType: selected.contentType } : {}),
    ...(content.length > 0 ? { content } : {}),
  };
}

const PRIORITY_2XX_STATUSES: readonly string[] = ["200", "201", "202", "203", "204", "206"];

function compatibilityResponseSchema(
  responses: readonly NormalizedResponse[],
): JsonSchemaValue | undefined {
  const statuses = new Map(responses.map((response) => [response.status, response]));
  const other2xx = [...statuses.keys()]
    .filter((status) => /^2\d{2}$/.test(status) && !PRIORITY_2XX_STATUSES.includes(status))
    .sort();
  for (const status of [...PRIORITY_2XX_STATUSES, ...other2xx, "2XX", "default"]) {
    const response = statuses.get(status);
    if (response === undefined) continue;
    if (status === "204") return undefined;
    const selected =
      response.content.find((media) => media.contentType === "application/json") ??
      response.content.find((media) => media.contentType.toLowerCase().endsWith("+json")) ??
      response.content.find((media) => media.contentType === "*/*") ??
      response.content[0];
    if (selected?.schema !== undefined) return selected.schema;
  }
  return undefined;
}

function normalizeResponses(
  document: JsonObject,
  rawResponses: unknown,
  budget: ExpansionBudget,
): readonly NormalizedResponse[] {
  if (!isPlainObject(rawResponses)) return [];
  const result: NormalizedResponse[] = [];
  for (const [status, rawResponse] of Object.entries(rawResponses)) {
    if (!/^(?:[1-5](?:\d\d|[xX]{2})|default)$/.test(status)) continue;
    const response = resolveReferenceObject(rawResponse, document);
    if (response === undefined) continue;
    const description =
      typeof response["description"] === "string" ? response["description"] : undefined;
    const headers: Record<string, JsonSchemaValue> = {};
    if (isPlainObject(response["headers"])) {
      for (const [name, rawHeader] of Object.entries(response["headers"])) {
        const header = resolveReferenceObject(rawHeader, document);
        if (header === undefined) {
          continue;
        }
        const selectedContent = selectContent(document, header["content"], budget);
        headers[name] =
          header["schema"] !== undefined
            ? expandSchema(header["schema"], document, 0, 0, [], budget)
            : selectedContent?.schema !== undefined
              ? selectedContent.schema
              : buildSchemaFromParameter(header);
      }
    }
    result.push({
      status: status.length === 3 ? status.toUpperCase() : status,
      ...(description !== undefined ? { description } : {}),
      content: selectAllContent(document, response["content"], budget),
      headers,
    });
  }
  return result;
}

interface SelectedContent {
  readonly contentType: string;
  readonly schema?: JsonSchemaValue;
  readonly example?: unknown;
  readonly examples?: Readonly<Record<string, unknown>>;
}

function selectContent(
  document: JsonObject,
  rawContent: unknown,
  budget: ExpansionBudget,
): SelectedContent | undefined {
  if (!isPlainObject(rawContent)) {
    return undefined;
  }

  const keys = Object.keys(rawContent);
  const preferred = keys.find(
    (key) => key === "application/json" || key === "*/*" || key.toLowerCase().endsWith("+json"),
  );
  const contentType = preferred ?? keys[0];
  if (contentType === undefined) {
    return undefined;
  }

  const mediaType = rawContent[contentType];
  if (!isPlainObject(mediaType)) {
    return { contentType };
  }
  const example = Object.hasOwn(mediaType, "example") ? mediaType["example"] : undefined;
  const examples = isPlainObject(mediaType["examples"]) ? mediaType["examples"] : undefined;
  const rawSchema = mediaType["schema"];
  if (rawSchema === undefined || (typeof rawSchema !== "boolean" && !isPlainObject(rawSchema))) {
    return {
      contentType,
      ...(example !== undefined ? { example } : {}),
      ...(examples !== undefined ? { examples } : {}),
    };
  }

  return {
    contentType,
    ...(example !== undefined ? { example } : {}),
    ...(examples !== undefined ? { examples } : {}),
    schema: expandSchema(rawSchema, document, 0, 0, [], budget),
  };
}

function selectAllContent(
  document: JsonObject,
  rawContent: unknown,
  budget: ExpansionBudget,
): readonly NormalizedMediaType[] {
  if (!isPlainObject(rawContent)) return [];
  const keys = Object.keys(rawContent).sort((left, right) => {
    const rank = (key: string): number =>
      key === "application/json"
        ? 0
        : key.toLowerCase().endsWith("+json")
          ? 1
          : key === "*/*"
            ? 2
            : 3;
    return rank(left) - rank(right) || left.localeCompare(right);
  });
  const result: NormalizedMediaType[] = [];
  for (const contentType of keys) {
    const rawMediaType = rawContent[contentType];
    if (!isPlainObject(rawMediaType)) {
      result.push({ contentType });
      continue;
    }
    const rawSchema = rawMediaType["schema"];
    const example = rawMediaType["example"];
    const examples = isPlainObject(rawMediaType["examples"]) ? rawMediaType["examples"] : undefined;
    result.push({
      contentType,
      ...(rawSchema !== undefined && (typeof rawSchema === "boolean" || isPlainObject(rawSchema))
        ? { schema: expandSchema(rawSchema, document, 0, 0, [], budget) }
        : {}),
      ...(example !== undefined ? { example } : {}),
      ...(examples !== undefined ? { examples } : {}),
    });
  }
  return result;
}

function resolveReferenceObject(rawValue: unknown, document: JsonObject): JsonObject | undefined {
  let current = rawValue;
  const siblingOverrides: JsonObject[] = [];
  const seen = new Set<string>();

  while (isPlainObject(current)) {
    const reference = current["$ref"];
    if (reference === undefined) {
      let resolved = current;
      for (let index = siblingOverrides.length - 1; index >= 0; index -= 1) {
        resolved = mergeReferencedObject(resolved, siblingOverrides[index] ?? {});
      }
      return resolved;
    }
    if (typeof reference !== "string" || !reference.startsWith("#/")) {
      throw new Error(`Unsupported non-local $ref: ${String(reference)}`);
    }
    if (seen.has(reference)) {
      return undefined;
    }
    seen.add(reference);
    const siblingEntries = Object.entries(current).filter(([key]) => key !== "$ref");
    if (siblingEntries.length > 0) {
      siblingOverrides.push(Object.fromEntries(siblingEntries));
    }
    const target = lookupJsonPointer(document, reference);
    if (target === undefined) {
      throw new Error(`Unable to resolve local $ref: ${reference}`);
    }
    current = target;
  }

  return undefined;
}

function safeResolveReferenceObject(
  rawValue: unknown,
  document: JsonObject,
): JsonObject | undefined {
  try {
    return resolveReferenceObject(rawValue, document);
  } catch {
    return undefined;
  }
}

function mergeReferencedObject(target: JsonObject, siblings: JsonObject): JsonObject {
  const merged: JsonObject = { ...target, ...siblings };
  if (Array.isArray(target["parameters"]) || Array.isArray(siblings["parameters"])) {
    merged["parameters"] = [
      ...(Array.isArray(target["parameters"]) ? target["parameters"] : []),
      ...(Array.isArray(siblings["parameters"]) ? siblings["parameters"] : []),
    ];
  }
  return merged;
}

function expandSchema(
  schema: unknown,
  document: JsonObject,
  refDepth: number,
  structuralDepth: number,
  referenceStack: readonly string[],
  budget: ExpansionBudget,
): JsonSchemaValue {
  if (!isPlainObject(schema)) {
    return typeof schema === "boolean" ? schema : {};
  }
  consumeExpansionNode(budget);
  if (structuralDepth >= MAX_STRUCTURAL_DEPTH) {
    return { type: "object", description: "[Max schema nesting depth exceeded]" };
  }

  const reference = schema["$ref"];
  if (typeof reference === "string") {
    if (!reference.startsWith("#/")) {
      throw new Error(`Unsupported non-local $ref: ${reference}`);
    }

    const name = referenceName(reference);
    if (referenceStack.includes(reference)) {
      return { type: "object", description: `[Circular ref: ${name}]` };
    }
    if (refDepth >= MAX_REF_EXPANSION_DEPTH) {
      return { type: "object", description: `[Max ref depth exceeded: ${name}]` };
    }

    const target = lookupJsonPointer(document, reference);
    if (target === undefined) {
      throw new Error(`Unable to resolve local $ref: ${reference}`);
    }

    const expanded = expandSchema(
      target,
      document,
      refDepth + 1,
      structuralDepth + 1,
      [...referenceStack, reference],
      budget,
    );
    const siblingEntries = Object.entries(schema).filter(([key]) => key !== "$ref");
    if (siblingEntries.length === 0) {
      return expanded;
    }
    const siblings = Object.fromEntries(
      siblingEntries.map(([key, value]) => [
        key,
        expandSchemaEntry(value, document, refDepth, structuralDepth + 1, referenceStack, budget),
      ]),
    );
    if (expanded === false) {
      return false;
    }
    if (expanded === true) {
      return siblings;
    }
    const hasValidationSibling = siblingEntries.some(
      ([key]) => !REF_METADATA_ONLY_SIBLINGS.has(key),
    );
    return hasValidationSibling ? { allOf: [expanded, siblings] } : { ...expanded, ...siblings };
  }

  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      expandSchemaEntry(value, document, refDepth, structuralDepth + 1, referenceStack, budget),
    ]),
  );
}

function expandSchemaEntry(
  value: unknown,
  document: JsonObject,
  refDepth: number,
  structuralDepth: number,
  referenceStack: readonly string[],
  budget: ExpansionBudget,
): unknown {
  if (Array.isArray(value)) {
    consumeExpansionNode(budget);
    if (structuralDepth >= MAX_STRUCTURAL_DEPTH) {
      return [];
    }
    const expanded: unknown[] = [];
    for (const entry of value) {
      expanded.push(
        expandSchemaEntry(entry, document, refDepth, structuralDepth + 1, referenceStack, budget),
      );
    }
    return expanded;
  }
  if (isPlainObject(value)) {
    return expandSchema(value, document, refDepth, structuralDepth, referenceStack, budget);
  }
  consumeExpansionNode(budget);
  return value;
}

function lookupJsonPointer(document: JsonObject, reference: string): unknown {
  if (!reference.startsWith("#/")) {
    return undefined;
  }

  let current: unknown = document;
  for (const rawSegment of reference.slice(2).split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      return undefined;
    }

    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(segment)) {
        return undefined;
      }
      current = current[Number(segment)];
      continue;
    }
    if (!isPlainObject(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function referenceName(reference: string): string {
  const rawName = reference.split("/").at(-1) ?? reference;
  try {
    return decodeURIComponent(rawName).replace(/~1/g, "/").replace(/~0/g, "~");
  } catch {
    return rawName;
  }
}

function assertNoExternalReferences(value: unknown, path = "#", depth = 0): void {
  if (depth > MAX_DOC_SCAN_DEPTH) {
    throw new Error(
      `OpenAPI document nesting depth exceeded limit (${MAX_DOC_SCAN_DEPTH}) at ${path}`,
    );
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      assertNoExternalReferences(entry, `${path}/${index}`, depth + 1);
    });
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }

  const reference = value["$ref"];
  if (reference !== undefined) {
    if (typeof reference !== "string") {
      throw new Error(`Invalid $ref at ${path}: expected a string`);
    }
    if (!reference.startsWith("#/")) {
      throw new Error(`Unsupported non-local $ref at ${path}: ${reference}`);
    }
  }

  for (const [key, entry] of Object.entries(value)) {
    if (key !== "$ref") {
      assertNoExternalReferences(entry, `${path}/${key}`, depth + 1);
    }
  }
}

function deriveBasePath(rawDoc: JsonObject, document: JsonObject): string {
  const rawBasePath = rawDoc["basePath"];
  if (typeof rawBasePath === "string") {
    return normalizeBasePath(rawBasePath);
  }

  const servers = document["servers"];
  if (Array.isArray(servers)) {
    const first = servers[0];
    if (isPlainObject(first) && typeof first["url"] === "string") {
      return normalizeBasePath(first["url"]);
    }
  }
  return "";
}

function normalizeBasePath(value: string): string {
  let path = value.trim();
  if (path === "" || path === "/") {
    return "";
  }

  try {
    const parsed = new URL(path);
    path = parsed.pathname;
  } catch {
    // A path (not an absolute URL) is already usable.
  }

  if (!path.startsWith("/")) {
    path = `/${path}`;
  }
  return stripTrailingSlashes(path);
}

function stripTrailingSlashes(value: string): string {
  const stripped = value.replace(/\/+$/, "");
  if (stripped === "" && value.startsWith("/")) {
    return "/";
  }
  return stripped;
}

function sanitizeParameter(parameter: NormalizedParameter): NormalizedParameter {
  return {
    name: parameter.name,
    in: parameter.in,
    required: parameter.required,
    ...(parameter.description !== undefined
      ? { description: sanitizeUntrustedText(parameter.description) }
      : {}),
    ...(parameter.deprecated !== undefined ? { deprecated: parameter.deprecated } : {}),
    ...(parameter.example !== undefined ? { example: sanitizeValue(parameter.example) } : {}),
    ...(parameter.examples !== undefined
      ? { examples: sanitizeValue(parameter.examples) as Record<string, unknown> }
      : {}),
    ...(parameter.style !== undefined ? { style: sanitizeUntrustedText(parameter.style) } : {}),
    ...(parameter.explode !== undefined ? { explode: parameter.explode } : {}),
    ...(parameter.allowReserved !== undefined ? { allowReserved: parameter.allowReserved } : {}),
    ...(parameter.parameterMediaType !== undefined
      ? { parameterMediaType: sanitizeUntrustedText(parameter.parameterMediaType) }
      : {}),
    schema: sanitizeSchemaValue(parameter.schema),
  };
}

function sanitizeMediaTypes(
  content: readonly NormalizedMediaType[],
): readonly NormalizedMediaType[] {
  return content.map((media) => ({
    contentType: sanitizeUntrustedText(media.contentType),
    ...(media.schema !== undefined ? { schema: sanitizeSchemaValue(media.schema) } : {}),
    ...(media.example !== undefined ? { example: sanitizeValue(media.example) } : {}),
    ...(media.examples !== undefined
      ? { examples: sanitizeValue(media.examples) as Record<string, unknown> }
      : {}),
  }));
}

function sanitizeResponses(
  responses: readonly NormalizedResponse[],
): readonly NormalizedResponse[] {
  return responses.map((response) => ({
    status: response.status,
    ...(response.description !== undefined
      ? { description: sanitizeUntrustedText(response.description) }
      : {}),
    content: sanitizeMediaTypes(response.content),
    headers: Object.fromEntries(
      Object.entries(response.headers).map(([name, schema]) => [name, sanitizeSchemaValue(schema)]),
    ),
  }));
}

function sanitizeSchemaValue(value: unknown): JsonSchemaValue {
  if (!isPlainObject(value)) {
    return typeof value === "boolean" ? value : {};
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, sanitizeValue(entry)]),
  );
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeValue);
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        key === "description" && typeof entry === "string"
          ? sanitizeUntrustedText(entry)
          : sanitizeValue(entry),
      ]),
    );
  }
  return value;
}

function sanitizeUntrustedText(value: string): string {
  let sanitized = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && !isDangerousControlCodePoint(codePoint)) {
      sanitized += character;
    }
  }
  return sanitized;
}

function redactSchemaText(value: string): string {
  return redactSecrets(value);
}

function isDangerousControlCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x00 && codePoint <= 0x08) ||
    codePoint === 0x0b ||
    codePoint === 0x0c ||
    (codePoint >= 0x0e && codePoint <= 0x1f) ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2069) ||
    codePoint === 0xfeff
  );
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
