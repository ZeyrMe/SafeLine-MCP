import type { JsonSchema, NormalizedOperation, NormalizedParameter } from "../types/contracts.js";

/**
 * Query keys are unencoded parameter/property names for the transport to
 * encode. Every value item is already percent-encoded and must be appended
 * verbatim; re-encoding it (for example with URLSearchParams) doubles `%`.
 */
export type PreparedQuery = Record<string, readonly string[]>;

export type ParameterSerializationErrorKind =
  "UNSUPPORTED_SERIALIZATION" | "INVALID_QUERY_PARAMETER";

export class ParameterSerializationError extends Error {
  override readonly name = "ParameterSerializationError";
  readonly kind: ParameterSerializationErrorKind;

  constructor(kind: ParameterSerializationErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface PreparedQueryValues {
  readonly validation: Readonly<Record<string, unknown>>;
  readonly wire: PreparedQuery;
}

interface SchemaHints {
  readonly types: ReadonlySet<string>;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly items?: JsonSchema;
}

const NUMBER_STRING_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const INTEGER_STRING_PATTERN = /^-?(?:0|[1-9]\d*)$/;
const MAX_SCHEMA_HINT_DEPTH = 32;

const RESERVED = new Set([
  ":",
  "/",
  "?",
  "#",
  "[",
  "]",
  "@",
  "!",
  "$",
  "&",
  "'",
  "(",
  ")",
  "*",
  "+",
  ",",
  ";",
  "=",
]);
// URL query/fragment structure remains host-controlled; ? # & = cannot be
// passed as reserved value data through the already-encoded wire channel.
const ALLOW_RESERVED_SAFE = new Set(
  [...RESERVED].filter(
    (character) => character !== "&" && character !== "=" && character !== "#" && character !== "?",
  ),
);
const UNRESERVED_PATTERN = /^[A-Za-z0-9\-._~]$/;

function effectiveParameterStyle(parameter: NormalizedParameter): string {
  if (parameter.style !== undefined) {
    return parameter.style;
  }
  return parameter.in === "query" ? "form" : "simple";
}

function effectiveParameterExplode(parameter: NormalizedParameter, style: string): boolean {
  if (parameter.explode !== undefined) {
    return parameter.explode;
  }
  return style === "form" || style === "deepObject";
}

function queryGuidance(declared: ReadonlyMap<string, NormalizedParameter>): string {
  if (declared.size === 0)
    return "Omit query. This operation declares no query parameters on this instance.";
  if (declared.size <= 8) {
    const names = [...declared.keys()];
    if (names.every((name) => /^[a-z][\w.-]{0,47}$/i.test(name))) {
      return `Declared query parameters: ${names.join(", ")}.`;
    }
  }
  return "Check the query parameters declared by this instance.";
}

export function prepareQueryParameters(
  rawQuery: unknown,
  operation: NormalizedOperation,
): PreparedQueryValues {
  const queryObject = isPlainObject(rawQuery) ? rawQuery : {};
  const declared = new Map<string, NormalizedParameter>();
  for (const parameter of operation.parameters) {
    if (parameter.in === "query") {
      declared.set(parameter.name, parameter);
    }
  }

  for (const key of Object.keys(queryObject)) {
    if (!declared.has(key)) {
      throw new ParameterSerializationError(
        "INVALID_QUERY_PARAMETER",
        `Unknown query parameter "${key}" for ${operation.operationKey}; Query parameter "${key}" is not supported. ${queryGuidance(declared)}`,
      );
    }
  }

  const validation: Record<string, unknown> = {};
  const wire = new Map<string, string[]>();
  for (const parameter of operation.parameters) {
    if (parameter.in !== "query" || !Object.hasOwn(queryObject, parameter.name)) {
      continue;
    }
    const rawValue = queryObject[parameter.name];
    if (rawValue === undefined) {
      continue;
    }
    const valueForValidation =
      parameter.parameterMediaType === undefined
        ? normalizeValueForValidation(parameter.schema, rawValue, 0)
        : rawValue;
    validation[parameter.name] = valueForValidation;
    if (parameter.parameterMediaType !== undefined) {
      wire.set(parameter.name, [serializeContentParameter(parameter, valueForValidation)]);
      continue;
    }
    const style = effectiveParameterStyle(parameter);
    const explode = effectiveParameterExplode(parameter, style);
    for (const [key, values] of serializeQueryParameter(parameter, rawValue, style, explode)) {
      const existing = wire.get(key);
      if (existing === undefined) {
        if (declared.has(key) && key !== parameter.name) {
          throw new ParameterSerializationError(
            "UNSUPPORTED_SERIALIZATION",
            `Serialized query parameter "${parameter.name}" conflicts with declared parameter "${key}"`,
          );
        }
        wire.set(key, [...values]);
      } else {
        throw new ParameterSerializationError(
          "UNSUPPORTED_SERIALIZATION",
          `Serialized query parameter "${parameter.name}" produces duplicate wire key "${key}"`,
        );
      }
    }
  }

  return { validation, wire: Object.fromEntries(wire) };
}

function serializeContentParameter(parameter: NormalizedParameter, rawValue: unknown): string {
  const mediaType = parameter.parameterMediaType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json" && mediaType?.endsWith("+json") !== true) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses unsupported content media type "${parameter.parameterMediaType}"`,
    );
  }
  try {
    const json = JSON.stringify(rawValue);
    if (json === undefined) {
      throw new Error("not JSON serializable");
    }
    return encodeParameterValue(json, false);
  } catch {
    throw new ParameterSerializationError(
      "INVALID_QUERY_PARAMETER",
      `Query parameter "${parameter.name}" must be a finite JSON-serializable value`,
    );
  }
}

