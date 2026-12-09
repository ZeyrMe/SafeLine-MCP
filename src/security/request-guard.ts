import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type {
  HttpMethod,
  JsonSchema,
  NormalizedOperation,
  OpenApiIndex,
  PermissionLevel,
} from "../types/contracts.js";

export type RequestGuardErrorCode =
  | "INVALID_METHOD"
  | "INVALID_PATH"
  | "PATH_TRAVERSAL"
  | "INVALID_HEADER"
  | "FORBIDDEN_HEADER"
  | "OPERATION_NOT_ALLOWED"
  | "PERMISSION_DENIED"
  | "SCHEMA_VALIDATION_FAILED";

export class RequestGuardError extends Error {
  override readonly name = "RequestGuardError";
  readonly code: RequestGuardErrorCode;

  constructor(code: RequestGuardErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type QueryValue = string | number | boolean | readonly (string | number | boolean)[];

interface ValidatedQuery {
  readonly [key: string]: QueryValue;
}

export interface ValidatedRequest {
  readonly method: HttpMethod;
  readonly templatePath: string;
  readonly resolvedPath: string;
  readonly query: ValidatedQuery;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly operation: NormalizedOperation;
  readonly redactResponseFields?: readonly string[];
}

export interface TierCheckResult {
  readonly allowed: true;
  readonly tier: "readonly" | "full";
  readonly redactResponseFields?: readonly string[];
}

interface TierCheckRejection {
  readonly allowed: false;
  readonly reason: string;
}

export interface ValidateAndPrepareRequestInput {
  readonly request: unknown;
  readonly permission: PermissionLevel;
  readonly index: OpenApiIndex;
  readonly enforceDeclaredHeaders?: boolean;
  readonly allowedTierCheck: (
    method: HttpMethod,
    templatePath: string,
  ) => TierCheckResult | TierCheckRejection;
}

interface RawRequest {
  readonly method: unknown;
  readonly path: unknown;
  readonly query: unknown;
  readonly headers: unknown;
  readonly body: unknown;
}

interface PathTemplate {
  readonly operation: NormalizedOperation;
  readonly literal: boolean;
  readonly segments: readonly string[];
}

const HTTP_METHODS: readonly string[] = ["GET", "POST", "PUT", "DELETE", "PATCH"];
const HEADER_NAME_PATTERN = /^[a-zA-Z0-9-]+$/;
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  "x-slce-api-token",
  "authorization",
  "cookie",
  "host",
  "x-http-method-override",
  "x-method-override",
  "x-http-method",
  "x-original-url",
  "x-rewrite-url",
  "transfer-encoding",
  "content-length",
  "connection",
  "upgrade",
  "proxy-authorization",
]);
function isControlChar(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isControlChar(value.charCodeAt(i))) {
      return true;
    }
  }
  return false;
}

const templateCache = new WeakMap<OpenApiIndex, readonly PathTemplate[]>();
const validatorCache = new Map<NormalizedOperation, PathParamValidator>();
const queryValidatorCache = new Map<NormalizedOperation, QueryValidator>();
const headerValidatorCache = new Map<NormalizedOperation, HeaderValidator>();
const bodyValidatorCache = new Map<NormalizedOperation, BodyValidator>();

interface PathParamValidator {
  readonly validate: ValidateFunction;
  readonly required: readonly string[];
}

interface QueryValidator {
  readonly validate: ValidateFunction;
  readonly known: ReadonlySet<string>;
}

interface HeaderValidator {
  readonly validate: ValidateFunction;
  readonly known: ReadonlyMap<string, NormalizedOperation["parameters"][number]>;
}

interface BodyValidator {
  readonly validate: ValidateFunction;
}

/**
 * Validate an incoming request (method/path/query/headers/body) against the
 * OpenAPI index and permission model, then return the normalized pieces used
 * to dispatch the upstream request.
 */
