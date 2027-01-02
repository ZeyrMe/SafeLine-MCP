import type { ApprovalNotices } from "../approval/contracts.js";
import type { ApiExecutionFailure } from "../execution/results.js";
import type {
  ResourceCandidate,
  ResourceDetection,
  ResourceObserver,
  ResourceReference,
} from "../resources/contracts.js";
import { detectResourceString, estimateResourceDecodeBytes } from "../resources/detect.js";
import type { ResourceSession, ResourceTransaction } from "../resources/store.js";
import {
  childValueStructure,
  createTextRedactor,
  isSensitiveFieldName,
  REDACTED_MARKER,
  type SecretRef,
  type ValueStructure,
} from "../security/redaction-policy.js";
import type { TruncationCut, TruncationInfo } from "../types/contracts.js";
import type { ExecutionSummary, ExecutionTermination } from "./runtime.js";

export const DEFAULT_OUTPUT_MAX_CHARS = 24_000;
export const HARD_OUTPUT_MAX_CHARS = 120_000;
export const DEFAULT_OUTPUT_MAX_BYTES = 65_536;
export const HARD_OUTPUT_MAX_BYTES = 262_144;
const MAX_NORMALIZE_NODES = 100_000;
const RESOURCE_SCAN_STRING_CHARS = 512;

const MAX_LOG_ENTRIES = 50;
const MAX_LOG_CHARS = 4_000;
const MAX_ERROR_CHARS = 4_000;
const MAX_DEPTH = 128;
const MAX_CUTS = 40;
// Matches the transport response cap (4 MiB) so a legitimate response body is
// narrowed by output truncation, never collapsed by the redaction text budget.
const OUTPUT_TEXT_BUDGET_CHARS = 4 * 1024 * 1024;
const MIN_RESOURCE_CANDIDATE_BYTES = 2_048;
const MAX_RESOURCE_REFS = 32;
const MAX_DETECTED_CANDIDATES = 256;
const MAX_RESOURCE_DECODED_BYTES = 8 * 1024 * 1024;
const MAX_RESOURCE_METADATA_CHARS = 6_000;
const MAX_RESOURCE_METADATA_BYTES = 12_000;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const RESOURCE_SENTINEL = "[Resource]";
const RESOURCE_OMITTED = "[Resource omitted]";

type OutputNormalizationLoss =
  | "circular"
  | "max-depth"
  | "node-budget"
  | "accessor"
  | "unsupported"
  | "redaction-budget"
  | "media-omitted"
  | "media-budget"
  | "snapshot-unavailable";

type OutputRecovery = "complete" | "partial" | "unavailable";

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

export interface FormatAndTruncateOutputInput extends ApprovalNotices {
  readonly instance: string;
  readonly mode: "search" | "execute" | "tool";
  readonly ok: boolean;
  readonly value?: unknown;
  readonly hints?: readonly { code: string; message: string; example: string }[];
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
  readonly resources?: {
    readonly session: ResourceSession;
    readonly instance: string;
    readonly allowOffload?: boolean;
    readonly signal?: AbortSignal;
    readonly observe?: ResourceObserver;
  };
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
    | { readonly kind: "string"; readonly value: string; readonly atom?: true }
    | { readonly kind: "scalar"; readonly value: number | boolean | null }
    | { readonly kind: "array"; readonly value: unknown[]; readonly children: SizeNode[] }
    | {
        readonly kind: "object";
        readonly value: Record<string, unknown>;
        readonly entries: Entry[];
      }
  );

interface NormalizationState {
  nodes: number;
  hasLargeString: boolean;
  readonly secretRefs: readonly SecretRef[];
  readonly redact: ReturnType<typeof createTextRedactor>;
  readonly losses: Set<OutputNormalizationLoss>;
}

interface CutCollector {
  readonly cuts: TruncationCut[];
  readonly maxChars: number;
  readonly maxBytes: number;
  chars: number;
  bytes: number;
  truncated: boolean;
}

export function formatAndTruncateOutput(input: FormatAndTruncateOutputInput): FormattedOutput {
  const result = formatEnvelope(input);
  if (input.termination === undefined) return result;
  const { kind, source, stage } = input.termination;
  return { ...result, termination: { kind, source, stage } };
}

