import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type {
  HttpMethod,
  NormalizedOperation,
  OpenApiIndex,
  PermissionLevel,
} from "../types/contracts.js";
import {
  ParameterSerializationError,
  type PreparedQuery,
  prepareHeaderParameter,
  preparePathParameterValidation,
  prepareQueryParameters,
} from "./parameter-serialization.js";

export type RequestGuardErrorCode =
  | "INVALID_METHOD"
  | "INVALID_PATH"
  | "PATH_TRAVERSAL"
  | "INVALID_HEADER"
  | "FORBIDDEN_HEADER"
  | "OPERATION_NOT_ALLOWED"
  | "PERMISSION_DENIED"
  | "SCHEMA_VALIDATION_FAILED"
  | "UNSUPPORTED_SERIALIZATION";

export class RequestGuardError extends Error {
  override readonly name = "RequestGuardError";
  readonly code: RequestGuardErrorCode;
  readonly method?: HttpMethod;
  readonly path?: string;

  constructor(
    code: RequestGuardErrorCode,
    message: string,
    context?: { readonly method: HttpMethod; readonly path: string },
  ) {
    super(message);
    this.code = code;
    if (context !== undefined) {
      this.method = context.method;
      this.path = context.path;
    }
  }
}

export interface ValidatedRequest {
  readonly method: HttpMethod;
  readonly templatePath: string;
  readonly resolvedPath: string;
  readonly query: PreparedQuery;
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
  try {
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
    if (tierResult.tier === "full" && input.permission === "readonly") {
      throw new RequestGuardError(
        "PERMISSION_DENIED",
        `Operation ${operation.operationKey} requires full permission (readonly instance)`,
      );
    }

    const headers = parseHeaders(raw.headers);
    const serializedHeaders = validateDeclaredHeaders(headers, operation);
    const query = validateQuery(raw.query, operation);
    const pathParams = validatePathParams(params, operation);
    const body = validateBody(raw.body, operation);
    const resolvedPath = interpolatePath(operation.path, pathParams);

    const result: ValidatedRequest = {
      method,
      templatePath: operation.path,
      resolvedPath,
      query,
      headers: serializedHeaders,
      body,
      operation,
    };
    if (tierResult.redactResponseFields !== undefined) {
      return { ...result, redactResponseFields: tierResult.redactResponseFields };
    }
    return result;
  } catch (error) {
    if (!(error instanceof RequestGuardError) || error.path !== undefined) throw error;
    const context = requestContext(input.request, input.index);
    throw new RequestGuardError(error.code, error.message, context);
  }
}

function requestContext(
  request: unknown,
  index: OpenApiIndex,
): { readonly method: HttpMethod; readonly path: string } | undefined {
  if (typeof request !== "object" || request === null || !("method" in request)) {
    return undefined;
  }
  const method = (request as { readonly method: unknown }).method;
  if (typeof method !== "string" || !HTTP_METHODS.includes(method)) return undefined;
  const rawPath = "path" in request ? (request as { readonly path: unknown }).path : undefined;
  if (typeof rawPath === "string") {
    const literal = index.byKey.get(`${method} ${rawPath}`);
    if (literal !== undefined) return { method: literal.method, path: literal.path };
    const templates = getTemplates(index);
    const match = matchPath(method as HttpMethod, rawPath, templates);
    if (match !== undefined) return { method: method as HttpMethod, path: match.operation.path };
    return { method: method as HttpMethod, path: rawPath.split(/[?#]/, 1)[0] ?? "/" };
  }
  return { method: method as HttpMethod, path: "/" };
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

function parseHeaders(headers: unknown): Record<string, unknown> {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
    return {};
  }
  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new RequestGuardError("FORBIDDEN_HEADER", `Header "${name}" is forbidden`);
    }
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new RequestGuardError("INVALID_HEADER", `Invalid header name "${name}"`);
    }
    if (typeof value === "string" && hasControlChar(value)) {
      throw new RequestGuardError("INVALID_HEADER", `Header "${name}" contains CR, LF, or NUL`);
    }
    result[name] = value;
  }
  return result;
}