export function preparePathParameterValidation(
  parameter: NormalizedParameter,
  rawSegment: string,
): unknown {
  if (parameter.allowReserved === true) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `allowReserved is only supported for query parameters (path parameter "${parameter.name}")`,
    );
  }
  const style = effectiveParameterStyle(parameter);
  if (style !== "simple" && style !== "label" && style !== "matrix") {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Path parameter "${parameter.name}" uses unsupported style "${style}"`,
    );
  }
  const explode = effectiveParameterExplode(parameter, style);
  const hints = schemaHints(parameter.schema, new WeakSet(), 0);
  if (hints.types.has("object") || hints.properties !== undefined) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Object path parameter "${parameter.name}" is not supported`,
    );
  }
  if (hints.types.has("array")) {
    const itemSchema = hints.items;
    if (
      itemSchema !== undefined &&
      (schemaHints(itemSchema, new WeakSet(), 0).types.has("object") ||
        schemaHints(itemSchema, new WeakSet(), 0).properties !== undefined)
    ) {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `Array-of-object path parameter "${parameter.name}" is not supported`,
      );
    }
    return splitPathArray(parameter.name, style, explode, rawSegment).map((value) =>
      normalizeValueForValidation(itemSchema ?? true, decodePathValue(parameter.name, value), 0),
    );
  }
  return normalizeValueForValidation(
    parameter.schema,
    decodePathValue(parameter.name, extractPathScalar(parameter.name, style, explode, rawSegment)),
    0,
  );
}

function decodePathValue(name: string, value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ParameterSerializationError(
      "INVALID_QUERY_PARAMETER",
      `Path parameter "${name}" contains invalid percent encoding`,
    );
  }
}

