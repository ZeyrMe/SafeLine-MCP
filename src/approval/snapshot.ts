import { createHash } from "node:crypto";
import { types } from "node:util";
import { redactValueDetailed, type SecretRef } from "../security/redaction-policy.js";
import type { ValidatedRequest } from "../security/request-guard.js";
import type { ApprovedRequest } from "./contracts.js";

export interface SnapshotIdentity {
  readonly instanceName: string;
  readonly instanceId: string;
  readonly operationId: string | null;
  readonly operationKey: string;
  readonly templatePath: string;
  readonly tier: "readonly" | "full";
}

export interface ImmutableRequestSnapshot {
  readonly identity: SnapshotIdentity;
  readonly request: ApprovedRequest;
  readonly digest: string;
  readonly byteLength: number;
}

type ApprovalSnapshotFailureReason = "invalid" | "too_large" | "unrenderable";

export class ApprovalSnapshotError extends Error {
  override readonly name = "ApprovalSnapshotError";
  readonly reason: ApprovalSnapshotFailureReason;

  constructor(reason: ApprovalSnapshotFailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

type ApprovalFormRenderFailureReason = "redacted_decision_data" | "truncated" | "too_long";

type ApprovalFormRenderResult =
  | { readonly ok: true; readonly message: string }
  | { readonly ok: false; readonly reason: ApprovalFormRenderFailureReason };

type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

type BodyClone =
  | { readonly present: false }
  | { readonly present: true; readonly value: JsonValue };

const DANGEROUS_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_SNAPSHOT_NODES = 50_000;

interface SnapshotBudget {
  readonly maxBytes: number;
  bytes: number;
  nodes: number;
}

export function buildImmutableSnapshot(input: {
  readonly prepared: ValidatedRequest;
  readonly instanceName: string;
  readonly instanceId: string;
  readonly operationId: string | null;
  readonly maxBytes: number;
}): ImmutableRequestSnapshot {
  const { prepared } = input;
  const budget = createSnapshotBudget(input.maxBytes);
  const instanceName = requireNonEmptyString(input.instanceName, "instance name");
  chargeText(budget, instanceName);
  const instanceId = requireNonEmptyString(input.instanceId, "instance id");
  chargeText(budget, instanceId);
  const operationId =
    input.operationId === null ? null : requireNonEmptyString(input.operationId, "operation id");
  if (operationId !== null) chargeText(budget, operationId);
  const operationKey = requireNonEmptyString(prepared.operation.operationKey, "operation key");
  chargeText(budget, operationKey);
  const templatePath = requireNonEmptyString(prepared.operation.path, "template path");
  chargeText(budget, templatePath);
  const resolvedPath = requireNonEmptyString(prepared.resolvedPath, "resolved path");
  chargeText(budget, resolvedPath);
  chargeText(budget, prepared.method);
  chargeText(budget, prepared.operation.tier);
  chargeNode(budget, 8);
  const query = cloneQuery(prepared.query, budget);
  const headers = cloneHeaders(prepared.headers, budget);
  const body = cloneBody(prepared.body, budget);
  const identity: SnapshotIdentity = Object.freeze({
    instanceName,
    instanceId,
    operationId,
    operationKey,
    templatePath,
    tier: prepared.operation.tier,
  });
  const request: ApprovedRequest = Object.freeze({
    method: prepared.method,
    resolvedPath,
    query,
    headers,
    body: body.present ? deepFreezeJson(body.value) : undefined,
  });
  const digest = computeSnapshotDigest(request, identity);
  const byteLength = Buffer.byteLength(snapshotCoreJson(request, identity), "utf8");
  if (byteLength > input.maxBytes) {
    throw new ApprovalSnapshotError(
      "too_large",
      "The prepared request exceeds the approval snapshot budget.",
    );
  }
  return Object.freeze({ identity, request, digest, byteLength });
}

export function computeSnapshotDigest(
  request: ApprovedRequest,
  identity: SnapshotIdentity,
): string {
  return createHash("sha256").update(snapshotCoreJson(request, identity), "utf8").digest("hex");
}

export function buildApprovalForm(input: {
  readonly snapshot: ImmutableRequestSnapshot;
  readonly secrets?: readonly SecretRef[];
  readonly maxMessageChars: number;
}): ApprovalFormRenderResult {
  const { snapshot } = input;
  const budget = { maxTextChars: Math.max(input.maxMessageChars, 1) };
  const instance = redactDecisionScalar(snapshot.identity.instanceName, input.secrets, budget);
  if (instance === undefined) return { ok: false, reason: "redacted_decision_data" };
  const operation = redactDecisionScalar(snapshot.identity.operationKey, input.secrets, budget);
  if (operation === undefined) return { ok: false, reason: "redacted_decision_data" };
  const path = redactDecisionScalar(snapshot.request.resolvedPath, input.secrets, budget);
  if (path === undefined) return { ok: false, reason: "redacted_decision_data" };
  const query = redactDecisionValue(snapshot.request.query, input.secrets, budget);
  if (query === undefined) return { ok: false, reason: "redacted_decision_data" };
  const headers = redactDecisionValue(snapshot.request.headers, input.secrets, budget);
  if (headers === undefined) return { ok: false, reason: "redacted_decision_data" };
  const body =
    snapshot.request.body === undefined
      ? undefined
      : redactDecisionValue(snapshot.request.body, input.secrets, budget);
  if (snapshot.request.body !== undefined && body === undefined) {
    return { ok: false, reason: "redacted_decision_data" };
  }

  const bodyLine =
    snapshot.request.body === undefined ? "absent" : escapeDisplayJson(stableJson(body));
  const lines = [
    "Approve this SafeLine request?",
    `Instance: ${escapeDisplayJson(JSON.stringify(instance))}`,
    `Operation: ${escapeDisplayJson(JSON.stringify(operation))}`,
    `Method: ${escapeDisplayJson(JSON.stringify(snapshot.request.method))}`,
    `Path: ${escapeDisplayJson(JSON.stringify(path))}`,
    `Query: ${escapeDisplayJson(stableJson(query))}`,
    `Headers: ${escapeDisplayJson(stableJson(headers))}`,
    `Body: ${bodyLine}`,
    `Tier: ${escapeDisplayJson(JSON.stringify(snapshot.identity.tier))}`,
  ];
  const message = lines.join("\n");
  if (message.length > input.maxMessageChars) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, message };
}

export function stableJson(value: unknown): string {
  return stableJsonInternal(value, new Set<object>());
}

function snapshotCoreJson(request: ApprovedRequest, identity: SnapshotIdentity): string {
  const core: Record<string, unknown> = {
    snapshotVersion: 1,
    instanceName: identity.instanceName,
    instanceId: identity.instanceId,
    operationId: identity.operationId,
    operationKey: identity.operationKey,
    templatePath: identity.templatePath,
    tier: identity.tier,
    method: request.method,
    resolvedPath: request.resolvedPath,
    query: request.query,
    headers: request.headers,
    bodyPresent: request.body !== undefined,
  };
  if (request.body !== undefined) {
    core["body"] = request.body;
  }
  return stableJson(core);
}

function cloneBody(value: unknown, budget: SnapshotBudget): BodyClone {
  if (value === undefined) return { present: false };
  return { present: true, value: cloneJsonValue(value, new Set<object>(), 0, budget) };
}

function cloneJsonValue(
  value: unknown,
  ancestors: Set<object>,
  depth: number,
  budget: SnapshotBudget,
): JsonValue {
  if (depth > MAX_SNAPSHOT_DEPTH) {
    invalidSnapshot("The request body is nested too deeply for approval.");
  }
  chargeNode(budget);
  if (value === null) {
    chargeBytes(budget, 4);
    return null;
  }
  if (typeof value === "string") {
    chargeText(budget, value);
    return value;
  }
  if (typeof value === "boolean") {
    chargeBytes(budget, value ? 5 : 6);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      invalidSnapshot("The request body contains a non-finite number.");
    }
    chargeBytes(budget, String(value).length + 1);
    return value;
  }
  if (typeof value !== "object") {
    invalidSnapshot(`The request body contains an unsupported ${typeof value} value.`);
  }
  if (types.isProxy(value)) {
    invalidSnapshot("The request body contains a proxy value.");
  }
  if (ancestors.has(value)) {
    invalidSnapshot("The request body contains a cycle.");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return cloneArray(value, ancestors, depth, budget);
    return cloneObject(value, ancestors, depth, budget);
  } finally {
    ancestors.delete(value);
  }
}