function formatEnvelope(input: FormatAndTruncateOutputInput): FormattedOutput {
  const secretRefs = toSecretRefs(input.secrets);
  const redact = createTextRedactor("business", {
    secrets: secretRefs,
    budget: { maxTextChars: OUTPUT_TEXT_BUDGET_CHARS },
  });
  const logs = prepareLogs(input.logs, redact);
  const envelope: Record<string, unknown> = {
    instance: input.instance,
    mode: input.mode,
    ok: input.ok,
  };
  if (input.approvalUnavailable === true) envelope["approvalUnavailable"] = true;
  if (input.approvalIgnored === true) envelope["approvalIgnored"] = true;
  if (input.error !== undefined) {
    envelope["error"] = {
      kind: input.error.kind,
      message: clipString(redact(input.error.message).text.toWellFormed(), MAX_ERROR_CHARS),
      ...(input.error.detail === undefined ? {} : { detail: input.error.detail }),
    };
  }
  if (input.requestCount !== undefined) envelope["requestCount"] = input.requestCount;
  if (input.httpAttempts !== undefined) envelope["httpAttempts"] = input.httpAttempts;
  if (input.executionSummary !== undefined) envelope["executionSummary"] = input.executionSummary;
  if (input.termination !== undefined) envelope["termination"] = input.termination;
  if (input.hints !== undefined) envelope["hints"] = input.hints;
  envelope["logs"] = logs.entries;
  if (logs.truncated) envelope["logsTruncated"] = true;
  if (input.value !== undefined) envelope["value"] = input.value;

  // Normalize exactly once. All later allocations share immutable, already-sized subtrees.
  const state: NormalizationState = {
    nodes: 0,
    hasLargeString: false,
    secretRefs,
    redact,
    losses: new Set(),
  };
  const root = normalize(
    envelope,
    new WeakSet(),
    0,
    state,
    input.mode === "search" ? "metadata" : "value",
  );
  if (root?.kind !== "object") throw new Error("Output envelope must be an object");
  const maxChars = input.truncate === false ? HARD_OUTPUT_MAX_CHARS : DEFAULT_OUTPUT_MAX_CHARS;
  const maxBytes = input.truncate === false ? HARD_OUTPUT_MAX_BYTES : DEFAULT_OUTPUT_MAX_BYTES;
  const resources =
    input.resources !== undefined && input.ok && input.mode !== "search"
      ? input.resources
      : undefined;
  if (resources === undefined) {
    if (state.losses.size === 0 && fits(root, maxChars, maxBytes)) {
      return {
        isError: !input.ok,
        text: JSON.stringify(root.value),
        structuredContent: root.value,
      };
    }
    return renderFormatted(
      root,
      maxChars,
      maxBytes,
      state.losses,
      {},
      state.losses.size > 0,
      input.ok,
    );
  }
  return formatWithResources(input, resources, root, state, maxChars, maxBytes);
}

