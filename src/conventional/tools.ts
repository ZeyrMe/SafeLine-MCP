import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { redactCredentialPatterns, redactSecretsInValue } from "../security/redact.js";
import type {
  ApiOperation,
  HttpMethod,
  InstanceOperationSnapshot,
  JsonSchema,
} from "../types/contracts.js";

type JsonObject = Record<string, unknown>;

interface ConventionalInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, JsonObject>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

interface ConventionalToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export interface ConventionalToolDefinition {
  readonly name: string;
  readonly operationKey: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: ConventionalInputSchema;
  readonly annotations: ConventionalToolAnnotations;
  readonly supportingInstances: readonly string[];
}

interface OperationVariant {
  readonly instanceName: string;
  readonly instanceOrder: number;
  readonly operation: ApiOperation;
}

interface ParameterVariant {
  readonly instanceName: string;
  readonly parameter: ApiOperation["parameters"][number];
}

const SCHEMA_MERGE_KEYS: ReadonlySet<string> = new Set([
  "default",
  "example",
  "type",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "multipleOf",
  "pattern",
  "format",
  "uniqueItems",
  "properties",
  "required",
  "items",
  "prefixItems",
  "additionalProperties",
  "allOf",
  "anyOf",
  "oneOf",
]);

const TOOL_METADATA_ANNOTATION_KEYS = new Set(["default", "example"]);

export function buildConventionalTools(
  snapshots: readonly InstanceOperationSnapshot[],
  secrets: readonly string[] = [],
): readonly ConventionalToolDefinition[] {
  const instanceNames = snapshots.map((snapshot) => snapshot.name);
  const loadedNames = snapshots
    .filter((snapshot) => snapshot.docsStatus === "loaded" && snapshot.operations !== undefined)
    .map((snapshot) => snapshot.name);
  const multiInstance = snapshots.length > 1;
  const groups = collectOperationVariants(snapshots);
  const operationKeys = [...groups.keys()].sort(compareStrings);
  const usedNames = new Set<string>();

  const tools: ConventionalToolDefinition[] = [];
  for (const operationKey of operationKeys) {
    const variants = groups.get(operationKey);
    if (variants === undefined || variants.length === 0) {
      continue;
    }
    const name = createToolName(operationKey, usedNames);
    usedNames.add(name);
    tools.push(
      buildTool({
        name,
        variants,
        loadedNames,
        instanceNames,
        multiInstance,
      }),
    );
  }
  return tools.map((tool) => redactToolMetadata(tool, secrets));
}

function redactToolMetadata(
  tool: ConventionalToolDefinition,
  secrets: readonly string[],
): ConventionalToolDefinition {
  const redact = (value: unknown): unknown =>
    redactSecretsInValue(value, secrets, redactPublicationText, { schemaMetadata: true });
  const properties = Object.fromEntries(
    Object.entries(tool.inputSchema.properties).map(([key, value]) => {
      if (key === "body") {
        return [key, redact(value) as JsonObject];
      }
      const nested = value["properties"];
      if (typeof nested !== "object" || nested === null || Array.isArray(nested)) {
        return [key, redact(value) as JsonObject];
      }
      const schemaProperties = Object.fromEntries(
        Object.entries(nested).map(([name, schema]) => {
          if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
            return [name, redact(schema)];
          }
          const annotations = Object.fromEntries(
            Object.entries(schema).filter(([annotation]) =>
              TOOL_METADATA_ANNOTATION_KEYS.has(annotation),
            ),
          );
          return [
            name,
            redact({ ...schema, ...(redact(annotations) as JsonObject) }) as JsonObject,
          ];
        }),
      );
      return [key, { ...value, properties: schemaProperties }];
    }),
  );
  return {
    ...tool,
    title: redact(tool.title) as string,
    description: redact(tool.description) as string,
    inputSchema: { ...tool.inputSchema, properties },
    annotations: { ...tool.annotations, title: redact(tool.annotations.title) as string },
  };
}