function cloneArray(
  value: readonly unknown[],
  ancestors: Set<object>,
  depth: number,
  budget: SnapshotBudget,
): readonly JsonValue[] {
  if (types.isProxy(value)) {
    invalidSnapshot("The request body contains a proxy array.");
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    invalidSnapshot("The request body contains a non-plain array.");
  }
  const keys = Reflect.ownKeys(value);
  const indexKeys = Object.keys(value);
  if (indexKeys.length !== value.length || keys.length !== value.length + 1) {
    invalidSnapshot("The request body contains a sparse or decorated array.");
  }
  if (value.length > MAX_SNAPSHOT_NODES - budget.nodes) {
    budgetExceeded();
  }
  chargeBytes(budget, 2);
  const result: JsonValue[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      invalidSnapshot("The request body contains an invalid array entry.");
    }
    result.push(cloneJsonValue(descriptor.value, ancestors, depth + 1, budget));
  }
  return Object.freeze(result);
}

function cloneObject(
  value: object,
  ancestors: Set<object>,
  depth: number,
  budget: SnapshotBudget,
): JsonValue {
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalidSnapshot("The request body contains a non-plain object.");
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length * 2 > MAX_SNAPSHOT_NODES - budget.nodes) {
    budgetExceeded();
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys: string[] = [];
  for (const key of ownKeys) {
    if (typeof key !== "string") {
      invalidSnapshot("The request body contains a symbol key.");
    }
    if (isDangerousKey(key)) {
      invalidSnapshot("The request body contains a prototype-pollution key.");
    }
    const descriptor = descriptors[key];
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      invalidSnapshot("The request body contains an accessor or non-enumerable property.");
    }
    keys.push(key);
  }
  keys.sort(compareText);
  chargeBytes(budget, 2);
  const result: Record<string, JsonValue> = {};
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (descriptor === undefined || !("value" in descriptor)) {
      invalidSnapshot("The request body contains an invalid property.");
    }
    chargeNode(budget);
    chargeText(budget, key);
    chargeBytes(budget, 1);
    Object.defineProperty(result, key, {
      value: cloneJsonValue(descriptor.value, ancestors, depth + 1, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(result);
}

function cloneQuery(
  value: ValidatedRequest["query"],
  budget: SnapshotBudget,
): Record<string, readonly string[]> {
  const result: Record<string, readonly string[]> = {};
  for (const [name, rawValues] of ownDataEntries(value, "query", budget)) {
    if (!Array.isArray(rawValues)) {
      invalidSnapshot("The prepared query contains a non-array value.");
    }
    result[name] = Object.freeze(readStringArray(rawValues, "query", budget));
  }
  return Object.freeze(result);
}

function cloneHeaders(
  value: ValidatedRequest["headers"],
  budget: SnapshotBudget,
): Record<string, string> {
  const result: Record<string, string> = {};
  const seenNames = new Set<string>();
  for (const [name, headerValue] of ownDataEntries(value, "headers", budget)) {
    if (typeof headerValue !== "string") {
      invalidSnapshot("The prepared headers contain a non-string value.");
    }
    const lowerName = name.toLowerCase();
    if (seenNames.has(lowerName)) {
      invalidSnapshot("The prepared headers contain duplicate case-insensitive names.");
    }
    seenNames.add(lowerName);
    chargeNode(budget);
    chargeText(budget, headerValue);
    result[name] = headerValue;
  }
  return Object.freeze(result);
}

function ownDataEntries(
  value: unknown,
  label: string,
  budget: SnapshotBudget,
): Array<readonly [string, unknown]> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalidSnapshot(`The prepared ${label} is not a plain object.`);
  }
  if (types.isProxy(value)) {
    invalidSnapshot(`The prepared ${label} contains a proxy value.`);
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalidSnapshot(`The prepared ${label} is not a plain object.`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length * 2 > MAX_SNAPSHOT_NODES - budget.nodes) {
    budgetExceeded();
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const entries: Array<readonly [string, unknown]> = [];
  chargeNode(budget);
  chargeBytes(budget, 2);
  for (const key of ownKeys) {
    if (typeof key !== "string") {
      invalidSnapshot(`The prepared ${label} contains a symbol key.`);
    }
    if (isDangerousKey(key)) {
      invalidSnapshot(`The prepared ${label} contains a prototype-pollution key.`);
    }
    const descriptor = descriptors[key];
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      invalidSnapshot(`The prepared ${label} contains an accessor or non-enumerable value.`);
    }
    chargeNode(budget);
    chargeText(budget, key);
    chargeBytes(budget, 1);
    entries.push([key, descriptor.value]);
  }
  entries.sort(([left], [right]) => compareText(left, right));
  return entries;
}

function readStringArray(
  value: readonly unknown[],
  label: string,
  budget: SnapshotBudget,
): string[] {
  if (types.isProxy(value)) {
    invalidSnapshot(`The prepared ${label} contains a proxy value.`);
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    invalidSnapshot(`The prepared ${label} contains a non-plain array.`);
  }
  const keys = Reflect.ownKeys(value);
  const indexKeys = Object.keys(value);
  if (indexKeys.length !== value.length || keys.length !== value.length + 1) {
    invalidSnapshot(`The prepared ${label} contains a sparse or decorated array.`);
  }
  if (value.length > MAX_SNAPSHOT_NODES - budget.nodes) {
    budgetExceeded();
  }
  chargeBytes(budget, 2);
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !("value" in descriptor) ||
      typeof descriptor.value !== "string"
    ) {
      invalidSnapshot(`The prepared ${label} contains a non-string value.`);
    }
    chargeNode(budget);
    chargeText(budget, descriptor.value);
    result.push(descriptor.value);
  }
  return result;
}