function assertHeaderParameterSupported(parameter: NormalizedParameter): void {
  const style = effectiveParameterStyle(parameter);
  if (style !== "simple") {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Header parameter "${parameter.name}" uses unsupported style "${style}"`,
    );
  }
  if (parameter.allowReserved === true) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `allowReserved is only supported for query parameters (header parameter "${parameter.name}")`,
    );
  }
}

export function prepareHeaderParameter(
  parameter: NormalizedParameter,
  rawValue: unknown,
): { readonly validation: unknown; readonly value: string } {
  if (parameter.parameterMediaType !== undefined) {
    const mediaType = parameter.parameterMediaType.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType !== "application/json" && mediaType?.endsWith("+json") !== true) {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `Header parameter "${parameter.name}" uses unsupported content media type "${parameter.parameterMediaType}"`,
      );
    }
    try {
      const value = JSON.stringify(rawValue);
      if (value === undefined) throw new Error("not JSON serializable");
      return { validation: rawValue, value };
    } catch {
      throw new ParameterSerializationError(
        "INVALID_QUERY_PARAMETER",
        `Header parameter "${parameter.name}" must be a finite JSON-serializable value`,
      );
    }
  }
  assertHeaderParameterSupported(parameter);
  const hints = schemaHints(parameter.schema, new WeakSet(), 0);
  const value =
    hints.types.has("array") && typeof rawValue === "string" ? rawValue.split(",") : rawValue;
  const validation = normalizeValueForValidation(parameter.schema, value);
  if (Array.isArray(value)) {
    if (value.some((item) => !isWireScalar(item) || item === null)) {
      throw new ParameterSerializationError(
        "INVALID_QUERY_PARAMETER",
        `Header parameter "${parameter.name}" must contain scalar values`,
      );
    }
    return { validation, value: value.map(String).join(",") };
  }
  if (isPlainObject(value)) {
    const explode = effectiveParameterExplode(parameter, "simple");
    const parts: string[] = [];
    for (const [key, entry] of Object.entries(value)) {
      if (!isWireScalar(entry) || entry === null) {
        throw new ParameterSerializationError(
          "INVALID_QUERY_PARAMETER",
          `Header parameter "${parameter.name}" must contain scalar values`,
        );
      }
      parts.push(explode ? `${key}=${String(entry)}` : `${key},${String(entry)}`);
    }
    return { validation, value: parts.join(",") };
  }
  if (!isWireScalar(value) || value === null) {
    throw new ParameterSerializationError(
      "INVALID_QUERY_PARAMETER",
      `Header parameter "${parameter.name}" must be a scalar or an array of scalars`,
    );
  }
  return { validation, value: String(value) };
}

export function normalizeValueForValidation(
  schema: JsonSchema,
  rawValue: unknown,
  depth: number = 0,
): unknown {
  if (depth > MAX_SCHEMA_HINT_DEPTH || rawValue === null || rawValue === undefined) {
    return rawValue;
  }
  const hints = schemaHints(schema, new WeakSet(), 0);
  if (Array.isArray(rawValue)) {
    if (hints.types.has("array") && hints.items !== undefined) {
      return rawValue.map((item) =>
        normalizeValueForValidation(hints.items ?? true, item, depth + 1),
      );
    }
    return rawValue.map((item) => normalizeValueForValidation(schema, item, depth + 1));
  }
  if (isPlainObject(rawValue)) {
    if (hints.types.has("object") || hints.properties !== undefined) {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawValue)) {
        const propertySchema = hints.properties?.[key];
        result[key] =
          propertySchema === undefined
            ? value
            : normalizeValueForValidation(propertySchema, value, depth + 1);
      }
      return result;
    }
    return rawValue;
  }
  if (typeof rawValue === "string") {
    if (hints.types.has("boolean")) {
      if (rawValue === "true") {
        return true;
      }
      if (rawValue === "false") {
        return false;
      }
    }
    const numericType =
      hints.types.has("integer") && !hints.types.has("number") ? "integer" : "number";
    if (hints.types.has("number") || hints.types.has("integer")) {
      const pattern = numericType === "integer" ? INTEGER_STRING_PATTERN : NUMBER_STRING_PATTERN;
      if (pattern.test(rawValue)) {
        const parsed = Number(rawValue);
        if (
          Number.isFinite(parsed) &&
          (numericType !== "integer" || Number.isSafeInteger(parsed))
        ) {
          return parsed;
        }
      }
    }
  }
  return rawValue;
}

function encodeParameterValue(
  value: string,
  allowReserved: boolean,
  forceEncodedCharacters?: ReadonlySet<string>,
): string {
  const result: string[] = [];
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      continue;
    }
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      throw new ParameterSerializationError(
        "INVALID_QUERY_PARAMETER",
        "Value contains an unpaired surrogate and cannot be percent-encoded",
      );
    }
    const allowed =
      (UNRESERVED_PATTERN.test(character) && !forceEncodedCharacters?.has(character)) ||
      (allowReserved &&
        ALLOW_RESERVED_SAFE.has(character) &&
        !forceEncodedCharacters?.has(character));
    if (allowed) {
      result.push(character);
    } else {
      appendUtf8PercentEncoded(result, codePoint);
    }
  }
  return result.join("");
}

function serializeQueryParameter(
  parameter: NormalizedParameter,
  rawValue: unknown,
  style: string,
  explode: boolean,
): readonly (readonly [string, readonly string[]])[] {
  if (
    style !== "form" &&
    style !== "spaceDelimited" &&
    style !== "pipeDelimited" &&
    style !== "tabDelimited" &&
    style !== "deepObject"
  ) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses unsupported style "${style}"`,
    );
  }
  if (style === "spaceDelimited" && explode) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses spaceDelimited with explode=true`,
    );
  }
  if (style === "pipeDelimited" && explode) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses pipeDelimited with explode=true`,
    );
  }
  if (style === "tabDelimited" && explode) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses tabDelimited with explode=true`,
    );
  }
  if (style === "deepObject" && !explode) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses deepObject with explode=false`,
    );
  }
  const allowReserved = parameter.allowReserved === true;
  if (rawValue === null) {
    return [[parameter.name, [""]]];
  }
  if (Array.isArray(rawValue)) {
    if (rawValue.length === 0) {
      return [];
    }
    if (style === "deepObject") {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `deepObject parameter "${parameter.name}" cannot serialize an array`,
      );
    }
    return [
      [
        parameter.name,
        serializeQueryArray(parameter.name, rawValue, style, explode, allowReserved),
      ],
    ];
  }
  if (isPlainObject(rawValue)) {
    return serializeQueryObject(parameter, rawValue, style, explode, allowReserved);
  }
  if (!isWireScalar(rawValue)) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" has an unsupported value type`,
    );
  }
  if (style !== "form") {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses ${style} for a scalar value`,
    );
  }
  return [[parameter.name, [wireScalar(rawValue, allowReserved)]]];
}

function serializeQueryArray(
  name: string,
  rawValues: readonly unknown[],
  style: string,
  explode: boolean,
  allowReserved: boolean,
): readonly string[] {
  const items: string[] = [];
  for (const rawItem of rawValues) {
    if (!isWireScalar(rawItem)) {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `Array query parameter "${name}" contains a non-scalar item`,
      );
    }
    items.push(rawItem === null ? "" : String(rawItem));
  }
  if (style === "form" && explode) {
    return items.map((item) => encodeParameterValue(item, allowReserved));
  }
  if (style === "form") {
    const separator = new Set([","]);
    return [items.map((item) => encodeParameterValue(item, allowReserved, separator)).join(",")];
  }
  if (style === "spaceDelimited") {
    const separator = new Set([" "]);
    return [items.map((item) => encodeParameterValue(item, allowReserved, separator)).join("%20")];
  }
  if (style === "tabDelimited") {
    const separator = new Set(["\t"]);
    return [items.map((item) => encodeParameterValue(item, allowReserved, separator)).join("%09")];
  }
  const separator = new Set(["|"]);
  return [items.map((item) => encodeParameterValue(item, allowReserved, separator)).join("|")];
}

export function serializeConventionalPath(
  operation: NormalizedOperation,
  rawPath: Readonly<Record<string, unknown>>,
): string {
  return operation.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const parameter = operation.parameters.find(
      (candidate) => candidate.in === "path" && candidate.name === name,
    );
    const rawValue = rawPath[name];
    if (
      rawValue === undefined ||
      rawValue === null ||
      rawValue === "" ||
      (typeof rawValue === "object" && !Array.isArray(rawValue))
    ) {
      throw new ParameterSerializationError(
        "INVALID_QUERY_PARAMETER",
        `Path parameter "${name}" for ${operation.operationKey} must be a scalar or an array of scalars`,
      );
    }
    const style = parameter === undefined ? "simple" : effectiveParameterStyle(parameter);
    const explode = parameter === undefined ? false : effectiveParameterExplode(parameter, style);
    const forceEncodedCharacters = style === "label" && explode ? new Set(["."]) : undefined;
    const rawItems = Array.isArray(rawValue) ? rawValue : [rawValue];
    if (rawItems.length === 0 || rawItems.some((item) => !isWireScalar(item) || item === null)) {
      throw new ParameterSerializationError(
        "INVALID_QUERY_PARAMETER",
        `Path parameter "${name}" for ${operation.operationKey} must contain non-empty scalar values`,
      );
    }
    const values = rawItems.map((item) =>
      encodeParameterValue(String(item), false, forceEncodedCharacters),
    );
    if (style === "simple") {
      return values.join(",");
    }
    if (style === "label") {
      return `.${values.join(explode ? "." : ",")}`;
    }
    if (style === "matrix") {
      const encodedName = encodeParameterValue(name, false);
      return explode
        ? values.map((value) => `;${encodedName}=${value}`).join("")
        : `;${encodedName}=${values.join(",")}`;
    }
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Path parameter "${name}" uses unsupported style "${style}"`,
    );
  });
}

