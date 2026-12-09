const REDACTED = "[REDACTED]";
const MAX_OBJECT_DEPTH = 64;

interface HeaderRedaction {
  readonly pattern: RegExp;
  readonly replace: (match: string) => string;
}

const HEADER_REDACTIONS: readonly HeaderRedaction[] = [
  {
    pattern: /(^|\n)(x-slce-api-token:)([ \t]*)([^\r\n]*)/gi,
    replace: (match) => match.replace(/(:[ \t]*)([^\r\n]*)$/, `$1${REDACTED}`),
  },
  {
    pattern: /(^|\n)(authorization:)([ \t]*)([^\r\n]*)/gi,
    replace: (match) => match.replace(/(:[ \t]*)([^\r\n]*)$/, `$1${REDACTED}`),
  },
  {
    pattern: /(^|\n)(cookie:)([ \t]*)([^\r\n]*)/gi,
    replace: (match) => match.replace(/(:[ \t]*)([^\r\n]*)$/, `$1${REDACTED}`),
  },
  {
    pattern: /(^|\n)(set-cookie:)([ \t]*)([^;\r\n]*)/gi,
    replace: (match) => match.replace(/(:)([ \t]*)([^;\r\n]*)$/, `$1$2${REDACTED}`),
  },
];

const PEM_BLOCK_PATTERN =
  /-----BEGIN[^\r\n]*PRIVATE KEY-----[\s\S]*?-----END[^\r\n]*PRIVATE KEY-----/g;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_TOKEN_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const CREDENTIAL_KV_PATTERN =
  /\b(access[_-]?token|refresh[_-]?token|api[_-]?key|token|secret|password|authorization)\b(\s*[:=]\s*)(?!Bearer\s+(?:\[REDACTED\]|\[redacted\]))(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/gi;

/**
 * Redact common credential patterns (`Bearer`, JWTs, `token=`, `password=`,
 * `api_key=`, etc.) using the specified placeholder marker.
 */
export function redactCredentialPatterns(text: string, marker: string): string {
  return text
    .replace(BEARER_TOKEN_PATTERN, `Bearer ${marker}`)
    .replace(JWT_TOKEN_PATTERN, marker)
    .replace(CREDENTIAL_KV_PATTERN, `$1$2${marker}`);
}

/**
 * Replace explicitly supplied secret values and common secret-shaped patterns
 * inside a log/error string with `[REDACTED]`.
 */
export function redactSecrets(text: string, secrets?: readonly string[]): string {
  let result = text;

  if (secrets !== undefined) {
    for (const secret of secrets) {
      if (secret.length > 0) {
        result = result.split(secret).join(REDACTED);
      }
    }
  }

  result = result.replace(PEM_BLOCK_PATTERN, REDACTED);

  for (const { pattern, replace } of HEADER_REDACTIONS) {
    result = result.replace(pattern, replace);
  }

  return redactCredentialPatterns(result, REDACTED);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Recursively clone plain objects/arrays, replacing values of keys matching
 * (case-insensitively) any of the given field names with `[REDACTED]`.
 * Circular references terminate with the depth limit; other value types and
 * non-plain objects (Map, Date, class instances) pass through unchanged.
 */
export function redactObjectFields(value: unknown, fieldNames: readonly string[]): unknown {
  const matchers = new Set(fieldNames.map((name) => name.toLowerCase()));
  const seen = new WeakSet<object>();
  return redactValue(value, matchers, seen);
}

/**
 * Recursively clone plain objects/arrays and scrub exact configured secret
 * values (such as API tokens or key paths) from all string leaves.
 */
export function redactSecretsInValue(
  value: unknown,
  secrets: readonly string[],
  transformText?: (text: string) => string,
): unknown {
  const uniqueSecrets = [...new Set(secrets.filter((secret) => secret.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
  if (uniqueSecrets.length === 0 && transformText === undefined) {
    return value;
  }
  const seen = new WeakSet<object>();
  return scrubValueSecrets(value, uniqueSecrets, seen, transformText);
}

function scrubString(
  text: string,
  secrets: readonly string[],
  transformText?: (text: string) => string,
): string {
  let result = text;
  for (const secret of secrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return transformText === undefined ? result : transformText(result);
}

function scrubValueSecrets(
  value: unknown,
  secrets: readonly string[],
  seen: WeakSet<object>,
  transformText?: (text: string) => string,
  depth: number = 0,
): unknown {
  if (typeof value === "string") {
    return scrubString(value, secrets, transformText);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (depth >= MAX_OBJECT_DEPTH) {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return REDACTED;
    }
    seen.add(value);
    const cloned: unknown[] = [];
    for (const item of value) {
      cloned.push(scrubValueSecrets(item, secrets, seen, transformText, depth + 1));
    }
    return cloned;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      return REDACTED;
    }
    seen.add(value);
    const cloned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const safeKey = scrubString(key, secrets, transformText);
      cloned[safeKey] = scrubValueSecrets(entry, secrets, seen, transformText, depth + 1);
    }
    return cloned;
  }
  return value;
}

function redactValue(
  value: unknown,
  matchers: ReadonlySet<string>,
  seen: WeakSet<object>,
  depth: number = 0,
): unknown {
  if (depth >= MAX_OBJECT_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return REDACTED;
    }
    seen.add(value);
    const cloned: unknown[] = [];
    for (const item of value) {
      cloned.push(redactValue(item, matchers, seen, depth + 1));
    }
    return cloned;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      return REDACTED;
    }
    seen.add(value);
    const cloned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      cloned[key] = matchers.has(key.toLowerCase())
        ? REDACTED
        : redactValue(entry, matchers, seen, depth + 1);
    }
    return cloned;
  }
  return value;
}

/**
 * Normalize an unknown thrown value into a single-line string with secrets
 * and secret-shaped patterns removed.
 */
export function formatSafeError(error: unknown, secrets?: readonly string[]): string {
  const text = errorToString(error);
  return redactSecrets(text, secrets).replace(/[\r\n\t]+/g, " ");
}

function errorToString(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}