function redactDecisionScalar(
  value: string,
  secrets: readonly SecretRef[] | undefined,
  budget: { readonly maxTextChars: number },
): string | undefined {
  const redacted = redactDecisionValue(value, secrets, budget);
  if (redacted === undefined || redacted !== value) return undefined;
  return value;
}

function redactDecisionValue(
  value: unknown,
  secrets: readonly SecretRef[] | undefined,
  budget: { readonly maxTextChars: number },
): unknown {
  try {
    const result = redactValueDetailed(value, "business", {
      ...(secrets === undefined ? {} : { secrets }),
      strictBudget: true,
      budget,
    });
    if (result.truncated) return undefined;
    return sameDecisionData(value, result.value) ? result.value : undefined;
  } catch {
    return undefined;
  }
}

function sameDecisionData(original: unknown, redacted: unknown): boolean {
  if (original === null || typeof original !== "object") {
    return Object.is(original, redacted);
  }
  if (Array.isArray(original)) {
    if (!Array.isArray(redacted) || original.length !== redacted.length) return false;
    for (let index = 0; index < original.length; index += 1) {
      if (!sameDecisionData(original[index], redacted[index])) return false;
    }
    return true;
  }
  if (typeof redacted !== "object" || redacted === null || Array.isArray(redacted)) {
    return false;
  }
  const originalDescriptors = Object.getOwnPropertyDescriptors(original);
  const redactedDescriptors = Object.getOwnPropertyDescriptors(redacted);
  const originalKeys = Object.keys(originalDescriptors);
  const redactedKeys = Object.keys(redactedDescriptors);
  if (originalKeys.length !== redactedKeys.length) return false;
  const redactedKeySet = new Set(redactedKeys);
  for (const key of originalKeys) {
    if (!redactedKeySet.has(key)) return false;
    const originalEntry = originalDescriptors[key];
    const redactedEntry = redactedDescriptors[key];
    if (
      originalEntry === undefined ||
      redactedEntry === undefined ||
      !("value" in originalEntry) ||
      !("value" in redactedEntry)
    ) {
      return false;
    }
    if (!sameDecisionData(originalEntry.value, redactedEntry.value)) return false;
  }
  return true;
}