function redactPublicationText(text: string): string {
  return redactCredentialPatterns(text, "[REDACTED]");
}

export function mergeJsonSchemas(schemas: readonly JsonSchema[]): JsonSchema {
  const normalized = schemas.map(normalizeSchemaValue);
  if (normalized.length === 0) {
    return {};
  }
  if (normalized.some((schema) => schema === true)) {
    return {};
  }

  const objects = normalized.filter((schema): schema is JsonObject => typeof schema === "object");
  if (objects.length === 0) {
    return false;
  }
  if (objects.length === 1) {
    return normalizeDiscoverySchema(objects[0] ?? {});
  }

  const merged: JsonObject = {};
  mergeTypes(merged, objects);
  mergeEnums(merged, objects);
  if (objects.some((schema) => schema["nullable"] === true)) {
    merged["nullable"] = true;
  }
  mergeBound(merged, objects, "minimum", Math.min);
  mergeBound(merged, objects, "maximum", Math.max);
  mergeBound(merged, objects, "exclusiveMinimum", Math.min);
  mergeBound(merged, objects, "exclusiveMaximum", Math.max);
  mergeBound(merged, objects, "minLength", Math.min);
  mergeBound(merged, objects, "maxLength", Math.max);
  mergeBound(merged, objects, "minItems", Math.min);
  mergeBound(merged, objects, "maxItems", Math.max);
  mergeBound(merged, objects, "minProperties", Math.min);
  mergeBound(merged, objects, "maxProperties", Math.max);
  mergeEqualScalar(merged, objects, "multipleOf");
  mergeEqualScalar(merged, objects, "pattern");
  mergeEqualScalar(merged, objects, "format");
  if (objects.every((schema) => schema["uniqueItems"] === true)) {
    merged["uniqueItems"] = true;
  }

  mergeProperties(merged, objects);
  mergeRequired(merged, objects);
  mergeItems(merged, objects);

  const additionalProperties = objects.map((schema) => schema["additionalProperties"]);
  if (
    additionalProperties.every(
      (value) =>
        value !== undefined && canonicalJson(value) === canonicalJson(additionalProperties[0]),
    )
  ) {
    merged["additionalProperties"] = cloneJson(additionalProperties[0]);
  }

  for (const keyword of ["prefixItems", "allOf", "anyOf", "oneOf"] as const) {
    const values = objects.map((schema) => schema[keyword]);
    if (
      values.every(
        (value) => value !== undefined && canonicalJson(value) === canonicalJson(values[0]),
      )
    ) {
      merged[keyword] = cloneJson(values[0]);
    }
  }

  return normalizeDiscoverySchema(merged);
}

export function chooseShorterDescription(positive: string, negative: string): string {
  return Buffer.byteLength(positive, "utf8") <= Buffer.byteLength(negative, "utf8")
    ? positive
    : negative;
}

function collectOperationVariants(
  snapshots: readonly InstanceOperationSnapshot[],
): Map<string, OperationVariant[]> {
  const groups = new Map<string, OperationVariant[]>();
  snapshots.forEach((snapshot, instanceOrder) => {
    for (const operation of snapshot.operations ?? []) {
      const key = `${operation.method} ${operation.path}`;
      const variants = groups.get(key);
      const variant = { instanceName: snapshot.name, instanceOrder, operation };
      if (variants === undefined) {
        groups.set(key, [variant]);
      } else {
        variants.push(variant);
      }
    }
  });
  return groups;
}

