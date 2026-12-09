import { convertObj } from "swagger2openapi";
import type {
  ApiCatalog,
  ApiCatalogEntry,
  ApiCatalogFilter,
  ApiOperation,
  HttpMethod,
  NormalizedOperation,
  NormalizedParameter,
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

  for (const [rawPath, rawPathItem] of Object.entries(paths)) {
    if (!isPlainObject(rawPathItem)) {
      continue;
    }
    const normalizedPath = normalizeApiPath(basePath, rawPath);
    const pathParameters = Array.isArray(rawPathItem["parameters"])
      ? rawPathItem["parameters"]
      : [];

    for (const method of HTTP_METHODS) {
      const operation = rawPathItem[method.toLowerCase()];
      if (!isPlainObject(operation)) {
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
        const normalizedOperation = normalizeOperation(
          document,
          method,
          normalizedPath,
          operation,
          pathParameters,
          resolution,
          budget,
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
    if (method !== undefined && operation.method !== method) {
      return false;
    }
    if (filter.tier !== undefined && operation.tier !== filter.tier) {
      return false;
    }
    if (category !== undefined && operation.category.toLowerCase() !== category) {
      return false;
    }
    if (tag !== undefined && !operation.tags.some((entry) => entry.toLowerCase() === tag)) {
      return false;
    }
    if (pathFragment !== undefined && !operation.path.toLowerCase().includes(pathFragment)) {
      return false;
    }
    if (query !== undefined) {
      const haystack = [
        operation.path,
        operation.summary ?? "",
        operation.category,
        ...operation.tags,
      ].join("\u0000");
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
    operations: page.map(toApiCatalogEntry),
  };
}

export function getApiOperation(
  permission: PermissionLevel,
  index: OpenApiIndex,
  method: string,
  path: string,
): ApiOperation | null {
  const operationKey = `${method.trim().toUpperCase()} ${normalizeApiPath("", path)}`;
  const operation = index.byKey.get(operationKey);
  if (operation === undefined) {
    return null;
  }
  if (permission === "readonly" && operation.tier !== "readonly") {
    return null;
  }
  return toApiOperation(operation);
}

export function toSanitizedSchemaDocument(
  instanceName: string,
  permission: PermissionLevel,
  index: OpenApiIndex,
): SanitizedSchemaDocument {
  const operations = getVisibleOperations(index, permission).map(toApiOperation);

  return {
    instance: instanceName,
    permission,
    totalOperations: operations.length,
    operations,
  };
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
    ...(operation.responseSchema !== undefined
      ? { responseSchema: sanitizeSchemaValue(operation.responseSchema) }
      : {}),
  };
}

function toApiCatalogEntry(operation: NormalizedOperation): ApiCatalogEntry {
  return {
    method: operation.method,
    path: operation.path,
    ...(operation.summary !== undefined
      ? { summary: sanitizeUntrustedText(operation.summary) }
      : {}),
    category: operation.category,
    tags: operation.tags.map(sanitizeUntrustedText),
    tier: operation.tier,
    ...(operation.deprecated !== undefined ? { deprecated: operation.deprecated } : {}),
  };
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
  resolution: Extract<TierResolution, { readonly allowed: true }>,
  budget: ExpansionBudget,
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
  );
  const requestBody = normalizeRequestBody(document, operation["requestBody"], budget);
  const responseSchema = normalizeResponseSchema(document, operation["responses"], budget);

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
    ...(responseSchema !== undefined ? { responseSchema } : {}),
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
): readonly NormalizedParameter[] {
  const merged = new Map<string, NormalizedParameter>();

  for (const candidate of [...pathParameters, ...operationParameters]) {
    const parameter = resolveReferenceObject(candidate, document);
    if (parameter === undefined) {
      continue;
    }

    const location = parameter["in"];
    const name = parameter["name"];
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
    const schema =
      rawSchema !== undefined
        ? expandSchema(rawSchema, document, 0, 0, [], budget)
        : buildSchemaFromParameter(parameter);

    merged.set(`${location}\u0000${name}`, {
      name,
      in: location,
      required: location === "path" ? true : parameter["required"] === true,
      ...(description !== undefined ? { description } : {}),
      schema,
    });
  }

  return [...merged.values()];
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

  const selected = selectContent(document, requestBody["content"], budget);
  return {
    ...(selected?.schema !== undefined ? { schema: selected.schema } : {}),
    required: requestBody["required"] === true,
    ...(selected?.contentType !== undefined ? { contentType: selected.contentType } : {}),
  };
}

const PRIORITY_2XX_STATUSES: readonly string[] = ["200", "201", "202", "203", "204", "206"];

function normalizeResponseSchema(
  document: JsonObject,
  rawResponses: unknown,
  budget: ExpansionBudget,
): JsonSchemaValue | undefined {
  if (!isPlainObject(rawResponses)) {
    return undefined;
  }

  const other2xx = Object.keys(rawResponses)
    .filter((status) => /^2\d{2}$/.test(status) && !PRIORITY_2XX_STATUSES.includes(status))
    .sort();
  const statuses = [...PRIORITY_2XX_STATUSES, ...other2xx, "2XX", "2xx", "default"];
  for (const status of statuses) {
    const response = resolveReferenceObject(rawResponses[status], document);
    if (response === undefined) {
      continue;
    }
    if (status === "204") {
      return undefined;
    }
    const selected = selectContent(document, response["content"], budget);
    if (selected?.schema !== undefined) {
      return selected.schema;
    }
  }
  return undefined;
}

interface SelectedContent {
  readonly contentType: string;
  readonly schema?: JsonSchemaValue;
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
  const rawSchema = mediaType["schema"];
  if (rawSchema === undefined || (typeof rawSchema !== "boolean" && !isPlainObject(rawSchema))) {
    return { contentType };
  }

  return {
    contentType,
    schema: expandSchema(rawSchema, document, 0, 0, [], budget),
  };
}

function resolveReferenceObject(rawValue: unknown, document: JsonObject): JsonObject | undefined {
  let current = rawValue;
  const seen = new Set<string>();

  while (isPlainObject(current)) {
    const reference = current["$ref"];
    if (reference === undefined) {
      return current;
    }
    if (typeof reference !== "string" || !reference.startsWith("#/")) {
      throw new Error(`Unsupported non-local $ref: ${String(reference)}`);
    }
    if (seen.has(reference)) {
      return undefined;
    }
    seen.add(reference);

    const resolved = lookupJsonPointer(document, reference);
    if (resolved === undefined) {
      throw new Error(`Unable to resolve local $ref: ${reference}`);
    }
    current = resolved;
  }

  return undefined;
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
    schema: sanitizeSchemaValue(parameter.schema),
  };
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