export function validateAndPrepareRequest(input: ValidateAndPrepareRequestInput): ValidatedRequest {
  const raw = parseRawRequest(input.request);
  const method = parseMethod(raw.method);
  const concretePath = parsePath(raw.path);
  const templates = getTemplates(input.index);
  const match = matchPath(method, concretePath, templates);
  if (match === undefined) {
    throw new RequestGuardError(
      "OPERATION_NOT_ALLOWED",
      `No operation matches ${method} ${concretePath}`,
    );
  }
  const { operation, params } = match;

  const tierResult = input.allowedTierCheck(method, operation.path);
  if (!tierResult.allowed) {
    throw new RequestGuardError(
      "OPERATION_NOT_ALLOWED",
      `Operation ${operation.operationKey} is not allowed: ${tierResult.reason}`,
    );
  }
  if (tierResult.tier === "full" && input.permission !== "full") {
    throw new RequestGuardError(
      "PERMISSION_DENIED",
      `Operation ${operation.operationKey} requires full permission (readonly instance)`,
    );
  }

  const headers = parseHeaders(raw.headers);
  if (input.enforceDeclaredHeaders === true) {
    validateDeclaredHeaders(headers, operation);
  }
  const query = validateQuery(raw.query, operation);
  const pathParams = validatePathParams(params, operation);
  const body = validateBody(raw.body, operation);
  const resolvedPath = interpolatePath(operation.path, pathParams);

  const result: ValidatedRequest = {
    method,
    templatePath: operation.path,
    resolvedPath,
    query,
    headers,
    body,
    operation,
  };
  if (tierResult.redactResponseFields !== undefined) {
    return { ...result, redactResponseFields: tierResult.redactResponseFields };
  }
  return result;
}

function parseRawRequest(request: unknown): RawRequest {
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new RequestGuardError(
      "INVALID_METHOD",
      "Request must be an object with method, path, query, headers, and body",
    );
  }
  return request as RawRequest;
}

function parseMethod(method: unknown): HttpMethod {
  if (typeof method !== "string" || !HTTP_METHODS.includes(method)) {
    throw new RequestGuardError("INVALID_METHOD", `Unsupported HTTP method: ${String(method)}`);
  }
  return method as HttpMethod;
}

function parsePath(path: unknown): string {
  if (typeof path !== "string") {
    throw new RequestGuardError("INVALID_PATH", "Path must be a string");
  }
  if (path.length === 0) {
    throw new RequestGuardError("INVALID_PATH", "Path must not be empty");
  }
  if (!path.startsWith("/")) {
    throw new RequestGuardError("INVALID_PATH", `Path must start with "/" (got "${path}")`);
  }
  if (path.startsWith("//")) {
    throw new RequestGuardError(
      "INVALID_PATH",
      `Protocol-relative or full URL is not allowed (got "${path}")`,
    );
  }
  if (path.includes("?") || path.includes("#")) {
    throw new RequestGuardError(
      "INVALID_PATH",
      `Query string and fragment must not appear in the path (got "${path}")`,
    );
  }
  if (hasControlChar(path)) {
    throw new RequestGuardError(
      "INVALID_PATH",
      `Control characters are not allowed in the path (got "${path}")`,
    );
  }
  if (path.includes("\\")) {
    throw new RequestGuardError(
      "INVALID_PATH",
      `Backslashes are not allowed in the path (got "${path}")`,
    );
  }
  validateDotSegments(path);
  if (path.includes("%")) {
    validatePercentDecoding(path);
  }
  return path;
}

function validatePercentDecoding(path: string): void {
  // Reject backslash / slash / null-byte escapes and any double percent
  // encoding, then walk dot-segments both raw and after one decode pass.
  const lower = path.toLowerCase();
  if (lower.includes("%5c") || lower.includes("%2f") || lower.includes("%00")) {
    throw new RequestGuardError(
      "PATH_TRAVERSAL",
      `Encoded traversal/escape sequences are not allowed (got "${path}")`,
    );
  }
  for (const segment of path.split("/")) {
    if (segment.includes("%25")) {
      throw new RequestGuardError(
        "PATH_TRAVERSAL",
        `Double percent-encoding is not allowed (got "${path}")`,
      );
    }
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new RequestGuardError(
      "INVALID_PATH",
      `Path contains an invalid percent-encoded sequence (got "${path}")`,
    );
  }

  validateDotSegments(path);
  validateDotSegments(decoded);
  if (decoded !== path && hasControlChar(decoded)) {
    throw new RequestGuardError(
      "INVALID_PATH",
      `Decoded path contains control characters (got "${path}")`,
    );
  }
}

function validateDotSegments(path: string): void {
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new RequestGuardError(
        "PATH_TRAVERSAL",
        `Dot segments are not allowed in the path (got "${path}")`,
      );
    }
  }
}

