import type { ApiExecutionFailure } from "../execution/results.js";
import type { ExecutionSummary, ExecutionTermination } from "./runtime.js";
import {
  REDACTED_MARKER,
  redactTextDetailed,
  type SecretRef,
} from "../security/redaction-policy.js";
import type { TruncationCut, TruncationInfo } from "../types/contracts.js";

export const DEFAULT_OUTPUT_MAX_CHARS = 24_000;
export const HARD_OUTPUT_MAX_CHARS = 120_000;
export const DEFAULT_OUTPUT_MAX_BYTES = 65_536;
export const HARD_OUTPUT_MAX_BYTES = 262_144;

const MAX_LOG_ENTRIES = 50;
const MAX_LOG_CHARS = 4_000;
const MAX_ERROR_CHARS = 4_000;
const MAX_DEPTH = 128;
const MAX_CUTS = 40;
// Matches the transport response cap (4 MiB) so a legitimate response body is
// narrowed by output truncation, never collapsed by the redaction text budget.
const OUTPUT_TEXT_BUDGET_CHARS = 4 * 1024 * 1024;

function toSecretRefs(secrets: readonly string[] | undefined): readonly SecretRef[] {
  if (secrets === undefined) return [];
  const refs: SecretRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < secrets.length; index += 1) {
    const value = secrets[index];
    if (value === undefined || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    refs.push({ value, id: `output-${String(index)}` });
  }
  return refs;
}

export interface FormatAndTruncateOutputInput {
  readonly instance: string;
  readonly mode: "search" | "execute" | "tool";
  readonly ok: boolean;
  readonly value?: unknown;
  readonly logs: readonly string[];
  readonly error?: {
    readonly kind: string;
    readonly message: string;
    readonly detail?: ApiExecutionFailure;
  };
  readonly requestCount?: number;
  readonly httpAttempts?: number;
  readonly executionSummary?: ExecutionSummary;
  readonly termination?: ExecutionTermination;
  readonly truncate?: boolean;
  readonly secrets?: readonly string[];
}

export interface FormattedOutput {
  readonly isError: boolean;
  readonly text: string;
  readonly structuredContent: Record<string, unknown>;
  readonly termination?: Pick<ExecutionTermination, "kind" | "source" | "stage">;
}

interface Size {
  readonly chars: number;
  readonly bytes: number;
}

interface Entry {
  readonly key: string;
  readonly keySize: Size;
  readonly node: SizeNode;
}

type SizeNode = Size &
  (
    | { readonly kind: "string"; readonly value: string }
    | { readonly kind: "scalar"; readonly value: number | boolean | null }
    | { readonly kind: "array"; readonly value: unknown[]; readonly children: SizeNode[] }
    | {
        readonly kind: "object";
        readonly value: Record<string, unknown>;
        readonly entries: Entry[];
      }
  );

interface CutCollector {
  readonly cuts: TruncationCut[];
  readonly maxChars: number;
  readonly maxBytes: number;
  chars: number;
  bytes: number;
  truncated: boolean;
}