function validateQuery(rawQuery: unknown, operation: NormalizedOperation): PreparedQuery {
  const prepared = guardSerialization(() => prepareQueryParameters(rawQuery, operation), operation);
  const { validate } = getQueryValidator(operation);
  if (!validate(prepared.validation)) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `Query validation failed for ${operation.operationKey}: ${formatErrors(validate)}`,
    );
  }
  return prepared.wire;
}

function validateDeclaredHeaders(
  headers: Record<string, unknown>,
  operation: NormalizedOperation,
): Record<string, string> {
  const { validate, known } = getHeaderValidator(operation);
  const values: Record<string, unknown> = {};
  const serialized: Record<string, string> = {};
  for (const [providedName, value] of Object.entries(headers)) {
    const parameter = known.get(providedName.toLowerCase());
    if (parameter === undefined) {
      throw new RequestGuardError(
        "SCHEMA_VALIDATION_FAILED",
        `Header "${providedName}" is not declared for ${operation.operationKey}`,
      );
    }
    const prepared = guardSerialization(() => prepareHeaderParameter(parameter, value), operation);
    values[parameter.name] = prepared.validation;
    serialized[providedName] = prepared.value;
    if (hasControlChar(prepared.value)) {
      throw new RequestGuardError(
        "INVALID_HEADER",
        `Header "${providedName}" contains CR, LF, or NUL`,
      );
    }
  }
  if (!validate(values)) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `Header validation failed for ${operation.operationKey}: ${formatErrors(validate)}`,
    );
  }
  return serialized;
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
  const validate = ajv.compile<Record<string, unknown>>({
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });
  const validator: HeaderValidator = { validate, known };
  headerValidatorCache.set(operation, validator);
  return validator;
}

function getQueryValidator(operation: NormalizedOperation): QueryValidator {
  const cached = queryValidatorCache.get(operation);
  if (cached !== undefined) {
    return cached;
  }
  const ajv = createOpenApiAjv();
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const parameter of operation.parameters) {
    if (parameter.in !== "query") {
      continue;
    }
    if (parameter.required) {
      required.push(parameter.name);
    }
    const normalizedParamSchema = normalizeSchemaForAjv(parameter.schema);
    properties[parameter.name] = normalizedParamSchema;
  }
  const schema = {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
  const validate = ajv.compile<Record<string, unknown>>(schema);
  const validator: QueryValidator = { validate };
  queryValidatorCache.set(operation, validator);
  return validator;
}

function validatePathParams(
  params: ReadonlyMap<string, string>,
  operation: NormalizedOperation,
): ReadonlyMap<string, string> {
  const validator = getPathParamValidator(operation);
  const object: Record<string, unknown> = {};
  for (const [key, rawValue] of params.entries()) {
    const parameter = findPathParameter(operation, key);
    object[key] =
      parameter === undefined
        ? rawValue
        : guardSerialization(() => preparePathParameterValidation(parameter, rawValue), operation);
  }
  if (!validator.validate(object)) {
    throw new RequestGuardError(
      "SCHEMA_VALIDATION_FAILED",
      `Path parameter validation failed for ${operation.operationKey}: ${formatErrors(validator.validate)}`,
    );
  }
  return params;
}

function findPathParameter(
  operation: NormalizedOperation,
  name: string,
): NormalizedOperation["parameters"][number] | undefined {
  for (const parameter of operation.parameters) {
    if (parameter.name === name && parameter.in === "path") {
      return parameter;
    }
  }
  return undefined;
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

function guardSerialization<T>(action: () => T, operation: NormalizedOperation): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof ParameterSerializationError) {
      throw new RequestGuardError(
        error.kind === "UNSUPPORTED_SERIALIZATION"
          ? "UNSUPPORTED_SERIALIZATION"
          : "SCHEMA_VALIDATION_FAILED",
        `${error.message} (${operation.operationKey})`,
      );
    }
    throw error;
  }
}
