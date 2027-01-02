import { localExecutionError } from "../execution/results.js";
import type { ApiOperation } from "../types/contracts.js";

// A capability always binds one exact reviewed GET. No fallback between versions.
const paths = {
  "sites.list": "/api/open/site",
  "sites.get": "/api/open/site/{id}",
  "events.list": "/api/open/events",
  "rules.list": "/api/open/skynet/rule",
  "system.arch": "/api/open/system/arch",
  "statistics.attackBasic": "/api/stat/basic/attack",
  "statistics.attackAdvanced": "/api/stat/advance/attack",
} as const;

export type OperationLookup = (method: string, path: string) => ApiOperation | null;

type Row = Record<string, unknown>;
function object(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readOperation(lookup: OperationLookup, path: string) {
  const op = lookup("GET", path);
  if (op?.method !== "GET" || op.path !== path || op.tier !== "readonly" || op.requestBodyRequired)
    return null;
  return op;
}

// Shorthands accept typed queries, except sites.get which takes a numeric ID.
// Versions requiring additional inputs can still use the underlying request API.
function supportsHelper(op: ApiOperation) {
  if (op.path === paths["sites.get"]) {
    const id = op.parameters.find((p) => p.in === "path" && p.name === "id");
    return (
      object(id?.schema) &&
      id.schema["type"] === "integer" &&
      op.parameters.every((p) => !p.required || p === id)
    );
  }
  return op.parameters.every((p) => !p.required || p.in === "query");
}

// Swagger envelopes often declare data: {} and refine it in a sibling allOf.
// A union, conflicting declaration or unknown shape cannot prove a paging contract.
function declarations(schema: unknown, path: string[], depth = 0): unknown[] {
  if (!object(schema) || depth > 12 || schema["oneOf"] || schema["anyOf"] || schema["$ref"])
    return [false];
  const parts = schema["allOf"];
  const found: unknown[] = Array.isArray(parts)
    ? parts.flatMap((part) => declarations(part, path, depth + 1))
    : [];
  const [key, ...rest] = path;
  if (key === undefined) {
    if (schema["type"] !== undefined) found.push(schema["type"]);
  } else {
    if (schema["type"] !== undefined && schema["type"] !== "object") return [false];
    const properties = schema["properties"];
    if (object(properties) && Object.hasOwn(properties, key))
      found.push(...declarations(properties[key], rest, depth + 1));
  }
  return found;
}

const listKeys = ["data", "nodes", "items", "list"];
function defaultPageSize(op: ApiOperation): number | undefined {
  if (
    op.path !== paths["events.list"] ||
    !declares(op.responseSchema, ["data", "nodes"], "array") ||
    !declares(op.responseSchema, ["data", "total"], "integer")
  )
    return undefined;
  let size = 20;
  for (const name of ["page", "page_size"]) {
    const param = op.parameters.find((p) => p.in === "query" && p.name === name);
    const schema = param?.schema;
    if (
      !object(schema) ||
      schema["type"] !== "integer" ||
      schema["minimum"] !== 1 ||
      param?.parameterMediaType ||
      [
        "oneOf",
        "anyOf",
        "allOf",
        "enum",
        "const",
        "multipleOf",
        "exclusiveMinimum",
        "exclusiveMaximum",
      ].some((key) => key in schema)
    )
      return undefined;
    const max = schema["maximum"];
    if (max !== undefined) {
      if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1) return undefined;
      if (name === "page_size") size = Math.min(size, max);
    }
  }
  return size;
}

function declares(schema: unknown, path: string[], type: string) {
  const types = declarations(schema, path);
  return types.length > 0 && types.every((value) => value === type);
}

export function capabilities(lookup: OperationLookup) {
  return Object.fromEntries(
    Object.entries(paths).map(([name, path]) => {
      const op = readOperation(lookup, path);
      if (!op || !supportsHelper(op)) return [name, { available: false }];
      const size = defaultPageSize(op);
      return [
        name,
        {
          available: true,
          method: op.method,
          path,
          pagination: size !== undefined,
          ...(size === undefined ? {} : { defaultPageSize: size }),
          required: op.parameters.filter((p) => p.required).map((p) => `${p.in}.${p.name}`),
        },
      ];
    }),
  );
}