export function formatAndTruncateOutput(input: FormatAndTruncateOutputInput): FormattedOutput {
  const logs = prepareLogs(input.logs, input.secrets);
  const envelope: Record<string, unknown> = {
    instance: input.instance,
    mode: input.mode,
    ok: input.ok,
  };
  if (input.value !== undefined) envelope["value"] = input.value;
  if (input.error !== undefined) {
    envelope["error"] = {
      kind: input.error.kind,
      message: clipString(redactText(input.error.message, input.secrets), MAX_ERROR_CHARS),
      ...(input.error.detail === undefined ? {} : { detail: input.error.detail }),
    };
  }
  if (input.requestCount !== undefined) envelope["requestCount"] = input.requestCount;
  if (input.httpAttempts !== undefined) envelope["httpAttempts"] = input.httpAttempts;
  if (input.executionSummary !== undefined) envelope["executionSummary"] = input.executionSummary;
  if (input.termination !== undefined) envelope["termination"] = input.termination;
  envelope["logs"] = logs.entries;
  if (logs.truncated) envelope["logsTruncated"] = true;

  // Normalize exactly once. All later allocations share immutable, already-sized subtrees.
  const root = normalize(envelope, new WeakSet(), 0, input.secrets);
  if (root?.kind !== "object") throw new Error("Output envelope must be an object");
  const maxChars = input.truncate === false ? HARD_OUTPUT_MAX_CHARS : DEFAULT_OUTPUT_MAX_CHARS;
  const maxBytes = input.truncate === false ? HARD_OUTPUT_MAX_BYTES : DEFAULT_OUTPUT_MAX_BYTES;
  const output = fits(root, maxChars, maxBytes)
    ? root.value
    : truncateEnvelope(root, maxChars, maxBytes);
  return {
    isError: !input.ok,
    text: JSON.stringify(output),
    structuredContent: output,
    ...(input.termination === undefined
      ? {}
      : {
          termination: {
            kind: input.termination.kind,
            source: input.termination.source,
            stage: input.termination.stage,
          },
        }),
  };
}

function prepareLogs(
  logs: readonly string[],
  secrets: readonly string[] | undefined,
): { entries: string[]; truncated: boolean } {
  const entries: string[] = [];
  let remaining = MAX_LOG_CHARS;
  let truncated = logs.length > MAX_LOG_ENTRIES;
  for (const raw of logs) {
    if (entries.length >= MAX_LOG_ENTRIES) break;
    const redacted = redactText(raw, secrets).toWellFormed();
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    entries.push(clipString(redacted, remaining));
    remaining -= redacted.length;
    if (remaining < 0) {
      truncated = true;
      break;
    }
  }
  return { entries, truncated };
}

function clipString(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = Math.max(0, limit - 1);
  if (end > 0 && isHighSurrogate(value.charCodeAt(end - 1))) end -= 1;
  return `${value.slice(0, end)}…`;
}

function redactText(text: string, secrets: readonly string[] | undefined): string {
  return redactTextDetailed(text, "business", {
    secrets: toSecretRefs(secrets),
    budget: { maxTextChars: OUTPUT_TEXT_BUDGET_CHARS },
  }).text.toWellFormed();
}

function safeString(value: string, secrets: readonly string[] | undefined): string {
  return redactText(value, secrets);
}

function normalize(
  raw: unknown,
  ancestors: WeakSet<object>,
  depth: number,
  secrets: readonly string[] | undefined,
): SizeNode | undefined {
  const value = raw;
  if (typeof value === "string") return stringNode(safeString(value, secrets));
  // A bigint is a primitive: converting it runs no model-supplied logic.
  if (typeof value === "bigint") return stringNode(value.toString());
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    const scalar = typeof value === "number" && !Number.isFinite(value) ? null : value;
    const chars = String(scalar).length;
    return { kind: "scalar", value: Object.is(scalar, -0) ? 0 : scalar, chars, bytes: chars };
  }
  if (typeof value !== "object") return undefined;
  if (ancestors.has(value)) return stringNode("[Circular]");
  if (depth >= MAX_DEPTH) return stringNode("[MaxDepth]");
  // Never run model-supplied logic here: read property descriptors instead of
  // invoking accessors or `toJSON`. Anything that is not plain JSON data is
  // replaced by the fixed marker rather than inspected. Sandbox results are
  // JSON-parsed before they reach the host, so no Proxy can legitimately
  // arrive here; detecting one would itself require running its traps.
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    const isArray = Array.isArray(value) && prototype === Array.prototype;
    if (!isArray && prototype !== Object.prototype && prototype !== null) {
      return stringNode(REDACTED_MARKER);
    }
    ancestors.add(value);
    let node: SizeNode;
    if (isArray) {
      const children: SizeNode[] = [];
      const lengthDescriptor = descriptors["length"];
      const length =
        lengthDescriptor !== undefined &&
        "value" in lengthDescriptor &&
        typeof lengthDescriptor.value === "number"
          ? lengthDescriptor.value
          : 0;
      for (let index = 0; index < length; index += 1) {
        children.push(
          normalizeDescriptor(descriptors[String(index)], ancestors, depth, secrets) ??
            scalarNull(),
        );
      }
      node = arrayNode(children);
    } else {
      const entries = new Map<string, Entry>();
      for (const [rawKey, descriptor] of Object.entries(descriptors)) {
        if (!descriptor.enumerable) continue;
        const safeKey = safeString(rawKey, secrets);
        const child = normalizeDescriptor(descriptor, ancestors, depth, secrets);
        if (child === undefined) continue;
        entries.set(safeKey, { key: safeKey, keySize: stringSize(safeKey), node: child });
      }
      node = objectNode([...entries.values()]);
    }
    ancestors.delete(value);
    return node;
  } catch {
    return stringNode(REDACTED_MARKER);
  }
}