function buildTool(input: {
  readonly name: string;
  readonly variants: readonly OperationVariant[];
  readonly loadedNames: readonly string[];
  readonly instanceNames: readonly string[];
  readonly multiInstance: boolean;
}): ConventionalToolDefinition {
  const { variants } = input;
  const first = variants[0];
  if (first === undefined) {
    throw new Error("Cannot build a conventional tool without an operation variant");
  }
  const supportingNames = variants.map((variant) => variant.instanceName);
  const supportingSet = new Set(supportingNames);
  const unavailableNames = input.loadedNames.filter((name) => !supportingSet.has(name));

  const properties: Record<string, JsonObject> = {};
  properties["instance"] = instanceSchema(input.instanceNames, input.multiInstance);

  const pathParameters = groupParameters(variants, "path");
  const queryParameters = groupParameters(variants, "query");
  const headerParameters = groupParameters(variants, "header");
  const topLevelRequired: string[] = [];
  const templateNames = pathTemplateNames(first.operation.path);

  if (pathParameters.size > 0 || templateNames.length > 0) {
    const group = buildParameterGroup(pathParameters, supportingNames, true, templateNames);
    properties["path"] = group.schema;
    if (group.required) {
      topLevelRequired.push("path");
    }
  }
  if (queryParameters.size > 0) {
    const group = buildParameterGroup(queryParameters, supportingNames, false);
    properties["query"] = group.schema;
    if (group.required) {
      topLevelRequired.push("query");
    }
  }
  if (headerParameters.size > 0) {
    const group = buildParameterGroup(headerParameters, supportingNames, false);
    properties["headers"] = group.schema;
    if (group.required) {
      topLevelRequired.push("headers");
    }
  }

  const body = buildBody(variants);
  if (body !== undefined) {
    properties["body"] = body.schema;
    if (body.required) {
      topLevelRequired.push("body");
    }
  }
  properties["truncate"] = {
    type: "boolean",
    description: "Apply the standard structured output limits (default true).",
  };
  properties["requestApproval"] = {
    type: "boolean",
    description:
      "Ask the user to confirm this validated operation through MCP Form Elicitation. This is an intent, never proof of approval. Stop on refusal or approval failure; do not remove it and retry. Required policy always applies.",
  };

  if (input.multiInstance) {
    topLevelRequired.unshift("instance");
  }

  const summary = pickSummary(first.operation);
  const descriptionLines = [summary, `${first.operation.method} ${first.operation.path}`];
  if (unavailableNames.length > 0) {
    descriptionLines.push(
      chooseShorterDescription(
        `Available on: ${supportingNames.join(", ")}`,
        `Unavailable on: ${unavailableNames.join(", ")}`,
      ),
    );
  }
  if (hasSchemaDifferences(variants)) {
    descriptionLines.push(
      "Schema details vary by instance; the selected instance validates the final request.",
    );
  }

  const readOnly = variants.every((variant) => variant.operation.tier === "readonly");
  const method = first.operation.method;
  return {
    name: input.name,
    operationKey: `${method} ${first.operation.path}`,
    method,
    path: first.operation.path,
    title: clipText(summary, 80),
    description: clipText(descriptionLines.join("\n"), 600),
    inputSchema: {
      type: "object",
      properties,
      ...(topLevelRequired.length === 0 ? {} : { required: topLevelRequired }),
      additionalProperties: false,
    },
    annotations: {
      title: clipText(summary, 80),
      readOnlyHint: readOnly,
      destructiveHint: !readOnly && method !== "GET",
      idempotentHint: method === "GET" || method === "PUT" || method === "DELETE",
      openWorldHint: true,
    },
    supportingInstances: supportingNames,
  };
}

function instanceSchema(instanceNames: readonly string[], required: boolean): JsonObject {
  return {
    type: "string",
    enum: [...instanceNames],
    description: required
      ? "Target SafeLine instance (required when multiple instances are configured)."
      : "Target SafeLine instance (may be omitted for a single-instance configuration).",
  };
}

function groupParameters(
  variants: readonly OperationVariant[],
  location: "path" | "query" | "header",
): Map<string, ParameterVariant[]> {
  const groups = new Map<string, ParameterVariant[]>();
  for (const variant of variants) {
    for (const parameter of variant.operation.parameters) {
      if (parameter.in !== location) {
        continue;
      }
      const group = groups.get(parameter.name);
      const entry = { instanceName: variant.instanceName, parameter };
      if (group === undefined) {
        groups.set(parameter.name, [entry]);
      } else {
        group.push(entry);
      }
    }
  }
  return groups;
}

