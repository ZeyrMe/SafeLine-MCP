import { redactSecretsInValue } from "../security/redact.js";

export const DEFAULT_OUTPUT_MAX_CHARS = 24_000;
export const HARD_OUTPUT_MAX_CHARS = 120_000;

const MAX_LOG_ENTRIES = 50;
const MAX_LOG_CHARS = 4_000;
const MAX_ERROR_CHARS = 4_000;
const REDACTED = "[redacted]";

const TRIMMABLE_ARRAY_KEYS = new Set(["data", "items", "rows", "list", "operations", "results"]);

const STRING_TRUNCATION_THRESHOLDS = [8_192, 2_048, 512, 128, 32, 8, 1] as const;

const SECRET_KEY_PATTERN =
  /\b(access[_-]?token|refresh[_-]?token|api[_-]?key|token|secret|password|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

export interface FormatAndTruncateOutputInput {
  readonly instance: string;
  readonly mode: "search" | "execute";
  readonly ok: boolean;
  readonly value?: unknown;
  readonly logs: readonly string[];
  readonly error?: { readonly kind: string; readonly message: string };
  readonly requestCount?: number;
  readonly truncate?: boolean;
  readonly secrets?: readonly string[];
}

export interface FormattedOutput {
  readonly isError: boolean;
  readonly text: string;
  readonly structuredContent: Record<string, unknown>;
}

interface PreparedLogs {
  readonly entries: string[];
  readonly truncated: boolean;
}

interface StringEntry {
  readonly value: string;
  readonly replace: (next: string) => void;
}

export function formatAndTruncateOutput(input: FormatAndTruncateOutputInput): FormattedOutput {
  const preparedLogs = prepareLogs(input.logs, input.secrets);
  const envelope: Record<string, unknown> = {
    instance: input.instance,
    mode: input.mode,
    ok: input.ok,
  };

  if (input.value !== undefined) {
    envelope["value"] =
      input.secrets !== undefined && input.secrets.length > 0
        ? redactSecretsInValue(input.value, input.secrets)
        : input.value;
  }
  if (input.error !== undefined) {
    envelope["error"] = {
      kind: input.error.kind,
      message: sanitizeError(input.error.message, input.secrets),
    };
  }
  if (input.requestCount !== undefined) {
    envelope["requestCount"] = input.requestCount;
  }

  envelope["logs"] = preparedLogs.entries;
  if (preparedLogs.truncated) {
    envelope["logsTruncated"] = true;
  }

  const limit = input.truncate === false ? HARD_OUTPUT_MAX_CHARS : DEFAULT_OUTPUT_MAX_CHARS;
  const originalText = safeJsonStringify(envelope);

  let structuredContent = envelope;
  let text = originalText;

  if (originalText.length > limit) {
    const clone = JSON.parse(originalText) as Record<string, unknown>;
    structuredContent = truncateStructuredContent(clone, limit, originalText.length);
    text = safeJsonStringify(structuredContent);
  }

  return {
    isError: !input.ok,
    text,
    structuredContent,
  };
}

function prepareLogs(
  logs: readonly string[],
  secrets: readonly string[] | undefined,
): PreparedLogs {
  const entries: string[] = [];
  let totalChars = 0;
  let truncated = logs.length > MAX_LOG_ENTRIES;

  for (const raw of logs) {
    if (entries.length >= MAX_LOG_ENTRIES) {
      break;
    }

    const redacted = redactText(raw, secrets);
    const remaining = MAX_LOG_CHARS - totalChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    if (redacted.length > remaining) {
      const suffix = remaining > 1 ? "…" : "";
      entries.push(redacted.slice(0, Math.max(0, remaining - suffix.length)) + suffix);
      truncated = true;
      break;
    }

    entries.push(redacted);
    totalChars += redacted.length;
  }

  return { entries, truncated };
}

function sanitizeError(message: string, secrets: readonly string[] | undefined): string {
  const redacted = redactText(message, secrets);
  if (redacted.length <= MAX_ERROR_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

function redactText(text: string, secrets: readonly string[] | undefined): string {
  let result = text;

  if (secrets !== undefined) {
    const uniqueSecrets = [...new Set(secrets.filter((secret) => secret.length > 0))].sort(
      (left, right) => right.length - left.length,
    );
    for (const secret of uniqueSecrets) {
      result = result.split(secret).join(REDACTED);
    }
  }

  result = result.replace(BEARER_PATTERN, `Bearer ${REDACTED}`);
  result = result.replace(JWT_PATTERN, REDACTED);
  result = result.replace(SECRET_KEY_PATTERN, `$1$2${REDACTED}`);

  return result;
}

function truncateStructuredContent(
  envelope: Record<string, unknown>,
  limit: number,
  originalChars: number,
): Record<string, unknown> {
  const reason = `serialized output exceeded ${limit} characters`;
  envelope["truncated"] = true;
  envelope["truncationInfo"] = {
    originalChars,
    finalChars: originalChars,
    reason,
  };

  const arrayTargets = collectArrayTargets(envelope["value"]);
  arrayTargets.sort((left, right) => right.length - left.length);

  for (const target of arrayTargets) {
    if (serializedLength(envelope) <= limit) {
      break;
    }
    trimArrayToFit(target, envelope, limit);
  }

  if (serializedLength(envelope) > limit) {
    trimStringsToFit(envelope, limit);
  }

  if (serializedLength(envelope) > limit) {
    dropValue(envelope);
  }

  if (serializedLength(envelope) > limit) {
    envelope["logs"] = [];
    delete envelope["logsTruncated"];
  }

  let finalEnvelope = envelope;
  if (serializedLength(finalEnvelope) > limit) {
    finalEnvelope = makeMinimalEnvelope(envelope);
  }

  finalizeTruncationInfo(finalEnvelope, originalChars, reason);
  return finalEnvelope;
}

function collectArrayTargets(root: unknown): unknown[][] {
  const targets: unknown[][] = [];
  const seen = new WeakSet<object>();
  const stack: unknown[] = [];

  if (Array.isArray(root)) {
    targets.push(root);
    seen.add(root);
    for (const item of root) {
      stack.push(item);
    }
  } else {
    stack.push(root);
  }

  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== "object" || current === null) {
      continue;
    }
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }

    for (const [key, child] of Object.entries(current)) {
      if (typeof child !== "object" || child === null) {
        continue;
      }
      if (Array.isArray(child)) {
        if (TRIMMABLE_ARRAY_KEYS.has(key) && !seen.has(child)) {
          seen.add(child);
          targets.push(child);
        }
        for (const item of child) {
          stack.push(item);
        }
      } else {
        stack.push(child);
      }
    }
  }

  return targets;
}