function serializeQueryObject(
  parameter: NormalizedParameter,
  rawValue: Readonly<Record<string, unknown>>,
  style: string,
  explode: boolean,
  allowReserved: boolean,
): readonly (readonly [string, readonly string[]])[] {
  const entries = Object.entries(rawValue);
  if (style !== "form" && style !== "deepObject") {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Query parameter "${parameter.name}" uses ${style} for an object value`,
    );
  }
  if (style === "deepObject") {
    const result: [string, readonly string[]][] = [];
    for (const [property, value] of entries) {
      if (!isWireScalar(value)) {
        throw new ParameterSerializationError(
          "UNSUPPORTED_SERIALIZATION",
          `deepObject parameter "${parameter.name}" property "${property}" must be a scalar`,
        );
      }
      result.push([`${parameter.name}[${property}]`, [wireScalar(value, allowReserved)]]);
    }
    return result;
  }
  if (explode) {
    const result: [string, readonly string[]][] = [];
    for (const [property, value] of entries) {
      if (!isWireScalar(value)) {
        throw new ParameterSerializationError(
          "UNSUPPORTED_SERIALIZATION",
          `Exploded object parameter "${parameter.name}" property "${property}" must be a scalar`,
        );
      }
      result.push([property, [wireScalar(value, false)]]);
    }
    return result;
  }
  const comma = new Set([","]);
  const parts: string[] = [];
  for (const [property, value] of entries) {
    if (!isWireScalar(value)) {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `Object parameter "${parameter.name}" property "${property}" must be a scalar`,
      );
    }
    parts.push(encodeParameterValue(property, false));
    parts.push(value === null ? "" : encodeParameterValue(String(value), allowReserved, comma));
  }
  return [[parameter.name, [parts.join(",")]]];
}

function wireScalar(value: string | number | boolean | null, allowReserved: boolean): string {
  if (value === null) {
    return "";
  }
  return encodeParameterValue(String(value), allowReserved);
}

function isWireScalar(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function extractPathScalar(
  name: string,
  style: string,
  explode: boolean,
  rawSegment: string,
): string {
  if (style === "simple") {
    return rawSegment;
  }
  if (style === "label") {
    if (!rawSegment.startsWith(".")) {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `Label path parameter "${name}" must start with "."`,
      );
    }
    return rawSegment.slice(1);
  }
  const values = parseMatrixValues(name, rawSegment);
  if (values.length !== 1) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Matrix path parameter "${name}" must not repeat when it is a scalar (explode=${String(explode)})`,
    );
  }
  return values[0] ?? "";
}