export function prepareRead(input: unknown, lookup: OperationLookup) {
  const unavailable = () =>
    localExecutionError(
      "capability_unavailable",
      "Read capability unavailable for this instance or input. Check safeline.capabilities() and inspect the operation in search for supported parameters.",
    );
  if (
    !object(input) ||
    Object.keys(input).some(
      (key) =>
        ![
          "method",
          "path",
          "query",
          "headers",
          "requestApproval",
          "capability",
          "id",
          "pagination",
        ].includes(key),
    )
  )
    throw unavailable();
  const { capability, id, pagination, ...request } = input;
  let path = request["path"];
  if (capability !== undefined) {
    if (
      typeof capability !== "string" ||
      !Object.hasOwn(paths, capability) ||
      path !== undefined ||
      request["method"] !== undefined
    )
      throw unavailable();
    path = paths[capability as keyof typeof paths];
  } else if (request["method"] !== "GET") throw unavailable();
  if (typeof path !== "string") throw unavailable();
  const op = readOperation(lookup, path);
  if (!op || (capability !== undefined && !supportsHelper(op))) throw unavailable();
  if (path === paths["sites.get"]) {
    if (capability !== "sites.get" || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
      throw unavailable();
    path = path.replace("{id}", String(id));
  } else if (id !== undefined || path.includes("{")) throw unavailable();
  if (pagination !== undefined) {
    if (!supportsHelper(op) || defaultPageSize(op) === undefined || !object(pagination))
      throw unavailable();
    const { page, pageSize } = pagination;
    const query = request["query"] ?? {};
    if (
      !object(query) ||
      "page" in query ||
      "page_size" in query ||
      typeof page !== "number" ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      typeof pageSize !== "number" ||
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1
    ) {
      throw localExecutionError(
        "invalid_pagination",
        "Use positive page and pageSize without page or page_size in query",
      );
    }
    request["query"] = { ...query, page, page_size: pageSize };
  }
  return { op, request: { ...request, method: "GET", path } };
}

export function normalizeRead(op: ApiOperation, value: unknown) {
  const unknown = { kind: "unrecognized", value };
  const schema = op.responseSchema;
  const hasSchema =
    schema !== undefined && schema !== true && (!object(schema) || Object.keys(schema).length > 0);
  if (Array.isArray(value)) {
    if (hasSchema && !declares(schema, [], "array")) return unknown;
    return { kind: "collection", items: value };
  }
  if (!object(value)) {
    const type = value === null ? "null" : typeof value;
    if (
      hasSchema &&
      !declares(schema, [], type) &&
      !(Number.isInteger(value) && declares(schema, [], "integer"))
    )
      return unknown;
    return { kind: "scalar", value };
  }
  const payload = object(value["data"]) ? value["data"] : value;
  const nested = payload !== value;
  const keys = listKeys.filter((key) => Array.isArray(payload[key]));
  const key = keys[0];
  if (
    !key ||
    keys.length !== 1 ||
    (nested && ("total" in value || listKeys.some((key) => Array.isArray(value[key]))))
  )
    return unknown;
  const prefix = nested ? ["data"] : [];
  const knownEnvelope =
    nested &&
    ((op.path === paths["events.list"] && key === "nodes") ||
      (op.path === paths["sites.list"] && key === "data"));
  if (hasSchema) {
    if (!declares(schema, [...prefix, key], "array")) return unknown;
  } else if (!knownEnvelope && !(key === "data" && !nested && ("err" in value || "msg" in value)))
    return unknown;
  const { [key]: items, total, ...metadata } = payload;
  if (
    total !== undefined &&
    (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
  )
    return unknown;
  const envelope = nested
    ? Object.fromEntries(Object.entries(value).filter(([name]) => name !== "data"))
    : {};
  return {
    kind: "collection",
    items,
    field: key,
    nested,
    ...(total === undefined ? {} : { total }),
    metadata,
    envelope,
  };
}