function getTemplates(index: OpenApiIndex): readonly PathTemplate[] {
  const cached = templateCache.get(index);
  if (cached !== undefined) {
    return cached;
  }
  const templates = index.operations.map((operation) => ({
    operation,
    literal: !operation.path.includes("{"),
    segments: operation.path.split("/"),
  }));
  templates.sort((left, right) => {
    if (left.literal !== right.literal) {
      return left.literal ? -1 : 1;
    }
    return right.segments.length - left.segments.length;
  });
  templateCache.set(index, templates);
  return templates;
}

interface PathMatch {
  readonly operation: NormalizedOperation;
  readonly params: ReadonlyMap<string, string>;
}

function matchPath(
  method: HttpMethod,
  concretePath: string,
  templates: readonly PathTemplate[],
): PathMatch | undefined {
  const concreteSegments = concretePath.split("/");
  for (const template of templates) {
    if (template.operation.method !== method) {
      continue;
    }
    if (template.segments.length !== concreteSegments.length) {
      continue;
    }
    const params = new Map<string, string>();
    let matched = true;
    for (let i = 0; i < template.segments.length; i += 1) {
      const templateSegment = template.segments[i] ?? "";
      const concreteSegment = concreteSegments[i] ?? "";
      if (templateSegment.startsWith("{") && templateSegment.endsWith("}")) {
        const name = templateSegment.slice(1, -1);
        if (concreteSegment.length === 0) {
          matched = false;
          break;
        }
        params.set(name, concreteSegment);
        continue;
      }
      if (templateSegment !== concreteSegment) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return { operation: template.operation, params };
    }
  }
  return undefined;
}

function interpolatePath(templatePath: string, params: ReadonlyMap<string, string>): string {
  return templatePath.replace(/\{([^}]+)\}/g, (match: string, name: string) => {
    const value = params.get(name);
    return value ?? match;
  });
}

function parseHeaders(headers: unknown): Record<string, string> {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new RequestGuardError("FORBIDDEN_HEADER", `Header "${name}" is forbidden`);
    }
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new RequestGuardError("INVALID_HEADER", `Invalid header name "${name}"`);
    }
    if (typeof value !== "string") {
      throw new RequestGuardError("INVALID_HEADER", `Header "${name}" must be a string value`);
    }
    if (hasControlChar(value)) {
      throw new RequestGuardError("INVALID_HEADER", `Header "${name}" contains CR, LF, or NUL`);
    }
    result[name] = value;
  }
  return result;
}

function validateQuery(rawQuery: unknown, operation: NormalizedOperation): ValidatedQuery {
  const entries: [string, QueryValue][] = [];
  if (typeof rawQuery === "object" && rawQuery !== null && !Array.isArray(rawQuery)) {
    for (const [key, value] of Object.entries(rawQuery)) {
      entries.push([key, coerceQueryValue(key, value, operation)]);
    }
  }
  const { validate, known } = getQueryValidator(operation);
  const object: Record<string, QueryValue> = Object.fromEntries(entries);
  if (known.size > 0) {
    for (const key of Object.keys(object)) {
      if (!known.has(key)) {
        throw new RequestGuardError(
          "SCHEMA_VALIDATION_FAILED",
          `Unknown query parameter "${key}" for ${operation.operationKey}`,
        );
      }
    }
  }
  if (!validate(object)) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `Query validation failed for ${operation.operationKey}: ${formatErrors(validate)}`,
    );
  }
  return object;
}

function validateDeclaredHeaders(
  headers: Record<string, string>,
  operation: NormalizedOperation,
): void {
  const { validate, known } = getHeaderValidator(operation);
  const values: Record<string, QueryValue> = {};
  for (const [providedName, value] of Object.entries(headers)) {
    const parameter = known.get(providedName.toLowerCase());
    if (parameter === undefined) {
      throw new RequestGuardError(
        "SCHEMA_VALIDATION_FAILED",
        `Header "${providedName}" is not declared for ${operation.operationKey}`,
      );
    }
    const coerced = coerceToSchema(parameter.schema, value);
    values[parameter.name] = coerced ?? value;
  }
  if (!validate(values)) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `Header validation failed for ${operation.operationKey}: ${formatErrors(validate)}`,
    );
  }
}