function prepareLogs(
  logs: readonly string[],
  redact: NormalizationState["redact"],
): { entries: string[]; truncated: boolean } {
  const entries: string[] = [];
  let remaining = MAX_LOG_CHARS;
  let truncated = logs.length > MAX_LOG_ENTRIES;
  for (const raw of logs) {
    if (entries.length >= MAX_LOG_ENTRIES) break;
    const redacted = redact(raw).text.toWellFormed();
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

function normalize(
  raw: unknown,
  ancestors: WeakSet<object>,
  depth: number,
  state: NormalizationState,
  structure: ValueStructure,
): SizeNode | undefined {
  const value = raw;
  if (state.nodes >= MAX_NORMALIZE_NODES) {
    state.losses.add("node-budget");
    return undefined;
  }
  state.nodes += 1;
  if (typeof value === "string") {
    const safe = safeString(value, state);
    if (safe.length >= RESOURCE_SCAN_STRING_CHARS) state.hasLargeString = true;
    return stringNode(safe);
  }
  // A bigint is a primitive: converting it runs no model-supplied logic.
  if (typeof value === "bigint") return stringNode(value.toString());
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    const finite = typeof value !== "number" || Number.isFinite(value);
    if (!finite) state.losses.add("unsupported");
    const scalar = finite ? value : null;
    const chars = String(scalar).length;
    return { kind: "scalar", value: Object.is(scalar, -0) ? 0 : scalar, chars, bytes: chars };
  }
  if (typeof value !== "object") {
    state.losses.add("unsupported");
    return undefined;
  }
  if (ancestors.has(value)) {
    state.losses.add("circular");
    return stringNode("[Circular]");
  }
  if (depth >= MAX_DEPTH) {
    state.losses.add("max-depth");
    return stringNode("[MaxDepth]");
  }
  // Never run model-supplied logic here: read property descriptors instead of
  // invoking accessors or `toJSON`. Anything that is not plain JSON data is
  // replaced by the fixed marker rather than inspected. Sandbox results are
  // JSON-parsed before they reach the host, so no Proxy can legitimately
  // arrive here; detecting one would itself require running its traps.
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    const isArray = Array.isArray(value) && prototype === Array.prototype;
    if (!isArray && prototype !== Object.prototype && prototype !== null) {
      state.losses.add("unsupported");
      return stringNode(REDACTED_MARKER);
    }
    ancestors.add(value);
    let node: SizeNode;
    if (isArray) {
      const children: SizeNode[] = [];
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
      const length =
        lengthDescriptor !== undefined &&
        "value" in lengthDescriptor &&
        typeof lengthDescriptor.value === "number"
          ? lengthDescriptor.value
          : 0;
      let index = 0;
      for (; index < length; index += 1) {
        if (state.nodes >= MAX_NORMALIZE_NODES) {
          state.losses.add("node-budget");
          break;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        const child = normalizeDescriptor(descriptor, ancestors, depth, state, structure);
        if (child === undefined) {
          state.nodes += 1;
          state.losses.add("unsupported");
          children.push(scalarNull());
        } else {
          children.push(child);
        }
      }
      if (index < length) state.losses.add("node-budget");
      node = arrayNode(children);
    } else {
      const entries = new Map<string, Entry>();
      const nextSuffix = new Map<string, number>();
      for (const rawKey in value) {
        if (state.nodes >= MAX_NORMALIZE_NODES) {
          state.losses.add("node-budget");
          break;
        }
        if (!Object.hasOwn(value, rawKey)) continue;
        const safeKey = safeString(rawKey, state);
        let child: SizeNode | undefined;
        if (isSensitiveFieldName(rawKey, structure)) {
          state.nodes += 1;
          child = stringNode(REDACTED_MARKER);
        } else {
          const descriptor = Object.getOwnPropertyDescriptor(value, rawKey);
          if (descriptor === undefined || !descriptor.enumerable) continue;
          child = normalizeDescriptor(
            descriptor,
            ancestors,
            depth,
            state,
            childValueStructure(structure, rawKey),
          );
        }
        if (child === undefined) {
          state.losses.add("unsupported");
          continue;
        }
        let key = safeKey;
        let suffix = nextSuffix.get(safeKey) ?? 2;
        while (entries.has(key)) {
          key = `${safeKey}#${String(suffix)}`;
          suffix += 1;
        }
        nextSuffix.set(safeKey, suffix);
        entries.set(key, { key, keySize: stringSize(key), node: child });
      }
      const symbols = Object.getOwnPropertySymbols(value);
      for (const symbol of symbols) {
        if (Object.getOwnPropertyDescriptor(value, symbol)?.enumerable === true) {
          state.losses.add("unsupported");
          break;
        }
      }
      node = objectNode([...entries.values()]);
    }
    ancestors.delete(value);
    return node;
  } catch {
    state.losses.add("unsupported");
    return stringNode(REDACTED_MARKER);
  }
}

/** Reads one already-fetched descriptor; an accessor is never invoked. */
function normalizeDescriptor(
  descriptor: PropertyDescriptor | undefined,
  ancestors: WeakSet<object>,
  depth: number,
  state: NormalizationState,
  structure: ValueStructure,
): SizeNode | undefined {
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor)) {
    state.nodes += 1;
    state.losses.add("accessor");
    return stringNode(REDACTED_MARKER);
  }
  return normalize(descriptor.value, ancestors, depth + 1, state, structure);
}

function scalarNull(): SizeNode {
  return { kind: "scalar", value: null, chars: 4, bytes: 4 };
}

function stringNode(value: string): SizeNode {
  return { kind: "string", value, ...stringSize(value) };
}

function atomStringNode(value: string): SizeNode {
  return { kind: "string", value, atom: true, ...stringSize(value) };
}