function trimArrayToFit(target: unknown[], envelope: Record<string, unknown>, limit: number): void {
  if (target.length === 0) {
    return;
  }

  let keep = target.length;
  while (keep > 1 && serializedLength(envelope) > limit) {
    keep = Math.floor(keep / 2);
    target.splice(keep);
  }
}

function trimStringsToFit(envelope: Record<string, unknown>, limit: number): void {
  const value = envelope["value"];

  for (const threshold of STRING_TRUNCATION_THRESHOLDS) {
    if (serializedLength(envelope) <= limit) {
      return;
    }

    const entries = collectStringEntries(value, (next) => {
      envelope["value"] = next;
    }).sort((left, right) => right.value.length - left.value.length);

    for (const entry of entries) {
      if (serializedLength(envelope) <= limit) {
        return;
      }
      if (entry.value.length <= threshold) {
        continue;
      }
      const suffix = threshold > 0 ? "…" : "";
      entry.replace(entry.value.slice(0, threshold) + suffix);
    }
  }
}

function collectStringEntries(root: unknown, replaceRoot: (next: string) => void): StringEntry[] {
  const entries: StringEntry[] = [];
  const seen = new WeakSet<object>();
  const stack: unknown[] = [root];

  if (typeof root === "string") {
    entries.push({ value: root, replace: replaceRoot });
    return entries;
  }

  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      continue;
    }
    if (typeof current !== "object" || current === null) {
      continue;
    }
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        const child = current[index];
        if (typeof child === "string") {
          entries.push({
            value: child,
            replace: (next) => {
              current[index] = next;
            },
          });
        } else if (typeof child === "object" && child !== null) {
          stack.push(child);
        }
      }
      continue;
    }

    const record = current as Record<string, unknown>;
    for (const [key, child] of Object.entries(record)) {
      if (typeof child === "string") {
        entries.push({
          value: child,
          replace: (next) => {
            record[key] = next;
          },
        });
      } else if (typeof child === "object" && child !== null) {
        stack.push(child);
      }
    }
  }

  return entries;
}

function dropValue(envelope: Record<string, unknown>): void {
  if (!("value" in envelope)) {
    return;
  }

  const value = envelope["value"];
  const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  const chars = serializedLength(value);
  envelope["value"] = {
    omitted: true,
    kind,
    chars,
  };
  envelope["valueOmitted"] = true;
}

function makeMinimalEnvelope(envelope: Record<string, unknown>): Record<string, unknown> {
  const rawInstance = envelope["instance"];
  const instance =
    typeof rawInstance === "string" && rawInstance.length > 200
      ? `${rawInstance.slice(0, 199)}…`
      : rawInstance;

  return {
    instance,
    mode: envelope["mode"],
    ok: envelope["ok"],
    truncated: true,
    truncationInfo: envelope["truncationInfo"],
  };
}

function finalizeTruncationInfo(
  envelope: Record<string, unknown>,
  originalChars: number,
  reason: string,
): void {
  const info: Record<string, unknown> = {
    originalChars,
    finalChars: originalChars,
    reason,
  };
  envelope["truncated"] = true;
  envelope["truncationInfo"] = info;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const currentLength = serializedLength(envelope);
    if (info["finalChars"] === currentLength) {
      return;
    }
    info["finalChars"] = currentLength;
  }
}

function serializedLength(value: unknown): number {
  return safeJsonStringify(value).length;
}

function safeJsonStringify(value: unknown): string {
  const ancestors: object[] = [];

  const serialized = JSON.stringify(
    value,
    function replacer(this: unknown, _key: string, current: unknown): unknown {
      if (typeof current === "bigint") {
        return current.toString();
      }
      if (typeof current !== "object" || current === null) {
        return current;
      }

      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if (ancestors.includes(current)) {
        return "[Circular]";
      }
      ancestors.push(current);
      return current;
    },
  );

  return serialized ?? "null";
}
