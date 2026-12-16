import {
  DEFAULT_REDACTION_BUDGET,
  redactCredentialPatternsText,
  redactText,
  redactValue,
  safeErrorText,
  type SecretRef,
} from "./redaction-policy.js";

// Business values come from transport-bounded responses (4 MiB). Legitimate
// large bodies must be narrowed by the caller's output budget, not collapsed
// by the shared redactor's default text budget.
const BUSINESS_TEXT_BUDGET_CHARS = 4 * 1024 * 1024;

function toSecretRefs(secrets: readonly string[] | undefined): SecretRef[] {
  if (secrets === undefined) {
    return [];
  }
  const refs: SecretRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < secrets.length; index += 1) {
    const value = secrets[index];
    if (value === undefined || value.length === 0 || seen.has(value)) {
      continue;
    }
    seen.add(value);
    refs.push({ value, id: `legacy-${String(index)}` });
  }
  return refs;
}

/**
 * Redact common credential patterns (`Bearer`, JWTs, `token=`, `password=`,
 * `api_key=`, etc.) using the specified placeholder marker.
 */
export function redactCredentialPatterns(text: string, marker: string): string {
  return redactCredentialPatternsText(text, marker);
}

/**
 * Replace explicitly supplied secret values and common secret-shaped patterns
 * inside a log/error string with `[REDACTED]`.
 */
export function redactSecrets(text: string, secrets?: readonly string[]): string {
  return redactText(text, "diagnostic", toSecretRefs(secrets));
}

/**
 * Recursively clone plain objects/arrays, replacing values of keys matching
 * (case-insensitively) any of the given field names with `[REDACTED]`.
 * Circular references, unsupported objects and accessors yield the fixed
 * redaction marker.
 */
export function redactObjectFields(value: unknown, fieldNames: readonly string[]): unknown {
  return redactValue(value, "business", { sensitiveFields: fieldNames });
}

/**
 * Recursively clone plain objects/arrays and scrub exact configured secret
 * values (such as API tokens or key paths) from all string leaves.
 */
export function redactSecretsInValue(
  value: unknown,
  secrets: readonly string[],
  transformText?: (text: string) => string,
  options: { readonly schemaMetadata?: boolean } = {},
): unknown {
  const refs = toSecretRefs(secrets);
  if (refs.length === 0 && transformText === undefined && options.schemaMetadata !== true) {
    return value;
  }
  return redactValue(value, "business", {
    secrets: refs,
    budget: {
      maxTextChars: Math.max(DEFAULT_REDACTION_BUDGET.maxTextChars, BUSINESS_TEXT_BUDGET_CHARS),
    },
    ...(transformText === undefined ? {} : { transformText }),
    ...options,
  });
}

/**
 * Normalize an unknown thrown value into a single-line string with secrets
 * and secret-shaped patterns removed.
 */
export function formatSafeError(error: unknown, secrets?: readonly string[]): string {
  return safeErrorText(error, {
    context: "diagnostic",
    secrets: toSecretRefs(secrets),
  });
}