function buildParameterGroup(
  parameters: ReadonlyMap<string, ParameterVariant[]>,
  supportingNames: readonly string[],
  allRequiredByDefault: boolean,
  requiredTemplateNames: readonly string[] = [],
): { readonly schema: JsonObject; readonly required: boolean } {
  const properties: Record<string, JsonObject> = {};
  const required: string[] = [];
  const names = [...parameters.keys()].sort(compareStrings);

  for (const name of names) {
    const variants = parameters.get(name);
    if (variants === undefined || variants.length === 0) {
      continue;
    }
    const schemas = variants.map((variant) => variant.parameter.schema);
    const merged = mergeJsonSchemas(schemas);
    const notes: string[] = [];
    const presentNames = variants.map((variant) => variant.instanceName);
    const missingNames = supportingNames.filter(
      (instanceName) => !presentNames.includes(instanceName),
    );
    if (missingNames.length > 0) {
      notes.push(
        chooseShorterDescription(
          `Available on: ${presentNames.join(", ")}`,
          `Unavailable on: ${missingNames.join(", ")}`,
        ),
      );
    }

    const requiredNames = variants
      .filter((variant) => variant.parameter.required)
      .map((variant) => variant.instanceName);
    const optionalNames = variants
      .filter((variant) => !variant.parameter.required)
      .map((variant) => variant.instanceName);
    if (requiredNames.length > 0 && optionalNames.length > 0) {
      notes.push(
        chooseShorterDescription(
          `Required on: ${requiredNames.join(", ")}`,
          `Optional on: ${optionalNames.join(", ")}`,
        ),
      );
    }

    const commonDescription = commonValue(variants.map((variant) => variant.parameter.description));
    if (commonDescription !== undefined) {
      notes.unshift(clipText(commonDescription, 160));
    }
    const serialization = commonSerializationMetadata(variants);
    if (serialization !== undefined) {
      notes.push(clipText(`Serialization: ${canonicalJson(serialization)}.`, 200));
    }
    properties[name] = withDescription(merged, notes.join(" "));
    addSharedExample(properties[name] ?? {}, variants);

    const declaredOnAllInstances = supportingNames.every((instanceName) =>
      presentNames.includes(instanceName),
    );
    const isRequired = allRequiredByDefault
      ? true
      : declaredOnAllInstances && variants.every((variant) => variant.parameter.required);
    if (isRequired) {
      required.push(name);
    }
  }

  for (const name of requiredTemplateNames) {
    if (parameters.has(name)) {
      continue;
    }
    properties[name] = {
      type: "string",
      description: "Path parameter name used by the operation template.",
    };
    required.push(name);
  }

  return {
    schema: {
      type: "object",
      properties,
      ...(required.length === 0 ? {} : { required }),
      additionalProperties: false,
    },
    required: required.length > 0,
  };
}

function addSharedExample(schema: JsonObject, variants: readonly ParameterVariant[]): void {
  const examples = variants.map((variant) => variant.parameter.example);
  if (examples.some((example) => example === undefined)) return;
  const first = canonicalJson(examples[0]);
  if (first === undefined || Buffer.byteLength(first, "utf8") > 256) return;
  if (examples.every((example) => canonicalJson(example) === first)) {
    schema["example"] = cloneJson(examples[0]);
  }
}