/** Reads one already-fetched descriptor; an accessor is never invoked. */
function normalizeDescriptor(
  descriptor: PropertyDescriptor | undefined,
  ancestors: WeakSet<object>,
  depth: number,
  secrets: readonly string[] | undefined,
): SizeNode | undefined {
  if (descriptor === undefined) return scalarNull();
  if (!("value" in descriptor)) return stringNode(REDACTED_MARKER);
  return normalize(descriptor.value, ancestors, depth + 1, secrets);
}

function scalarNull(): SizeNode {
  return { kind: "scalar", value: null, chars: 4, bytes: 4 };
}

function stringNode(value: string): SizeNode {
  return { kind: "string", value, ...stringSize(value) };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

// Strings have been repaired to well-formed UTF-16 before measuring them.
function stringSize(value: string): Size {
  let chars = 2;
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && code <= 0x7e && code !== 0x22 && code !== 0x5c) {
      chars += 1;
      bytes += 1;
      continue;
    }
    if (code === 0x22 || code === 0x5c) {
      chars += 2;
      bytes += 2;
      continue;
    }
    if (code < 0x20) {
      const escapedLen =
        code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
      chars += escapedLen;
      bytes += escapedLen;
      continue;
    }
    if (isHighSurrogate(code)) {
      chars += 2;
      bytes += 4;
      index += 1;
      continue;
    }
    chars += 1;
    bytes += code < 0x800 ? 2 : 3;
  }
  return { chars, bytes };
}

function arrayNode(children: SizeNode[]): SizeNode {
  let chars = 2 + Math.max(0, children.length - 1);
  let bytes = chars;
  for (const child of children) {
    chars += child.chars;
    bytes += child.bytes;
  }
  return { kind: "array", children, value: children.map((child) => child.value), chars, bytes };
}

function objectNode(entries: Entry[]): SizeNode & { kind: "object" } {
  let chars = 2 + Math.max(0, entries.length - 1);
  let bytes = chars;
  for (const entry of entries) {
    chars += entry.keySize.chars + 1 + entry.node.chars;
    bytes += entry.keySize.bytes + 1 + entry.node.bytes;
  }
  return {
    kind: "object",
    entries,
    value: Object.fromEntries(entries.map((entry) => [entry.key, entry.node.value])),
    chars,
    bytes,
  };
}

function fits(size: Size, chars: number, bytes: number): boolean {
  return size.chars <= chars && size.bytes <= bytes;
}

function minimum(node: SizeNode): Size {
  return node.kind === "scalar" ? node : { chars: 2, bytes: 2 };
}