function getHeaderValidator(operation: NormalizedOperation): HeaderValidator {
  const cached = headerValidatorCache.get(operation);
  if (cached !== undefined) {
    return cached;
  }
  const ajv = createOpenApiAjv();
  const known = new Map<string, NormalizedOperation["parameters"][number]>();
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const parameter of operation.parameters) {
    if (parameter.in !== "header") {
      continue;
    }
    known.set(parameter.name.toLowerCase(), parameter);
    if (parameter.required) {
      required.push(parameter.name);
    }
    properties[parameter.name] = normalizeSchemaForAjv(parameter.schema);
  }
  const validate = ajv.compile<Record<string, QueryValue>>({
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });
  const validator: HeaderValidator = { validate, known };
  headerValidatorCache.set(operation, validator);
  return validator;
}

function coerceQueryValue(key: string, value: unknown, operation: NormalizedOperation): QueryValue {
  if (isQueryScalar(value)) {
    const schema = findParameterSchema(operation, key);
    const coerced = schema === undefined ? undefined : coerceToSchema(schema, value);
    if (coerced !== undefined) {
      return coerced;
    }
    return value;
  }
  if (Array.isArray(value) && value.every((item) => isQueryScalar(item))) {
    return value as readonly (string | number | boolean)[];
  }
  return String(value);
}

function isQueryScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function findParameterSchema(operation: NormalizedOperation, name: string): JsonSchema | undefined {
  for (const parameter of operation.parameters) {
    if (parameter.name === name && parameter.in === "query") {
      return parameter.schema;
    }
  }
  return undefined;
}

function coerceToSchema(schema: JsonSchema, value: unknown): QueryValue | undefined {
  const type = isPlainSchemaObject(schema) ? schema["type"] : undefined;
  const types = Array.isArray(type) ? (type as readonly unknown[]) : [type];
  if (types.includes("number") || types.includes("integer")) {
    if (typeof value === "number") {
      return matchesNumericType(type, value) ? value : undefined;
    }
    if (typeof value === "string" && value.trim().length > 0) {
      const numeric = Number(value);
      return Number.isFinite(numeric) && matchesNumericType(type, numeric) ? numeric : undefined;
    }
    return undefined;
  }
  if (types.includes("boolean")) {
    if (typeof value === "boolean") {
      return value;
    }
    if (value === "true") {
      return true;
    }
    if (value === "false") {
      return false;
    }
  }
  return undefined;
}

function matchesNumericType(type: unknown, numeric: number): boolean {
  if (type === "integer") {
    return Number.isInteger(numeric);
  }
  return Number.isFinite(numeric);
}

function getQueryValidator(operation: NormalizedOperation): QueryValidator {
  const cached = queryValidatorCache.get(operation);
  if (cached !== undefined) {
    return cached;
  }
  const ajv = createOpenApiAjv();
  const known = new Set<string>();
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const parameter of operation.parameters) {
    if (parameter.in !== "query") {
      continue;
    }
    known.add(parameter.name);
    if (parameter.required) {
      required.push(parameter.name);
    }
    const normalizedParamSchema = normalizeSchemaForAjv(parameter.schema);
    // Accept either a scalar matching the declared schema or an array of
    // scalars matching it (repeated query parameters).
    properties[parameter.name] = {
      anyOf: [normalizedParamSchema, { type: "array", items: normalizedParamSchema }],
    };
  }
  const schema = {
    type: "object",
    properties,
    required,
    ...(known.size > 0 ? { additionalProperties: false } : {}),
  };
  const validate = ajv.compile<ValidatedQuery>(schema);
  const validator: QueryValidator = { validate, known };
  queryValidatorCache.set(operation, validator);
  return validator;
}

function validatePathParams(
  params: ReadonlyMap<string, string>,
  operation: NormalizedOperation,
): ReadonlyMap<string, string> {
  const validator = getPathParamValidator(operation);
  const object: Record<string, string | number | boolean> = {};
  for (const [key, rawValue] of params.entries()) {
    const schema = findPathParameterSchema(operation, key);
    object[key] = schema === undefined ? rawValue : coercePathParam(schema, rawValue);
  }
  if (!validator.validate(object)) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `Path parameter validation failed for ${operation.operationKey}: ${formatErrors(validator.validate)}`,
    );
  }
  return params;
}

function findPathParameterSchema(
  operation: NormalizedOperation,
  name: string,
): JsonSchema | undefined {
  for (const parameter of operation.parameters) {
    if (parameter.name === name && parameter.in === "path") {
      return parameter.schema;
    }
  }
  return undefined;
}