function splitPathArray(
  name: string,
  style: string,
  explode: boolean,
  rawSegment: string,
): readonly string[] {
  if (style === "simple") {
    return rawSegment.split(",");
  }
  if (style === "label") {
    if (!rawSegment.startsWith(".")) {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `Label path parameter "${name}" must start with "."`,
      );
    }
    return rawSegment.slice(1).split(explode ? "." : ",");
  }
  const values = parseMatrixValues(name, rawSegment);
  if (explode) {
    return values;
  }
  if (values.length !== 1) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Matrix path parameter "${name}" must not repeat when explode=false`,
    );
  }
  return (values[0] ?? "").split(",");
}

function parseMatrixValues(name: string, rawSegment: string): readonly string[] {
  if (!rawSegment.startsWith(";")) {
    throw new ParameterSerializationError(
      "UNSUPPORTED_SERIALIZATION",
      `Matrix path parameter "${name}" must start with ";"`,
    );
  }
  const values: string[] = [];
  for (const part of rawSegment.split(";").slice(1)) {
    const separator = part.indexOf("=");
    const key = separator === -1 ? part : part.slice(0, separator);
    if (key !== name) {
      throw new ParameterSerializationError(
        "UNSUPPORTED_SERIALIZATION",
        `Matrix path parameter "${name}" contains unsupported key "${key}"`,
      );
    }
    values.push(separator === -1 ? "" : part.slice(separator + 1));
  }
  return values;
}

function appendUtf8PercentEncoded(result: string[], codePoint: number): void {
  let bytes: readonly number[];
  if (codePoint <= 0x7f) {
    bytes = [codePoint];
  } else if (codePoint <= 0x7ff) {
    bytes = [0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f)];
  } else if (codePoint <= 0xffff) {
    bytes = [0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f)];
  } else {
    bytes = [
      0xf0 | (codePoint >> 18),
      0x80 | ((codePoint >> 12) & 0x3f),
      0x80 | ((codePoint >> 6) & 0x3f),
      0x80 | (codePoint & 0x3f),
    ];
  }
  for (const byte of bytes) {
    result.push(`%${byte.toString(16).toUpperCase().padStart(2, "0")}`);
  }
}

function schemaHints(schema: JsonSchema, ancestors: WeakSet<object>, depth: number): SchemaHints {
  const types = new Set<string>();
  let properties: Record<string, JsonSchema> | undefined;
  let items: JsonSchema | undefined;

  const merge = (hints: SchemaHints): void => {
    for (const type of hints.types) {
      types.add(type);
    }
    if (hints.properties !== undefined) {
      properties = { ...(properties ?? {}), ...hints.properties };
    }
    if (items === undefined && hints.items !== undefined) {
      items = hints.items;
    }
  };

  if (typeof schema === "boolean") {
    return { types };
  }
  if (depth > MAX_SCHEMA_HINT_DEPTH || ancestors.has(schema)) {
    return { types };
  }
  ancestors.add(schema);
  try {
    if (schema["nullable"] === true) {
      types.add("null");
    }
    const rawType = schema["type"];
    if (typeof rawType === "string") {
      types.add(rawType);
    } else if (Array.isArray(rawType)) {
      for (const entry of rawType) {
        if (typeof entry === "string") {
          types.add(entry);
        }
      }
    }
    const rawProperties = schema["properties"];
    if (isPlainObject(rawProperties)) {
      types.add("object");
      const normalized: Record<string, JsonSchema> = {};
      for (const [key, value] of Object.entries(rawProperties)) {
        normalized[key] = asSchema(value);
      }
      properties = normalized;
    }
    const rawItems = schema["items"];
    if (isSchemaValue(rawItems)) {
      types.add("array");
      items = rawItems;
    }
    for (const key of ["allOf", "anyOf", "oneOf"] as const) {
      const branches = schema[key];
      if (!Array.isArray(branches)) {
        continue;
      }
      for (const branch of branches) {
        if (isSchemaValue(branch)) {
          merge(schemaHints(branch, ancestors, depth + 1));
        }
      }
    }
  } finally {
    ancestors.delete(schema);
  }
  return {
    types,
    ...(properties === undefined ? {} : { properties }),
    ...(items === undefined ? {} : { items }),
  };
}

function isSchemaValue(value: unknown): value is JsonSchema {
  return typeof value === "boolean" || isPlainObject(value);
}

function asSchema(value: unknown): JsonSchema {
  return isSchemaValue(value) ? value : {};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