function buildBody(
  variants: readonly OperationVariant[],
): { readonly schema: JsonObject; readonly required: boolean } | undefined {
  if (
    variants.every(
      (variant) =>
        variant.operation.requestBodySchema === undefined && !variant.operation.requestBodyRequired,
    )
  ) {
    return undefined;
  }

  const schemas = variants.map((variant) => variant.operation.requestBodySchema ?? true);
  const merged = mergeJsonSchemas(schemas);
  const requiredNames = variants
    .filter((variant) => variant.operation.requestBodyRequired)
    .map((variant) => variant.instanceName);
  const optionalNames = variants
    .filter((variant) => !variant.operation.requestBodyRequired)
    .map((variant) => variant.instanceName);
  const notes: string[] = [];
  if (requiredNames.length > 0 && optionalNames.length > 0) {
    notes.push(
      chooseShorterDescription(
        `Required on: ${requiredNames.join(", ")}`,
        `Optional on: ${optionalNames.join(", ")}`,
      ),
    );
  }
  return {
    schema: withDescription(merged, notes.join(" ")),
    required: variants.every((variant) => variant.operation.requestBodyRequired),
  };
}

function hasSchemaDifferences(variants: readonly OperationVariant[]): boolean {
  const paths = variants.map(
    (variant) =>
      `${canonicalJson(variant.operation.parameters)}:${canonicalJson(
        variant.operation.requestBodySchema,
      )}`,
  );
  return new Set(paths).size > 1;
}

function withDescription(schema: JsonSchema, description: string): JsonObject {
  const object = typeof schema === "boolean" ? {} : cloneSchema(schema);
  if (description.length > 0) {
    object["description"] = description;
  }
  return object;
}

function commonSerializationMetadata(
  variants: readonly ParameterVariant[],
): Record<string, string | boolean> | undefined {
  const observed = variants.map((variant) => {
    const parameter = variant.parameter;
    const defaultStyle = parameter.in === "query" ? "form" : "simple";
    const style = parameter.style ?? defaultStyle;
    const explode = parameter.explode ?? (style === "form" || style === "deepObject");
    return { style, explode, allowReserved: parameter.allowReserved === true };
  });
  const first = observed[0];
  if (
    first === undefined ||
    !observed.every((value) => canonicalJson(value) === canonicalJson(first))
  ) {
    return undefined;
  }
  const metadata: Record<string, string | boolean> = {};
  if (first.style !== (variants[0]?.parameter.in === "query" ? "form" : "simple")) {
    metadata["style"] = first.style;
  }
  if (first.explode !== (first.style === "form" || first.style === "deepObject")) {
    metadata["explode"] = first.explode;
  }
  if (first.allowReserved) metadata["allowReserved"] = true;
  return Object.keys(metadata).length === 0 ? undefined : metadata;
}

function pickSummary(operation: ApiOperation): string {
  const candidate =
    operation.summary ?? operation.description ?? `${operation.method} ${operation.path}`;
  return clipText(candidate, 200);
}

function pathTemplateNames(path: string): readonly string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);
}