function coercePathParam(schema: JsonSchema, rawValue: string): string | number | boolean {
  const type = isPlainSchemaObject(schema) ? schema["type"] : undefined;
  const types = Array.isArray(type) ? (type as readonly unknown[]) : [type];
  if (types.includes("integer") && /^-?\d+$/.test(rawValue)) {
    const parsed = Number(rawValue);
    return Number.isSafeInteger(parsed) ? parsed : rawValue;
  }
  if (types.includes("number") && rawValue.trim().length > 0) {
    const parsed = Number(rawValue);
    return Number.isFinite(parsed) ? parsed : rawValue;
  }
  if (types.includes("boolean")) {
    if (rawValue === "true") {
      return true;
    }
    if (rawValue === "false") {
      return false;
    }
  }
  // Reference validation siblings are expanded as conjunctions. Use their
  // types only as coercion hints; Ajv still checks the complete schema.
  const allOf = isPlainSchemaObject(schema) ? schema["allOf"] : undefined;
  if (Array.isArray(allOf)) {
    for (const branch of allOf) {
      const coerced = coercePathParam(branch as JsonSchema, rawValue);
      if (typeof coerced !== "string") return coerced;
    }
  }
  return rawValue;
}

function getPathParamValidator(operation: NormalizedOperation): PathParamValidator {
  const cached = validatorCache.get(operation);
  if (cached !== undefined) {
    return cached;
  }
  const ajv = createOpenApiAjv();
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const parameter of operation.parameters) {
    if (parameter.in !== "path") {
      continue;
    }
    if (parameter.required) {
      required.push(parameter.name);
    }
    properties[parameter.name] = normalizeSchemaForAjv(parameter.schema);
  }
  // When the operation declares no path parameters there is nothing to
  // check; otherwise validate each extracted param against its schema.
  const validate =
    Object.keys(properties).length === 0
      ? ajv.compile<Record<string, string>>(true)
      : ajv.compile<Record<string, string>>({
          type: "object",
          properties,
          required,
          additionalProperties: false,
        });
  const validator: PathParamValidator = { validate, required };
  validatorCache.set(operation, validator);
  return validator;
}

function validateBody(rawBody: unknown, operation: NormalizedOperation): unknown {
  const missing = rawBody === undefined;
  if (operation.method === "GET" && !missing) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `GET request ${operation.operationKey} must not include a body`,
    );
  }
  if (missing) {
    if (operation.requestBodyRequired) {
      throw new RequestGuardError(
        "SCHEMA_VALIDATION_FAILED",
        `Request body is required for ${operation.operationKey}`,
      );
    }
    return undefined;
  }
  const schema = operation.requestBodySchema;
  if (schema === undefined) {
    // No schema declared: the body is passed through untouched.
    return rawBody;
  }
  const validator = getBodyValidator(operation);
  if (!validator.validate(rawBody)) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `Request body validation failed for ${operation.operationKey}: ${formatErrors(validator.validate)}`,
    );
  }
  return rawBody;
}

function getBodyValidator(operation: NormalizedOperation): BodyValidator {
  const cached = bodyValidatorCache.get(operation);
  if (cached !== undefined) {
    return cached;
  }
  const ajv = createOpenApiAjv();
  const normalizedSchema =
    operation.requestBodySchema === undefined
      ? true
      : normalizeSchemaForAjv(operation.requestBodySchema);
  const validate = ajv.compile(normalizedSchema);
  const validator: BodyValidator = { validate };
  bodyValidatorCache.set(operation, validator);
  return validator;
}

const OPENAPI_ANNOTATION_KEYS: ReadonlySet<string> = new Set([
  "example",
  "examples",
  "xml",
  "externalDocs",
  "discriminator",
  "deprecated",
  "readOnly",
  "writeOnly",
  "collectionFormat",
  "allowEmptyValue",
]);

const RECURSIVE_SCHEMA_KEYS: readonly string[] = [
  "propertyNames",
  "contains",
  "if",
  "then",
  "else",
];
const SINGLE_SCHEMA_KEYS: readonly string[] = [
  "additionalItems",
  "items",
  "additionalProperties",
  "not",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema",
];
const ARRAY_SCHEMA_KEYS: readonly string[] = ["allOf", "anyOf", "oneOf"];

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4_PATTERN = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