function safeString(value: string, state: NormalizationState): string {
  const redacted = state.redact(value);
  if (redacted.truncated) state.losses.add("redaction-budget");
  const wellFormed = redacted.text.toWellFormed();
  if (wellFormed !== redacted.text) state.losses.add("unsupported");
  return wellFormed;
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
    // Resource markers are semantic atoms: a partial `[Resource…` must never escape.
    if (node.atom === true) return undefined;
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
  let minimumTotal = 0;
  const surplusCosts = node.entries.map((entry, index) => {
    if (!retained.has(index)) return 0;
    const minimumCost = minimumCosts[index] ?? 0;
    minimumTotal += minimumCost;
    return Math.max(0, (keyCosts[index] ?? 0) + cost(entry.node) - minimumCost);
  });
  const level = surplusCosts.some((surplus) => surplus > 0)
    ? waterLevel(surplusCosts, Math.max(0, availableChars - minimumTotal))
    : 0;
  const entries: Entry[] = [];
  const omitted: string[] = [];
  for (let index = 0; index < node.entries.length; index += 1) {
    const entry = node.entries[index];
    if (entry === undefined) continue;
    if (!retained.has(index)) {
      if (omitted.length < 20) omitted.push(entry.key);
      continue;
    }
    if (entry.node.kind === "scalar") {
      entries.push(entry);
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
  extras: Record<string, unknown> = {},
  reason = `serialized output exceeded ${maxChars} characters or ${maxBytes} UTF-8 bytes`,
): Record<string, unknown> {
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
    const metadata = { ...extras, truncated: true, truncationInfo: info };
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

interface OmittedResourceDecision {
  readonly kind: "omit";
}

interface OffloadedResourceDecision {
  readonly kind: "offload";
}

type ResourceDecision = OmittedResourceDecision | OffloadedResourceDecision;

interface ResourcePlan {
  readonly decisions: Map<string, ResourceDecision>;
  readonly candidates: ResourceCandidate[];
}

function recordOmittedResource(
  plan: ResourcePlan,
  losses: Set<OutputNormalizationLoss>,
  path: string,
  reason: "invalid_media" | "unsupported_media" | "unsafe_media" | "media_budget",
): void {
  plan.decisions.set(path, { kind: "omit" });
  losses.add("media-omitted");
  if (reason === "media_budget") losses.add("media-budget");
}

function collectResourcePlan(
  value: SizeNode,
  secrets: readonly SecretRef[],
  losses: Set<OutputNormalizationLoss>,
): ResourcePlan {
  const plan: ResourcePlan = { decisions: new Map(), candidates: [] };
  let detected = 0;
  let scannedBytes = 0;
  let offloadBytes = 0;
  const chargeScan = (bytes: number): boolean => {
    if (bytes > MAX_RESOURCE_DECODED_BYTES - scannedBytes) return false;
    scannedBytes += bytes;
    return true;
  };

  const visit = (node: SizeNode, path: string): void => {
    if (node.kind === "string") {
      const estimate = estimateResourceDecodeBytes(node.value);
      if (estimate === undefined) return;
      const canDetect =
        detected < MAX_DETECTED_CANDIDATES &&
        plan.candidates.length < MAX_RESOURCE_REFS &&
        offloadBytes < MAX_RESOURCE_DECODED_BYTES &&
        chargeScan(estimate);
      if (!canDetect) {
        recordOmittedResource(plan, losses, path, "media_budget");
        return;
      }
      detected += 1;
      let decision: ResourceDetection;
      try {
        decision = detectResourceString(node.value, secrets, chargeScan);
      } catch {
        recordOmittedResource(plan, losses, path, "media_budget");
        return;
      }
      if (decision.decision === "keep") return;
      if (decision.decision === "omit") {
        recordOmittedResource(plan, losses, path, decision.reason);
        return;
      }
      const bytes = decision.bytes.byteLength;
      if (
        plan.candidates.length >= MAX_RESOURCE_REFS ||
        offloadBytes + bytes > MAX_RESOURCE_DECODED_BYTES
      ) {
        recordOmittedResource(plan, losses, path, "media_budget");
        return;
      }
      offloadBytes += bytes;
      plan.decisions.set(path, { kind: "offload" });
      plan.candidates.push({
        path,
        kind: decision.kind,
        mimeType: decision.mimeType,
        bytes: decision.bytes,
      });
      return;
    }
    if (node.kind === "array") {
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index];
        if (child !== undefined) visit(child, pointer(path, index));
      }
      return;
    }
    if (node.kind === "object") {
      for (const entry of node.entries) visit(entry.node, pointer(path, entry.key));
    }
  };

  visit(value, "/value");
  return plan;
}

function rewriteResourceValue(
  node: SizeNode,
  path: string,
  decisions: ReadonlyMap<string, ResourceDecision>,
  retainedUrisByPath: ReadonlyMap<string, ResourceReference>,
  losses: Set<OutputNormalizationLoss>,
): SizeNode {
  if (node.kind === "string") {
    const decision = decisions.get(path);
    if (decision === undefined) return node;
    if (decision.kind === "offload" && retainedUrisByPath.has(path)) {
      return atomStringNode(RESOURCE_SENTINEL);
    }
    losses.add("media-omitted");
    if (decision.kind === "offload") losses.add("media-budget");
    return atomStringNode(RESOURCE_OMITTED);
  }
  if (node.kind === "array") {
    let changed = false;
    const children = node.children.map((child, index) => {
      const rewritten = rewriteResourceValue(
        child,
        pointer(path, index),
        decisions,
        retainedUrisByPath,
        losses,
      );
      if (rewritten !== child) changed = true;
      return rewritten;
    });
    return changed ? arrayNode(children) : node;
  }
  if (node.kind === "object") {
    let changed = false;
    const entries = node.entries.map((entry) => {
      const rewritten = rewriteResourceValue(
        entry.node,
        pointer(path, entry.key),
        decisions,
        retainedUrisByPath,
        losses,
      );
      if (rewritten === entry.node) return entry;
      changed = true;
      return { ...entry, node: rewritten };
    });
    return changed ? objectNode(entries) : node;
  }
  return node;
}

function replaceRootValue(
  root: SizeNode & { kind: "object" },
  value: SizeNode,
): SizeNode & {
  kind: "object";
} {
  let changed = false;
  const entries = root.entries.map((entry) => {
    if (entry.key !== "value" || entry.node === value) return entry;
    changed = true;
    return { ...entry, node: value };
  });
  return changed ? objectNode(entries) : root;
}

function makeSnapshotCandidate(
  value: SizeNode,
  losses: Set<OutputNormalizationLoss>,
): ResourceCandidate | undefined {
  // SizeNode owns descriptor-cloned data whose fields and complete strings have
  // already passed the shared policy. Serialize that exact safe representation.
  // A second redaction traversal would both duplicate work and drop JSON keys.
  const safe = value.value;
  const byteLength = typeof safe === "string" ? Buffer.byteLength(safe, "utf8") : value.bytes;
  if (byteLength > MAX_SNAPSHOT_BYTES) {
    losses.add("snapshot-unavailable");
    return undefined;
  }
  let kind: "text" | "json";
  let mimeType: string;
  let serialized: string;
  if (typeof safe === "string") {
    kind = "text";
    mimeType = "text/plain";
    serialized = safe;
  } else if (safe !== null && typeof safe === "object") {
    try {
      serialized = JSON.stringify(safe);
    } catch {
      losses.add("snapshot-unavailable");
      return undefined;
    }
    kind = "json";
    mimeType = "application/json";
  } else {
    return undefined;
  }
  return { path: "/value", kind, mimeType, bytes: Buffer.from(serialized, "utf8") };
}

function resourcesMetadataSize(refs: readonly ResourceReference[], recovery: OutputRecovery): Size {
  return jsonSize({ resources: refs, recovery });
}

function selectResourceReferences(refs: readonly ResourceReference[]): ResourceReference[] {
  const selected: ResourceReference[] = [];
  for (const ref of refs) {
    if (selected.length >= MAX_RESOURCE_REFS) break;
    const trial = [...selected, ref];
    const size = resourcesMetadataSize(trial, "unavailable");
    if (size.chars > MAX_RESOURCE_METADATA_CHARS || size.bytes > MAX_RESOURCE_METADATA_BYTES) {
      continue;
    }
    selected.push(ref);
  }
  return selected;
}

function refsByPath(refs: readonly ResourceReference[]): Map<string, ResourceReference> {
  const byPath = new Map<string, ResourceReference>();
  for (const ref of refs) byPath.set(ref.path, ref);
  return byPath;
}

function extrasCost(extras: Record<string, unknown>): Size {
  if (Object.keys(extras).length === 0) return { chars: 0, bytes: 0 };
  const size = jsonSize(extras);
  return { chars: size.chars - 1, bytes: size.bytes - 1 };
}

function reasonFor(
  root: SizeNode,
  extras: Record<string, unknown>,
  maxChars: number,
  maxBytes: number,
  losses: ReadonlySet<OutputNormalizationLoss>,
): string {
  const cost = extrasCost(extras);
  const capsExceeded = root.chars + cost.chars > maxChars || root.bytes + cost.bytes > maxBytes;
  const lossText =
    losses.size === 0 ? undefined : `output normalization lost: ${[...losses].sort().join(", ")}`;
  const capsText = `serialized output exceeded ${maxChars} characters or ${maxBytes} UTF-8 bytes`;
  if (lossText !== undefined && capsExceeded) return `${lossText}; ${capsText}`;
  return lossText ?? capsText;
}

function renderFormatted(
  root: SizeNode & { kind: "object" },
  maxChars: number,
  maxBytes: number,
  losses: ReadonlySet<OutputNormalizationLoss>,
  baseExtras: Record<string, unknown>,
  forceTruncated: boolean,
  ok: boolean,
): FormattedOutput {
  const extras: Record<string, unknown> = { ...baseExtras };
  if (losses.size > 0) extras["normalizationLoss"] = [...losses].sort();
  const cost = extrasCost(extras);
  const capsExceeded = root.chars + cost.chars > maxChars || root.bytes + cost.bytes > maxBytes;
  if (!forceTruncated && !capsExceeded) {
    const structuredContent =
      Object.keys(extras).length === 0 ? root.value : { ...root.value, ...extras };
    const text = JSON.stringify(structuredContent);
    if (text.length <= maxChars && Buffer.byteLength(text, "utf8") <= maxBytes) {
      return { isError: !ok, text, structuredContent };
    }
  }
  const output = truncateEnvelope(
    root,
    maxChars,
    maxBytes,
    extras,
    reasonFor(root, extras, maxChars, maxBytes, losses),
  );
  const text = JSON.stringify(output);
  return { isError: !ok, text, structuredContent: output };
}

function resolvePointer(root: Record<string, unknown>, path: string): unknown {
  if (!path.startsWith("/")) return undefined;
  let current: unknown = root;
  for (const part of path.slice(1).split("/")) {
    if (current === null || typeof current !== "object") return undefined;
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function refreshTruncationInfo(content: Record<string, unknown>): void {
  const info = content["truncationInfo"];
  if (info === null || typeof info !== "object") return;
  const mutable = info as { finalChars?: number; finalBytes?: number };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const text = JSON.stringify(content);
    const chars = text.length;
    const bytes = Buffer.byteLength(text, "utf8");
    if (mutable.finalChars === chars && mutable.finalBytes === bytes) return;
    mutable.finalChars = chars;
    mutable.finalBytes = bytes;
  }
}

function retainReferences(
  content: Record<string, unknown>,
  refs: readonly ResourceReference[],
  mediaUris: ReadonlySet<string>,
  snapshotUri: string | undefined,
): ResourceReference[] {
  return refs.filter((ref) => {
    if (ref.uri === snapshotUri) return Object.hasOwn(content, "value");
    if (!mediaUris.has(ref.uri)) return false;
    return resolvePointer(content, ref.path) === RESOURCE_SENTINEL;
  });
}

function applyReferences(
  content: Record<string, unknown>,
  refs: readonly ResourceReference[],
  recovery: OutputRecovery | undefined,
): void {
  if (refs.length > 0) {
    content["resources"] = refs;
  } else {
    delete content["resources"];
  }
  if (recovery === undefined) {
    delete content["recovery"];
  } else {
    content["recovery"] = recovery;
  }
  refreshTruncationInfo(content);
}

function valueWasCut(content: Record<string, unknown>, hadValue: boolean): boolean {
  if (hadValue && !Object.hasOwn(content, "value")) return true;
  const info = content["truncationInfo"];
  if (info === null || typeof info !== "object") return false;
  // The collector records only value cuts. Its bounded diagnostics may omit
  // every path, which must not turn a real cut into a completeness claim.
  if ((info as { cutsTruncated?: unknown }).cutsTruncated === true) return true;
  const cuts = (info as { cuts?: unknown }).cuts;
  if (!Array.isArray(cuts)) return false;
  return cuts.some((cut) => {
    if (cut === null || typeof cut !== "object") return false;
    const path = (cut as { path?: unknown }).path;
    return typeof path === "string" && (path === "/value" || path.startsWith("/value/"));
  });
}

function recoveryFor(options: {
  readonly losses: ReadonlySet<OutputNormalizationLoss>;
  readonly refs: number;
  readonly attempted: boolean;
  readonly valueCut: boolean;
  readonly snapshotUsed: boolean;
  readonly snapshotPartial: boolean;
}): OutputRecovery | undefined {
  if (!options.attempted && options.losses.size === 0 && options.refs === 0) return undefined;
  if (options.refs === 0) return "unavailable";
  if (options.losses.size > 0) return "partial";
  if (options.snapshotUsed && options.snapshotPartial) return "partial";
  if (options.valueCut && !options.snapshotUsed) return "partial";
  return "complete";
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function ensureNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError();
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function rollbackSafely(transaction: ResourceTransaction | undefined): void {
  try {
    transaction?.rollback();
  } catch {
    // The optional resource path must not turn an upstream success into a failure.
  }
}

function finalizeContent(content: Record<string, unknown>, ok: boolean): FormattedOutput {
  refreshTruncationInfo(content);
  const text = JSON.stringify(content);
  return { isError: !ok, text, structuredContent: content };
}

function validateFinalOutput(result: FormattedOutput, maxChars: number, maxBytes: number): void {
  if (result.text.length > maxChars || Buffer.byteLength(result.text, "utf8") > maxBytes) {
    throw new Error("Output exceeded its final serialization budget");
  }
  JSON.parse(result.text);
}

function minimalFormatted(
  input: FormatAndTruncateOutputInput,
  root: SizeNode & { kind: "object" },
): FormattedOutput {
  const content: Record<string, unknown> = {
    instance: root.value["instance"],
    mode: input.mode,
    ok: input.ok,
  };
  if (input.approvalUnavailable === true) content["approvalUnavailable"] = true;
  if (input.approvalIgnored === true) content["approvalIgnored"] = true;
  if (Object.hasOwn(root.value, "value")) content["value"] = RESOURCE_OMITTED;
  content["truncated"] = true;
  content["recovery"] = "unavailable";
  content["normalizationLoss"] = ["media-omitted"];
  return { isError: !input.ok, text: JSON.stringify(content), structuredContent: content };
}

function renderOmissionFallback(
  input: FormatAndTruncateOutputInput,
  root: SizeNode & { kind: "object" },
  plan: ResourcePlan,
  losses: Set<OutputNormalizationLoss>,
  maxChars: number,
  maxBytes: number,
): FormattedOutput {
  losses.add(plan.decisions.size > 0 ? "media-omitted" : "snapshot-unavailable");
  const valueEntry = root.entries.find((entry) => entry.key === "value");
  if (valueEntry !== undefined && plan.decisions.size > 0) {
    const rewritten = rewriteResourceValue(
      valueEntry.node,
      "/value",
      plan.decisions,
      new Map(),
      losses,
    );
    root = replaceRootValue(root, rewritten);
  }
  return renderFormatted(
    root,
    maxChars,
    maxBytes,
    losses,
    { recovery: "unavailable" },
    true,
    input.ok,
  );
}

function formatWithResources(
  input: FormatAndTruncateOutputInput,
  resources: NonNullable<FormatAndTruncateOutputInput["resources"]>,
  root: SizeNode & { kind: "object" },
  state: NormalizationState,
  maxChars: number,
  maxBytes: number,
): FormattedOutput {
  const losses = state.losses;
  const hadValue = root.entries.some((entry) => entry.key === "value");
  let plan: ResourcePlan | undefined;
  let transaction: ResourceTransaction | undefined;
  let committed = false;

  try {
    ensureNotAborted(resources.signal);
    const valueEntry = root.entries.find((entry) => entry.key === "value");
    plan =
      valueEntry === undefined ||
      !state.hasLargeString ||
      valueEntry.node.bytes < MIN_RESOURCE_CANDIDATE_BYTES
        ? { decisions: new Map(), candidates: [] }
        : collectResourcePlan(valueEntry.node, state.secretRefs, losses);
    const mediaAttempted = plan.decisions.size > 0;
    if (resources.allowOffload === false) {
      return mediaAttempted
        ? renderOmissionFallback(input, root, plan, losses, maxChars, maxBytes)
        : renderFormatted(root, maxChars, maxBytes, losses, {}, losses.size > 0, input.ok);
    }
    const likelyTruncated = !fits(root, maxChars, maxBytes);
    const snapshotCandidate =
      !mediaAttempted && valueEntry !== undefined && likelyTruncated
        ? makeSnapshotCandidate(valueEntry.node, losses)
        : undefined;
    const requested = [...plan.candidates];
    if (snapshotCandidate !== undefined) requested.push(snapshotCandidate);
    if (
      requested.length === 0 &&
      plan.decisions.size === 0 &&
      losses.size === 0 &&
      fits(root, maxChars, maxBytes)
    ) {
      return {
        isError: !input.ok,
        text: JSON.stringify(root.value),
        structuredContent: root.value,
      };
    }
    if (requested.length > 0) {
      try {
        transaction = resources.session.reserve(resources.instance, requested, resources.observe);
      } catch (error) {
        if (isAbortError(error)) throw error;
        transaction = undefined;
      }
      ensureNotAborted(resources.signal);
    }
    const references = transaction?.references ?? [];
    const referencesByPath = refsByPath(references);

    if (mediaAttempted && valueEntry !== undefined) {
      const available = plan.candidates
        .map((candidate) => referencesByPath.get(candidate.path))
        .filter((ref): ref is ResourceReference => ref !== undefined);
      const selected = selectResourceReferences(available);
      const selectedByPath = refsByPath(selected);
      const rewritten = rewriteResourceValue(
        valueEntry.node,
        "/value",
        plan.decisions,
        selectedByPath,
        losses,
      );
      const rooted = replaceRootValue(root, rewritten);
      const mediaUris = new Set(selected.map((ref) => ref.uri));
      const content = renderFormatted(
        rooted,
        maxChars,
        maxBytes,
        losses,
        selected.length === 0
          ? {}
          : { resources: selected, recovery: "unavailable" satisfies OutputRecovery },
        losses.size > 0,
        input.ok,
      ).structuredContent;
      const cut = valueWasCut(content, hadValue);
      const retained = retainReferences(content, selected, mediaUris, undefined);
      const recovery = recoveryFor({
        losses,
        refs: retained.length,
        attempted: true,
        valueCut: cut,
        snapshotUsed: false,
        snapshotPartial: false,
      });
      applyReferences(content, retained, recovery);
      const formatted = finalizeContent(content, input.ok);
      validateFinalOutput(formatted, maxChars, maxBytes);
      const selectedUris = retained.map((ref) => ref.uri);
      if (selectedUris.length === 0) {
        rollbackSafely(transaction);
        transaction = undefined;
      } else {
        ensureNotAborted(resources.signal);
        transaction?.commit(selectedUris, resources.signal);
        committed = true;
      }
      return formatted;
    }

    if (snapshotCandidate !== undefined) {
      const snapshotRef = references.find((ref) => ref.path === "/value");
      if (snapshotRef !== undefined) {
        const probe = renderFormatted(
          root,
          maxChars,
          maxBytes,
          losses,
          {},
          losses.size > 0,
          input.ok,
        );
        if (valueWasCut(probe.structuredContent, hadValue)) {
          const content = renderFormatted(
            root,
            maxChars,
            maxBytes,
            losses,
            { resources: [snapshotRef], recovery: "unavailable" satisfies OutputRecovery },
            true,
            input.ok,
          ).structuredContent;
          const retained = retainReferences(content, [snapshotRef], new Set(), snapshotRef.uri);
          const recovery = recoveryFor({
            losses,
            refs: retained.length,
            attempted: true,
            valueCut: true,
            snapshotUsed: true,
            snapshotPartial: losses.size > 0,
          });
          applyReferences(content, retained, recovery);
          const formatted = finalizeContent(content, input.ok);
          validateFinalOutput(formatted, maxChars, maxBytes);
          const selectedUris = retained.map((ref) => ref.uri);
          if (selectedUris.length === 0) {
            rollbackSafely(transaction);
            transaction = undefined;
          } else {
            ensureNotAborted(resources.signal);
            transaction?.commit(selectedUris, resources.signal);
            committed = true;
          }
          return formatted;
        }
        rollbackSafely(transaction);
        transaction = undefined;
        const recovery = recoveryFor({
          losses,
          refs: 0,
          attempted: losses.size > 0,
          valueCut: false,
          snapshotUsed: false,
          snapshotPartial: false,
        });
        if (recovery === undefined) {
          return finalizeContent(probe.structuredContent, input.ok);
        }
        const rerendered = renderFormatted(
          root,
          maxChars,
          maxBytes,
          losses,
          { recovery },
          losses.size > 0,
          input.ok,
        );
        return finalizeContent(rerendered.structuredContent, input.ok);
      }
    }

    const initial = renderFormatted(
      root,
      maxChars,
      maxBytes,
      losses,
      {},
      losses.size > 0,
      input.ok,
    );
    let content = initial.structuredContent;
    const cut = valueWasCut(content, hadValue);
    const attempted = mediaAttempted || requested.length > 0 || losses.size > 0;
    if (cut && requested.length > 0) losses.add("snapshot-unavailable");
    if (cut && requested.length > 0) {
      content = renderFormatted(
        root,
        maxChars,
        maxBytes,
        losses,
        {},
        true,
        input.ok,
      ).structuredContent;
    }
    const recovery = recoveryFor({
      losses,
      refs: 0,
      attempted: attempted || cut,
      valueCut: cut,
      snapshotUsed: false,
      snapshotPartial: false,
    });
    if (recovery !== undefined) {
      content = renderFormatted(
        root,
        maxChars,
        maxBytes,
        losses,
        { recovery },
        losses.size > 0,
        input.ok,
      ).structuredContent;
    }
    rollbackSafely(transaction);
    transaction = undefined;
    return finalizeContent(content, input.ok);
  } catch (error) {
    if (isAbortError(error) || resources.signal?.aborted === true) throw abortError();
    if (plan === undefined) return minimalFormatted(input, root);
    try {
      return renderOmissionFallback(input, root, plan, losses, maxChars, maxBytes);
    } catch {
      return minimalFormatted(input, root);
    }
  } finally {
    if (!committed) rollbackSafely(transaction);
  }
}