function pointer(path: string, key: string | number): string {
  return `${path}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function addCut(collector: CutCollector | undefined, cut: TruncationCut): void {
  if (collector === undefined) return;
  if (collector.cuts.length >= MAX_CUTS) {
    collector.truncated = true;
    return;
  }
  const text = JSON.stringify(cut);
  const chars = text.length + 1;
  const bytes = Buffer.byteLength(text, "utf8") + 1;
  if (
    collector.chars + chars > collector.maxChars ||
    collector.bytes + bytes > collector.maxBytes
  ) {
    collector.truncated = true;
    return;
  }
  collector.cuts.push(cut);
  collector.chars += chars;
  collector.bytes += bytes;
}

function fitNode(
  node: SizeNode,
  chars: number,
  bytes: number,
  path: string,
  cuts: CutCollector | undefined,
): SizeNode | undefined {
  if (fits(node, chars, bytes)) return node;
  if (!fits(minimum(node), chars, bytes)) return undefined;
  if (node.kind === "string") {
    let retained = 0;
    let usedChars = 2;
    let usedBytes = 2;
    while (retained < node.value.length) {
      const code = node.value.charCodeAt(retained);
      let cpChars = 1;
      let cpBytes = 1;
      let step = 1;
      if (code === 0x22 || code === 0x5c) {
        cpChars = 2;
        cpBytes = 2;
      } else if (code < 0x20) {
        cpChars = code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
        cpBytes = cpChars;
      } else if (isHighSurrogate(code)) {
        cpChars = 2;
        cpBytes = 4;
        step = 2;
      } else if (code >= 0x80) {
        cpBytes = code < 0x800 ? 2 : 3;
      }
      if (usedChars + cpChars > chars || usedBytes + cpBytes > bytes) break;
      usedChars += cpChars;
      usedBytes += cpBytes;
      retained += step;
    }
    addCut(cuts, {
      path,
      kind: "string",
      originalChars: node.value.length,
      retainedChars: retained,
    });
    return {
      kind: "string",
      value: node.value.slice(0, retained),
      chars: usedChars,
      bytes: usedBytes,
    };
  }
  if (node.kind === "array") {
    const children: SizeNode[] = [];
    let remainingChars = chars - 2;
    let remainingBytes = bytes - 2;
    for (const child of node.children) {
      const comma = children.length > 0 ? 1 : 0;
      const retained = fitNode(
        child,
        remainingChars - comma,
        remainingBytes - comma,
        pointer(path, children.length),
        cuts,
      );
      if (retained === undefined) break;
      children.push(retained);
      remainingChars -= retained.chars + comma;
      remainingBytes -= retained.bytes + comma;
    }
    if (children.length !== node.children.length) {
      addCut(cuts, {
        path,
        kind: "array",
        originalCount: node.children.length,
        retainedCount: children.length,
      });
    }
    return arrayNode(children);
  }
  if (node.kind === "object") return fitObject(node, chars, bytes, path, cuts);
  return undefined;
}

// Median-of-medians keeps both selection and water filling linear, even for adversarial keys.
function median(values: number[]): number {
  if (values.length <= 5)
    return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
  const medians: number[] = [];
  for (let index = 0; index < values.length; index += 5) {
    medians.push(median(values.slice(index, index + 5)));
  }
  return selectMedian(medians, Math.floor(medians.length / 2));
}

function selectMedian(values: number[], index: number): number {
  const pivot = median(values);
  const low = values.filter((value) => value < pivot);
  const equalCount = values.reduce((count, value) => count + Number(value === pivot), 0);
  if (index < low.length) return selectMedian(low, index);
  if (index < low.length + equalCount) return pivot;
  return selectMedian(
    values.filter((value) => value > pivot),
    index - low.length - equalCount,
  );
}

function waterLevel(costs: number[], budget: number): number {
  let candidates = costs;
  let settled = 0;
  let largeCount = 0;
  while (candidates.length > 0) {
    const pivot = median(candidates);
    let smallSum = 0;
    let smallCount = 0;
    for (const cost of candidates) {
      if (cost <= pivot) {
        smallSum += cost;
        smallCount += 1;
      }
    }
    const larger = candidates.length - smallCount;
    if (settled + smallSum + (largeCount + larger) * pivot <= budget) {
      settled += smallSum;
      candidates = candidates.filter((cost) => cost > pivot);
    } else {
      largeCount += candidates.filter((cost) => cost >= pivot).length;
      candidates = candidates.filter((cost) => cost < pivot);
    }
  }
  return largeCount === 0 ? Number.POSITIVE_INFINITY : Math.max(0, (budget - settled) / largeCount);
}

function affordable(costs: number[], budget: number): Set<number> {
  const retained = new Set<number>();
  let candidates = costs.map((cost, index) => ({ cost, index }));
  while (candidates.length > 0) {
    const pivot = median(candidates.map((entry) => entry.cost));
    const low = candidates.filter((entry) => entry.cost < pivot);
    const sum = low.reduce((total, entry) => total + entry.cost, 0);
    if (sum > budget) {
      candidates = low;
      continue;
    }
    for (const entry of low) retained.add(entry.index);
    budget -= sum;
    for (const entry of candidates) {
      if (entry.cost !== pivot) continue;
      if (entry.cost > budget) return retained;
      retained.add(entry.index);
      budget -= entry.cost;
    }
    candidates = candidates.filter((entry) => entry.cost > pivot);
  }
  return retained;
}

function fitObject(
  node: SizeNode & { kind: "object" },
  chars: number,
  bytes: number,
  path: string,
  cuts: CutCollector | undefined,
): SizeNode {
  const availableChars = chars - 2;
  const availableBytes = bytes - 2;
  if (availableChars < 1 || availableBytes < 1) {
    addCut(cuts, {
      path,
      kind: "object",
      originalKeys: node.entries.length,
      retainedKeys: 0,
      omittedKeys: node.entries.slice(0, 20).map((entry) => entry.key),
    });
    return objectNode([]);
  }
  const ratio = availableBytes > 0 ? availableChars / availableBytes : 1;
  const cost = (size: Size): number => Math.max(size.chars, size.bytes * ratio);
  // Charging a comma to every entry leaves one spare character and avoids boundary special cases.
  const keyCosts = node.entries.map((entry) =>
    cost({ chars: entry.keySize.chars + 2, bytes: entry.keySize.bytes + 2 }),
  );
  const minimumCosts = node.entries.map(
    (entry, index) => (keyCosts[index] ?? 0) + cost(minimum(entry.node)),
  );
  const retained = affordable(minimumCosts, availableChars);
  const fullCosts = node.entries.map((entry, index) =>
    retained.has(index) ? (keyCosts[index] ?? 0) + cost(entry.node) : 0,
  );
  const minimumTotal = minimumCosts.reduce(
    (sum, cost, index) => sum + (retained.has(index) ? cost : 0),
    0,
  );
  const surplusCosts = fullCosts.map((cost, index) =>
    Math.max(0, cost - (minimumCosts[index] ?? 0)),
  );
  const level = waterLevel(surplusCosts, Math.max(0, availableChars - minimumTotal));
  const entries: Entry[] = [];
  const omitted: string[] = [];
  for (let index = 0; index < node.entries.length; index += 1) {
    const entry = node.entries[index];
    if (entry === undefined) continue;
    if (!retained.has(index)) {
      if (omitted.length < 20) omitted.push(entry.key);
      continue;
    }
    const allocation =
      (minimumCosts[index] ?? 0) +
      Math.min(surplusCosts[index] ?? 0, level) -
      (keyCosts[index] ?? 0);
    const child = fitNode(
      entry.node,
      Math.floor(allocation + 1e-8),
      Math.floor(allocation / ratio + 1e-8),
      pointer(path, entry.key),
      cuts,
    );
    if (child !== undefined) entries.push({ ...entry, node: child });
    else if (omitted.length < 20) omitted.push(entry.key);
  }
  if (entries.length !== node.entries.length) {
    addCut(cuts, {
      path,
      kind: "object",
      originalKeys: node.entries.length,
      retainedKeys: entries.length,
      omittedKeys: omitted,
    });
  }
  return objectNode(entries);
}

function truncateEnvelope(
  root: SizeNode & { kind: "object" },
  maxChars: number,
  maxBytes: number,
): Record<string, unknown> {
  const reason = `serialized output exceeded ${maxChars} characters or ${maxBytes} UTF-8 bytes`;
  const valueEntry = root.entries.find((entry) => entry.key === "value");
  const base = objectNode(root.entries.filter((entry) => entry.key !== "value"));
  const maxCutChars = Math.floor(maxChars / 3);
  const maxCutBytes = Math.floor(maxBytes / 3);
  let reservedChars = 0;
  let reservedBytes = 0;
  for (let attempt = 0; ; attempt += 1) {
    const collector: CutCollector = {
      cuts: [],
      maxChars: maxCutChars,
      maxBytes: maxCutBytes,
      chars: 0,
      bytes: 0,
      truncated: false,
    };
    const info: TruncationInfo = {
      originalChars: root.chars,
      originalBytes: root.bytes,
      finalChars: maxChars,
      finalBytes: maxBytes,
      reason,
      cuts: collector.cuts,
    };
    const metadata = { truncated: true, truncationInfo: info };
    const metadataSize = jsonSize(metadata);
    // Two joined objects replace one pair of braces with a comma.
    const budgetChars = maxChars - metadataSize.chars + 1 - reservedChars;
    const budgetBytes = maxBytes - metadataSize.bytes + 1 - reservedBytes;
    let retainedBase: SizeNode = base;
    const valueOverheadChars = valueEntry === undefined ? 0 : valueEntry.keySize.chars + 2;
    const valueOverheadBytes = valueEntry === undefined ? 0 : valueEntry.keySize.bytes + 2;
    const minValue = valueEntry === undefined ? { chars: 0, bytes: 0 } : minimum(valueEntry.node);
    if (
      !fits(
        base,
        budgetChars - valueOverheadChars - minValue.chars,
        budgetBytes - valueOverheadBytes - minValue.bytes,
      )
    ) {
      retainedBase =
        fitNode(base, Math.floor(budgetChars / 2), Math.floor(budgetBytes / 2), "", undefined) ??
        objectNode([]);
    }
    const output = { ...(retainedBase.value as Record<string, unknown>) };
    let retainedValue: SizeNode | undefined;
    if (valueEntry !== undefined) {
      retainedValue = fitNode(
        valueEntry.node,
        budgetChars - retainedBase.chars - valueOverheadChars,
        budgetBytes - retainedBase.bytes - valueOverheadBytes,
        "/value",
        collector,
      );
      if (retainedValue !== undefined) output["value"] = retainedValue.value;
    }
    if (collector.truncated) Object.assign(info, { cutsTruncated: true });
    const actualMetadata = jsonSize(metadata);
    const extraChars = actualMetadata.chars - metadataSize.chars;
    const extraBytes = actualMetadata.bytes - metadataSize.bytes;
    if (extraChars > reservedChars || extraBytes > reservedBytes) {
      // At most four allocations: the last reserves the collector's complete bounded capacity.
      reservedChars = attempt >= 2 ? maxCutChars + 32 : Math.max(reservedChars, extraChars);
      reservedBytes = attempt >= 2 ? maxCutBytes + 32 : Math.max(reservedBytes, extraBytes);
      continue;
    }
    const valueChars = retainedValue === undefined ? 0 : valueOverheadChars + retainedValue.chars;
    const valueBytes = retainedValue === undefined ? 0 : valueOverheadBytes + retainedValue.bytes;
    const chars = retainedBase.chars + valueChars + actualMetadata.chars - 1;
    const bytes = retainedBase.bytes + valueBytes + actualMetadata.bytes - 1;
    Object.assign(output, metadata);
    finalizeInfo(info, chars, bytes);
    return output;
  }
}

function jsonSize(value: unknown): Size {
  const text = JSON.stringify(value);
  return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
}

function finalizeInfo(info: TruncationInfo, chars: number, bytes: number): void {
  const mutable = info as { finalChars: number; finalBytes: number };
  const originalDigits = String(info.finalChars).length + String(info.finalBytes).length;
  // Only the decimal digit counts can change after allocation, not the output tree.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const difference =
      String(mutable.finalChars).length + String(mutable.finalBytes).length - originalDigits;
    if (mutable.finalChars === chars + difference && mutable.finalBytes === bytes + difference)
      break;
    mutable.finalChars = chars + difference;
    mutable.finalBytes = bytes + difference;
  }
}