function createToolName(operationKey: string, usedNames: ReadonlySet<string>): string {
  const method = operationKey.slice(0, operationKey.indexOf(" ")).toLowerCase();
  const path = operationKey.slice(operationKey.indexOf(" ") + 1);
  const slug = path
    .replace(/\{([^}]+)\}/g, " by $1 ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefix = `safeline_${method}_${slug === "" ? "root" : slug}`.slice(0, 54);
  const base = prefix.replace(/_+$/g, "");
  const digest = createHash("sha256").update(operationKey).digest("hex");
  for (const length of [12, 16, 24, 32, 64]) {
    const candidate = `${base}_${digest.slice(0, length)}`;
    if (!usedNames.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Unable to create a unique tool name for ${operationKey}`);
}

function mergeTypes(target: JsonObject, schemas: readonly JsonObject[]): void {
  const types = new Set<string>();
  for (const schema of schemas) {
    const rawType = schema["type"];
    if (rawType === undefined) {
      return;
    }
    if (typeof rawType === "string") {
      types.add(rawType);
      continue;
    }
    if (!Array.isArray(rawType)) {
      return;
    }
    for (const entry of rawType) {
      if (typeof entry === "string") {
        types.add(entry);
      }
    }
  }
  const sorted = [...types].sort(compareStrings);
  if (sorted.length === 1) {
    target["type"] = sorted[0];
  } else if (sorted.length > 1) {
    target["type"] = sorted;
  }
}

function mergeEnums(target: JsonObject, schemas: readonly JsonObject[]): void {
  const values: unknown[] = [];
  const seen = new Set<string>();
  for (const schema of schemas) {
    const raw = schema["enum"] ?? (schema["const"] === undefined ? undefined : [schema["const"]]);
    if (!Array.isArray(raw)) {
      return;
    }
    for (const value of raw) {
      const key = canonicalJson(value);
      if (!seen.has(key)) {
        seen.add(key);
        values.push(cloneJson(value));
      }
    }
  }
  if (values.length === 1 && schemas.every((schema) => schema["const"] !== undefined)) {
    target["const"] = values[0];
  } else {
    target["enum"] = values.sort((left, right) =>
      compareStrings(canonicalJson(left), canonicalJson(right)),
    );
  }
}

function mergeBound(
  target: JsonObject,
  schemas: readonly JsonObject[],
  key: string,
  choose: (left: number, right: number) => number,
): void {
  let value: number | undefined;
  for (const schema of schemas) {
    const candidate = schema[key];
    if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
      return;
    }
    value = value === undefined ? candidate : choose(value, candidate);
  }
  if (value !== undefined) {
    target[key] = value;
  }
}

function mergeEqualScalar(target: JsonObject, schemas: readonly JsonObject[], key: string): void {
  const first = schemas[0]?.[key];
  if (
    first === undefined ||
    !schemas.every((schema) => canonicalJson(schema[key]) === canonicalJson(first))
  ) {
    return;
  }
  target[key] = cloneJson(first);
}

function mergeProperties(target: JsonObject, schemas: readonly JsonObject[]): void {
  const names = new Set<string>();
  for (const schema of schemas) {
    const properties = schema["properties"];
    if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
      for (const name of Object.keys(properties)) {
        names.add(name);
      }
    }
  }
  if (names.size === 0) {
    return;
  }

  const merged: Record<string, JsonObject> = {};
  for (const name of [...names].sort(compareStrings)) {
    const candidates: JsonSchema[] = [];
    for (const schema of schemas) {
      const properties = schema["properties"];
      let candidate: JsonSchema | undefined;
      if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
        const value = (properties as JsonObject)[name];
        if (isSchemaValue(value)) {
          candidate = value;
        }
      }
      if (candidate === undefined) {
        const additionalProperties = schema["additionalProperties"];
        if (additionalProperties === false) {
          continue;
        }
        candidate = isSchemaValue(additionalProperties) ? additionalProperties : true;
      }
      candidates.push(candidate);
    }
    if (candidates.length > 0) {
      merged[name] = withDescription(mergeJsonSchemas(candidates), "");
    }
  }
  target["properties"] = merged;
}

function mergeRequired(target: JsonObject, schemas: readonly JsonObject[]): void {
  let required: Set<string> | undefined;
  for (const schema of schemas) {
    const raw = schema["required"];
    if (!Array.isArray(raw)) {
      return;
    }
    const values = new Set(raw.filter((entry): entry is string => typeof entry === "string"));
    required =
      required === undefined ? values : new Set([...required].filter((name) => values.has(name)));
  }
  if (required !== undefined && required.size > 0) {
    target["required"] = [...required].sort(compareStrings);
  }
}

function mergeItems(target: JsonObject, schemas: readonly JsonObject[]): void {
  const items = schemas.map((schema) => schema["items"]);
  if (items.every((value) => isSchemaValue(value))) {
    target["items"] = withDescription(mergeJsonSchemas(items as JsonSchema[]), "");
  }
}

function normalizeSchemaValue(value: JsonSchema): JsonSchema {
  return typeof value === "boolean" ? value : cloneSchema(value);
}

function normalizeDiscoverySchema(schema: JsonSchema, depth = 0): JsonSchema {
  if (typeof schema === "boolean") {
    return schema;
  }
  if (depth >= 32) {
    return {};
  }

  const normalized: JsonObject = {};
  const nullable = schema["nullable"] === true;
  for (const key of SCHEMA_MERGE_KEYS) {
    const value = schema[key];
    if (value === undefined) {
      continue;
    }
    if (key === "exclusiveMinimum" || key === "exclusiveMaximum") {
      if (typeof value === "boolean") {
        const boundKey = key === "exclusiveMinimum" ? "minimum" : "maximum";
        const bound = schema[boundKey];
        if (value && typeof bound === "number" && Number.isFinite(bound)) {
          normalized[key] = bound;
        }
      } else {
        normalized[key] = cloneJson(value);
      }
      continue;
    }
    if (key === "properties") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        continue;
      }
      const properties: Record<string, JsonSchema> = {};
      for (const [name, property] of Object.entries(value)) {
        if (isSchemaValue(property)) {
          properties[name] = normalizeDiscoverySchema(property, depth + 1);
        }
      }
      normalized[key] = properties;
      continue;
    }
    if (key === "items" || key === "additionalProperties") {
      if (isSchemaValue(value)) {
        normalized[key] = normalizeDiscoverySchema(value, depth + 1);
      }
      continue;
    }
    if (key === "prefixItems" || key === "allOf" || key === "anyOf" || key === "oneOf") {
      if (!Array.isArray(value) || !value.every(isSchemaValue)) {
        continue;
      }
      normalized[key] = value.map((entry) => normalizeDiscoverySchema(entry, depth + 1));
      continue;
    }
    normalized[key] = cloneJson(value);
  }

  if (nullable) {
    allowNull(normalized);
    if (
      normalized["type"] === undefined &&
      normalized["enum"] === undefined &&
      normalized["const"] === undefined &&
      (Array.isArray(normalized["allOf"]) ||
        Array.isArray(normalized["anyOf"]) ||
        Array.isArray(normalized["oneOf"]))
    ) {
      return { anyOf: [normalized, { type: "null" }] };
    }
  }
  return normalized;
}

function cloneSchema(schema: JsonSchema): JsonObject {
  if (typeof schema === "boolean") {
    return {};
  }
  const cloned: JsonObject = {};
  for (const key of SCHEMA_MERGE_KEYS) {
    const value = schema[key];
    if (value !== undefined) {
      cloned[key] = cloneJson(value);
    }
  }
  if (schema["nullable"] === true) {
    cloned["nullable"] = true;
    allowNull(cloned);
  }
  return cloned;
}

function allowNull(schema: JsonObject): void {
  const type = schema["type"];
  if (typeof type === "string" && type !== "null") {
    schema["type"] = [type, "null"];
  } else if (Array.isArray(type) && !type.includes("null")) {
    schema["type"] = [...type, "null"];
  }
  if (Object.hasOwn(schema, "const")) {
    const values = Array.isArray(schema["enum"]) ? schema["enum"] : [schema["const"]];
    delete schema["const"];
    schema["enum"] = values.includes(null) ? values : [...values, null];
    return;
  }
  const values = schema["enum"];
  if (Array.isArray(values) && !values.includes(null)) {
    schema["enum"] = [...values, null];
  }
}

function cloneJson(value: unknown): JsonObject | unknown[] | string | number | boolean | null {
  if (Array.isArray(value)) {
    return value.map(cloneJson);
  }
  if (typeof value === "object" && value !== null) {
    const cloned: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
      cloned[key] = cloneJson(entry);
    }
    return cloned;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  return String(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => compareStrings(left, right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

function commonValue(values: readonly (string | undefined)[]): string | undefined {
  const first = values[0];
  if (first === undefined || first.trim() === "") {
    return undefined;
  }
  return values.every((value) => value === first) ? first : undefined;
}

function isSchemaValue(value: unknown): value is JsonSchema {
  return (
    typeof value === "boolean" ||
    (typeof value === "object" && value !== null && !Array.isArray(value))
  );
}

function clipText(value: string, maxChars: number): string {
  const normalized = value.replace(/[\r\n\t]+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