function createOpenApiAjv(): Ajv2020 {
  const ajv = new Ajv2020({
    allErrors: true,
    coerceTypes: false,
    allowUnionTypes: true,
    strict: false,
    strictNumbers: true,
  });
  ajv.addFormat("int32", {
    type: "number",
    validate: (value: number) =>
      Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX,
  });
  ajv.addFormat("int64", {
    type: "number",
    validate: (value: number) => Number.isSafeInteger(value),
  });
  ajv.addFormat("float", {
    type: "number",
    validate: (value: number) => Number.isFinite(value),
  });
  ajv.addFormat("double", {
    type: "number",
    validate: (value: number) => Number.isFinite(value),
  });
  ajv.addFormat("byte", true);
  ajv.addFormat("binary", true);
  ajv.addFormat("password", true);
  ajv.addFormat("date", DATE_PATTERN);
  ajv.addFormat("date-time", DATE_TIME_PATTERN);
  ajv.addFormat("uuid", UUID_PATTERN);
  ajv.addFormat("ipv4", IPV4_PATTERN);
  ajv.addFormat("ipv6", true);
  ajv.addFormat("hostname", true);
  ajv.addFormat("email", true);
  ajv.addFormat("uri", true);
  ajv.addFormat("uri-reference", true);
  return ajv;
}