function stableJsonInternal(value: unknown, ancestors: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Cannot canonicalize a non-finite number.");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new TypeError(`Cannot canonicalize a ${typeof value} value.`);
  }
  if (types.isProxy(value)) throw new TypeError("Cannot canonicalize a proxy value.");
  if (ancestors.has(value)) throw new TypeError("Cannot canonicalize a cyclic value.");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined || !("value" in descriptor)) {
          throw new TypeError("Cannot canonicalize a sparse array.");
        }
        parts.push(stableJsonInternal(descriptor.value, ancestors));
      }
      return `[${parts.join(",")}]`;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Cannot canonicalize a non-plain object.");
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Object.keys(descriptors).sort(compareText);
    const parts: string[] = [];
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
        throw new TypeError("Cannot canonicalize an accessor or non-enumerable property.");
      }
      parts.push(`${JSON.stringify(key)}:${stableJsonInternal(descriptor.value, ancestors)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function escapeDisplayJson(value: string): string {
  let result = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    if (
      codePoint === 0x26 ||
      codePoint === 0x3c ||
      codePoint === 0x3e ||
      codePoint === 0x061c ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029 ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x206f) ||
      codePoint === 0xfeff ||
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f)
    ) {
      result += `\\u${codePoint.toString(16).padStart(4, "0")}`;
      continue;
    }
    result += character;
  }
  return result;
}

function deepFreezeJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    for (const entry of value) deepFreezeJson(entry);
    return Object.freeze(value);
  }
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) deepFreezeJson(entry);
    return Object.freeze(value);
  }
  return value;
}

function isDangerousKey(key: string): boolean {
  const normalized = key.normalize("NFKC").trim().toLowerCase();
  return DANGEROUS_KEYS.has(normalized);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    invalidSnapshot(`The prepared ${label} is missing.`);
  }
  return value;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function invalidSnapshot(message: string): never {
  throw new ApprovalSnapshotError("invalid", message);
}

function createSnapshotBudget(maxBytes: number): SnapshotBudget {
  return { maxBytes, bytes: 0, nodes: 0 };
}

function chargeNode(budget: SnapshotBudget, count = 1): void {
  budget.nodes += count;
  if (budget.nodes > MAX_SNAPSHOT_NODES) {
    budgetExceeded();
  }
}

function chargeBytes(budget: SnapshotBudget, count: number): void {
  budget.bytes += count;
  if (budget.bytes > budget.maxBytes) {
    budgetExceeded();
  }
}

function chargeText(budget: SnapshotBudget, value: string): void {
  chargeBytes(budget, Buffer.byteLength(value, "utf8") + 2);
}

function budgetExceeded(): never {
  throw new ApprovalSnapshotError(
    "too_large",
    "The prepared request exceeds the approval snapshot budget.",
  );
}