function normalizeSchemaForAjv(
  schema: unknown,
  ancestors: WeakSet<object> = new WeakSet(),
  depth: number = 0,
): Record<string, unknown> | boolean {
  if (typeof schema === "boolean") {
    return schema;
  }
  if (depth > 32 || typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return {};
  }
  if (ancestors.has(schema)) {
    return {};
  }
  ancestors.add(schema);

  try {
    const source = schema as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    const isNullable = source["nullable"] === true;

    // Draft-04 / Swagger 2.0 boolean exclusive bounds pair with minimum/maximum.
    const minimum = source["minimum"];
    const maximum = source["maximum"];
    const rawExclusiveMinimum = source["exclusiveMinimum"];
    const rawExclusiveMaximum = source["exclusiveMaximum"];
    const hasExclusiveMinimum = typeof rawExclusiveMinimum === "boolean" && minimum !== undefined;
    const hasExclusiveMaximum = typeof rawExclusiveMaximum === "boolean" && maximum !== undefined;
    if (hasExclusiveMinimum && rawExclusiveMinimum === true) {
      result["exclusiveMinimum"] = minimum;
    }
    if (hasExclusiveMaximum && rawExclusiveMaximum === true) {
      result["exclusiveMaximum"] = maximum;
    }

    // Draft-07 tuple items arrays become OAS 3.1 / 2020-12 prefixItems, with
    // sibling additionalItems mapped to items.
    const rawItems = source["items"];
    const hasDraft07Tuple = Array.isArray(rawItems) && source["prefixItems"] === undefined;
    if (hasDraft07Tuple) {
      result["prefixItems"] = rawItems.map((item) =>
        normalizeSchemaForAjv(item, ancestors, depth + 1),
      );
      if (source["additionalItems"] !== undefined) {
        result["items"] = normalizeSchemaForAjv(source["additionalItems"], ancestors, depth + 1);
      }
    }

    for (const [key, value] of Object.entries(source)) {
      if (key === "nullable" || key.startsWith("x-") || OPENAPI_ANNOTATION_KEYS.has(key)) {
        continue;
      }
      if (key === "exclusiveMinimum" && hasExclusiveMinimum) {
        continue;
      }
      if (key === "exclusiveMaximum" && hasExclusiveMaximum) {
        continue;
      }
      if (key === "minimum" && hasExclusiveMinimum && rawExclusiveMinimum === true) {
        continue;
      }
      if (key === "maximum" && hasExclusiveMaximum && rawExclusiveMaximum === true) {
        continue;
      }
      if (hasDraft07Tuple && (key === "items" || key === "additionalItems")) {
        continue;
      }
      if (key === "dependencies" && isPlainSchemaObject(value)) {
        const depReq: Record<string, string[]> = isPlainSchemaObject(result["dependentRequired"])
          ? { ...(result["dependentRequired"] as Record<string, string[]>) }
          : {};
        const depSchemas: Record<string, unknown> = isPlainSchemaObject(result["dependentSchemas"])
          ? { ...(result["dependentSchemas"] as Record<string, unknown>) }
          : {};
        for (const [depKey, depVal] of Object.entries(value)) {
          if (Array.isArray(depVal)) {
            depReq[depKey] = depVal.filter((entry): entry is string => typeof entry === "string");
          } else if (isSchemaLike(depVal)) {
            depSchemas[depKey] = normalizeSchemaForAjv(depVal, ancestors, depth + 1);
          }
        }
        if (Object.keys(depReq).length > 0) {
          result["dependentRequired"] = depReq;
        }
        if (Object.keys(depSchemas).length > 0) {
          result["dependentSchemas"] = depSchemas;
        }
        continue;
      }
      if (key === "enum" && Array.isArray(value)) {
        result["enum"] = deduplicateEnum(isNullable ? [...value, null] : value);
        continue;
      }
      if (key === "properties" && isPlainSchemaObject(value)) {
        const normalizedProps: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value)) {
          normalizedProps[propName] = normalizeSchemaForAjv(propSchema, ancestors, depth + 1);
        }
        result["properties"] = normalizedProps;
        continue;
      }
      if (key === "prefixItems" && Array.isArray(value)) {
        result["prefixItems"] = value.map((item) =>
          normalizeSchemaForAjv(item, ancestors, depth + 1),
        );
        continue;
      }
      if (key === "items") {
        result["items"] = normalizeSchemaForAjv(value, ancestors, depth + 1);
        continue;
      }
      if (key === "$defs" || key === "definitions") {
        if (isPlainSchemaObject(value)) {
          const normalizedEntries: Record<string, unknown> = {};
          for (const [entryName, entrySchema] of Object.entries(value)) {
            normalizedEntries[entryName] = normalizeSchemaForAjv(entrySchema, ancestors, depth + 1);
          }
          result[key] = normalizedEntries;
        }
        continue;
      }
      if (
        (key === "patternProperties" || key === "dependentSchemas") &&
        isPlainSchemaObject(value)
      ) {
        const normalizedEntries: Record<string, unknown> = {};
        for (const [entryName, entrySchema] of Object.entries(value)) {
          normalizedEntries[entryName] = normalizeSchemaForAjv(entrySchema, ancestors, depth + 1);
        }
        result[key] = normalizedEntries;
        continue;
      }
      if (RECURSIVE_SCHEMA_KEYS.includes(key) && isSchemaLike(value)) {
        result[key] = normalizeSchemaForAjv(value, ancestors, depth + 1);
        continue;
      }
      if (SINGLE_SCHEMA_KEYS.includes(key) && isSchemaLike(value)) {
        result[key] = normalizeSchemaForAjv(value, ancestors, depth + 1);
        continue;
      }
      if (ARRAY_SCHEMA_KEYS.includes(key) && Array.isArray(value)) {
        result[key] = value.map((branch) => normalizeSchemaForAjv(branch, ancestors, depth + 1));
        continue;
      }
      result[key] = value;
    }

    if (isNullable) {
      const rawType = result["type"];
      if (typeof rawType === "string" && rawType !== "null") {
        result["type"] = [rawType, "null"];
      } else if (Array.isArray(rawType) && !rawType.includes("null")) {
        result["type"] = [...rawType, "null"];
      } else if (rawType === undefined && result["enum"] === undefined) {
        return { anyOf: [result, { type: "null" }] };
      }
    }

    return result;
  } finally {
    ancestors.delete(schema);
  }
}

function isSchemaLike(value: unknown): value is Record<string, unknown> | boolean {
  return isPlainSchemaObject(value) || typeof value === "boolean";
}
function deduplicateEnum(values: readonly unknown[]): unknown[] {
  const unique: unknown[] = [];
  const seenKeys = new Set<string>();
  for (const item of values) {
    const key = canonicalEnumKey(item);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      unique.push(item);
    }
  }
  return unique;
}

function canonicalEnumKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalEnumKey(entry)).join(",")}]`;
  }
  if (isPlainSchemaObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalEnumKey(value[key])}`).join(",")}}`;
  }
  return `${typeof value}:${JSON.stringify(value) ?? String(value)}`;
}

function isPlainSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? [])
    .slice(0, 5)
    .map((error) => `${error.instancePath || "/"} ${error.message ?? "failed"}`)
    .join("; ");
}
