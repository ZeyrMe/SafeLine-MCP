export type RedactionContext = "business" | "diagnostic";

export interface RedactionBudget {
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly maxTextChars: number;
  readonly maxVariants: number;
}

export const DEFAULT_REDACTION_BUDGET: RedactionBudget = Object.freeze({
  maxNodes: 50_000,
  maxDepth: 64,
  maxTextChars: 262_144,
  maxVariants: 256,
});

export const REDACTED_MARKER = "[REDACTED]";
export const REDACTION_TRUNCATION_MARKER = "[REDACTED:TRUNCATED]";

const UNSUPPORTED_MARKER = REDACTED_MARKER;
const MIN_GLOBAL_SECRET_LENGTH = 6;

export interface SecretRef {
  readonly value: string;
  readonly id: string;
}

interface RedactionReport {
  truncated: boolean;
}

export interface RedactionTextOptions {
  readonly secrets?: readonly SecretRef[];
  readonly budget?: Partial<RedactionBudget>;
  readonly report?: RedactionReport;
  readonly strictBudget?: boolean;
}

export interface RedactionValueOptions extends RedactionTextOptions {
  readonly sensitiveFields?: readonly string[];
  readonly transformText?: (text: string) => string;
  readonly schemaMetadata?: boolean;
}

export interface SafeErrorTextOptions extends RedactionTextOptions {
  readonly context?: RedactionContext;
}

export interface RedactedText {
  readonly text: string;
  readonly truncated: boolean;
}

export interface RedactedValue {
  readonly value: unknown;
  readonly truncated: boolean;
}

export class RedactionBudgetExceededError extends Error {
  override readonly name = "RedactionBudgetExceededError";
  readonly budget: RedactionBudget;

  constructor(message: string, budget: RedactionBudget = DEFAULT_REDACTION_BUDGET) {
    super(message);
    this.budget = budget;
  }
}

interface TextRules {
  readonly headers: boolean;
  readonly pem: boolean;
  readonly credentialPatterns: boolean;
  readonly urlUserinfo: boolean;
}

interface RedactionState {
  readonly budget: RedactionBudget;
  readonly report: RedactionReport;
  readonly strictBudget: boolean;
  nodes: number;
  truncated: boolean;
  variants: readonly string[];
  shortSecrets: readonly string[];
}

const FULL_TEXT_RULES: TextRules = Object.freeze({
  headers: true,
  pem: true,
  credentialPatterns: true,
  urlUserinfo: true,
});

const CREDENTIAL_PATTERN_RULES: TextRules = Object.freeze({
  headers: false,
  pem: false,
  credentialPatterns: true,
  urlUserinfo: false,
});

const HEADER_PATTERN =
  /(^|\n)([ \t]*)(authorization|x-slce-api-token|cookie|set-cookie)([ \t]*:[ \t]*)([^\r\n]*)/gi;
const BEARER_PATTERN = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;

const CREDENTIAL_KEY_SOURCE = [
  "password",
  "passwd",
  "secret",
  "token",
  "api[_-]?key",
  "access[_-]?token",
  "refresh[_-]?token",
  "client[_-]?secret",
  "authorization",
  "private[_-]?key",
  "cookie",
  "set[_-]?cookie",
  "x[_-]?slce[_-]?api[_-]?token",
].join("|");

const AUTH_SCHEME_SOURCE = "(?:Bearer|Basic|Token|[A-Za-z][A-Za-z0-9._~+/=-]*)";
const AUTH_SCHEME_VALUE_SOURCE = `${AUTH_SCHEME_SOURCE}[ \\t]+[^\\s,;&"']+`;

const CREDENTIAL_KV_PATTERN = new RegExp(
  [
    `\\b(?<authKey>authorization)\\b["']?[ \\t]*[:=][ \\t]*(?<authValue>${AUTH_SCHEME_VALUE_SOURCE})`,
    `\\b(?<key>${CREDENTIAL_KEY_SOURCE})\\b["']?[ \\t]*[:=][ \\t]*(?:"(?<dq>[^"\\r\\n]*)"|'(?<sq>[^'\\r\\n]*)'|(?<bare>[^\\s,;&"']+))`,
  ].join("|"),
  "gi",
);

const GENERIC_KV_PATTERN =
  /\b(?<key>[A-Za-z][A-Za-z0-9_.-]{0,63})\b["']?[ \t]*[:=][ \t]*(?:"(?<dq>[^"\r\n]*)"|'(?<sq>[^'\r\n]*)'|(?<bare>[^\r\n]*))/g;

const WAF_PLACEHOLDER_PATTERN = /^\{\{[A-Za-z0-9_]{1,128}\}\}$/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export type ValueStructure = "value" | "metadata" | "schema-map";
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependentRequired",
  "dependencies",
  "schemas",
  "headers",
]);
const SCHEMA_VALUE_KEYS = new Set(["example", "examples", "default", "const", "enum"]);

const DEFAULT_SENSITIVE_FIELDS: readonly string[] = [
  "password",
  "passwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "access_token",
  "access-token",
  "refresh_token",
  "client_secret",
  "authorization",
  "private_key",
  "privatekey",
  "cookie",
  "set-cookie",
  "x-slce-api-token",
  "jwt",
];

const DEFAULT_SENSITIVE_FIELD_SET = buildSensitiveFieldSet(undefined);

/** Shared field policy for descriptor-based output normalization. */
export function isSensitiveFieldName(
  key: string,
  structure: ValueStructure,
  fields: ReadonlySet<string> = DEFAULT_SENSITIVE_FIELD_SET,
): boolean {
  return structure !== "schema-map" && isSensitiveKey(key, fields);
}

export function childValueStructure(structure: ValueStructure, key: string): ValueStructure {
  if (structure === "schema-map") return "metadata";
  if (structure === "value" || SCHEMA_VALUE_KEYS.has(key)) return "value";
  return SCHEMA_MAP_KEYS.has(key) ? "schema-map" : "metadata";
}

export function redactText(
  text: string,
  context: RedactionContext,
  secrets?: readonly SecretRef[],
): string {
  return redactTextDetailed(text, context, secrets === undefined ? {} : { secrets }).text;
}

export function redactTextDetailed(
  text: string,
  context: RedactionContext,
  options: RedactionTextOptions = {},
): RedactedText {
  return createTextRedactor(context, options)(text);
}

export function createTextRedactor(
  context: RedactionContext,
  options: RedactionTextOptions = {},
): (text: string) => RedactedText {
  const initial = createState(options);
  const prepared = prepareSecrets(options.secrets ?? [], initial);
  return (text) => {
    const state = { ...initial };
    if (prepared === null) {
      return { text: budgetFailure(state, "variant budget exceeded"), truncated: true };
    }
    const result = redactTextInternal(
      text,
      context,
      prepared.variants,
      prepared.shortSecrets,
      REDACTED_MARKER,
      FULL_TEXT_RULES,
      state,
    );
    return { text: result, truncated: state.truncated };
  };
}

export function redactCredentialPatternsText(text: string, marker: string): string {
  const state = createState({});
  const result = redactTextInternal(
    text,
    "diagnostic",
    [],
    [],
    marker,
    CREDENTIAL_PATTERN_RULES,
    state,
  );
  return result;
}

export function redactValue(
  value: unknown,
  context: RedactionContext,
  options: RedactionValueOptions = {},
): unknown {
  return redactValueDetailed(value, context, options).value;
}

export function redactValueDetailed(
  value: unknown,
  context: RedactionContext,
  options: RedactionValueOptions = {},
): RedactedValue {
  const state = createState(options);
  const prepared = prepareSecrets(options.secrets ?? [], state);
  if (prepared === null) {
    return { value: budgetFailure(state, "variant budget exceeded"), truncated: true };
  }
  const sensitiveFields =
    options.sensitiveFields === undefined
      ? DEFAULT_SENSITIVE_FIELD_SET
      : buildSensitiveFieldSet(options.sensitiveFields);
  const result = redactValueInternal(
    value,
    context,
    prepared.variants,
    prepared.shortSecrets,
    sensitiveFields,
    options.transformText,
    state,
    0,
    new WeakSet<object>(),
    options.schemaMetadata === true ? "metadata" : "value",
  );
  return { value: result, truncated: state.truncated };
}

export function safeErrorText(error: unknown, options: SafeErrorTextOptions = {}): string {
  const context = options.context ?? "diagnostic";
  const state = createState(options);
  const prepared = prepareSecrets(options.secrets ?? [], state);
  if (prepared === null) {
    return budgetFailure(state, "variant budget exceeded");
  }
  const message = errorMessage(error);
  const redacted = redactTextInternal(
    message,
    context,
    prepared.variants,
    prepared.shortSecrets,
    REDACTED_MARKER,
    FULL_TEXT_RULES,
    state,
  );
  return redacted.replace(/[\r\n\t]+/g, " ");
}

function createState(options: {
  readonly budget?: Partial<RedactionBudget>;
  readonly report?: RedactionReport;
  readonly strictBudget?: boolean;
}): RedactionState {
  return {
    budget: resolveBudget(options.budget),
    report: options.report ?? { truncated: false },
    strictBudget: options.strictBudget ?? false,
    nodes: 0,
    truncated: false,
    variants: [],
    shortSecrets: [],
  };
}

function resolveBudget(partial: Partial<RedactionBudget> | undefined): RedactionBudget {
  return {
    maxNodes: budgetValue(partial?.maxNodes, DEFAULT_REDACTION_BUDGET.maxNodes),
    maxDepth: budgetValue(partial?.maxDepth, DEFAULT_REDACTION_BUDGET.maxDepth),
    maxTextChars: budgetValue(partial?.maxTextChars, DEFAULT_REDACTION_BUDGET.maxTextChars),
    maxVariants: budgetValue(partial?.maxVariants, DEFAULT_REDACTION_BUDGET.maxVariants),
  };
}

function budgetValue(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function budgetFailure(state: RedactionState, reason: string): string {
  state.truncated = true;
  state.report.truncated = true;
  if (state.strictBudget) {
    throw new RedactionBudgetExceededError(reason, state.budget);
  }
  return REDACTION_TRUNCATION_MARKER;
}

function prepareSecrets(
  secrets: readonly SecretRef[],
  state: RedactionState,
): { readonly variants: readonly string[]; readonly shortSecrets: readonly string[] } | null {
  const variants = buildVariants(secrets, state.budget.maxVariants);
  if (variants === null) {
    return null;
  }
  const shortSecrets: string[] = [];
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (
      secret.value.length > 0 &&
      secret.value.length < MIN_GLOBAL_SECRET_LENGTH &&
      !seen.has(secret.value)
    ) {
      seen.add(secret.value);
      shortSecrets.push(secret.value);
    }
  }
  shortSecrets.sort((left, right) => right.length - left.length);
  state.variants = variants;
  state.shortSecrets = shortSecrets;
  return { variants, shortSecrets };
}

function buildVariants(secrets: readonly SecretRef[], maxVariants: number): string[] | null {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (secret.value.length < MIN_GLOBAL_SECRET_LENGTH) {
      continue;
    }
    for (const variant of secretVariants(secret.value)) {
      if (variant.length === 0) {
        continue;
      }
      variants.add(variant);
      if (variants.size > maxVariants) {
        return null;
      }
    }
  }
  return [...variants].sort((left, right) =>
    left.length === right.length ? left.localeCompare(right) : right.length - left.length,
  );
}

function secretVariants(secret: string): readonly string[] {
  const variants = [secret];
  const base64 = Buffer.from(secret, "utf8").toString("base64");
  variants.push(base64);
  variants.push(base64.replace(/=+$/u, ""));
  const base64url = base64.replace(/\+/gu, "-").replace(/\//gu, "_");
  variants.push(base64url);
  variants.push(base64url.replace(/=+$/u, ""));
  const hex = Buffer.from(secret, "utf8").toString("hex");
  variants.push(hex);
  variants.push(hex.toUpperCase());
  const json = JSON.stringify(secret);
  variants.push(json);
  variants.push(json.slice(1, -1));
  try {
    const encodedOnce = encodeURIComponent(secret);
    variants.push(encodedOnce);
    variants.push(encodeURIComponent(encodedOnce));
  } catch {
    // Malformed UTF-16 cannot be URI-encoded; other variants still apply.
  }
  variants.push(percentEncodeAll(secret, true));
  variants.push(percentEncodeAll(secret, false));
  return variants;
}

function percentEncodeAll(value: string, uppercase: boolean): string {
  let result = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const hex = byte.toString(16).padStart(2, "0");
    result += `%${uppercase ? hex.toUpperCase() : hex}`;
  }
  return result;
}

function redactTextInternal(
  text: string,
  context: RedactionContext,
  variants: readonly string[],
  shortSecrets: readonly string[],
  marker: string,
  rules: TextRules,
  state: RedactionState,
  transformText?: (value: string) => string,
): string {
  if (state.truncated) {
    return REDACTION_TRUNCATION_MARKER;
  }
  if (text.length > state.budget.maxTextChars) {
    return budgetFailure(state, "text budget exceeded");
  }

  let result = text;
  for (const variant of variants) {
    if (result.includes(variant)) {
      result = result.split(variant).join(marker);
    }
  }
  if (rules.pem) {
    result = redactPemBlocks(result, marker);
  }
  if (rules.headers && result.includes(":")) {
    result = redactHeaders(result, marker);
  }
  if (rules.urlUserinfo && result.includes("://")) {
    result = result.replace(URL_USERINFO_PATTERN, `$1$2:${marker}@`);
  }
  if (rules.credentialPatterns) {
    result = result.replace(BEARER_PATTERN, `Bearer ${marker}`);
    result = result.replace(JWT_PATTERN, marker);
    result = redactKeyValueText(result, context, marker, shortSecrets);
  }
  if (transformText !== undefined) {
    try {
      result = transformText(result);
    } catch {
      result = UNSUPPORTED_MARKER;
    }
  }
  return result;
}

function redactHeaders(text: string, marker: string): string {
  return text.replace(
    HEADER_PATTERN,
    (
      _match: string,
      lineStart: string,
      indent: string,
      name: string,
      separator: string,
      value: string,
    ): string => {
      if (value.length === 0) {
        return `${lineStart}${indent}${name}${separator}`;
      }
      if (name.toLowerCase() === "set-cookie") {
        const semicolon = value.indexOf(";");
        const attributes = semicolon === -1 ? "" : value.slice(semicolon);
        return `${lineStart}${indent}${name}${separator}${marker}${attributes}`;
      }
      return `${lineStart}${indent}${name}${separator}${marker}`;
    },
  );
}

function redactPemBlocks(text: string, marker: string): string {
  let result = "";
  let cursor = 0;
  while (true) {
    const begin = text.indexOf("-----BEGIN ", cursor);
    if (begin === -1) {
      break;
    }
    const headerTerminator = text.indexOf("-----", begin + 11);
    if (headerTerminator === -1) {
      break;
    }
    const headerEnd = headerTerminator + 5;
    const header = text.slice(begin, headerEnd);
    if (!header.includes("PRIVATE KEY-----")) {
      result += text.slice(cursor, headerEnd);
      cursor = headerEnd;
      continue;
    }
    const endLabel = text.indexOf("-----END ", headerEnd);
    if (endLabel === -1) {
      result += text.slice(cursor, begin) + marker;
      return result;
    }
    const endTerminator = text.indexOf("-----", endLabel + 9);
    if (endTerminator === -1) {
      result += text.slice(cursor, begin) + marker;
      return result;
    }
    const end = endTerminator + 5;
    result += text.slice(cursor, begin) + marker;
    cursor = end;
  }
  return result + text.slice(cursor);
}

function redactKeyValueText(
  text: string,
  context: RedactionContext,
  marker: string,
  shortSecrets: readonly string[],
): string {
  let result = replaceKeyValueMatches(text, CREDENTIAL_KV_PATTERN, (match) => {
    if (match.content.length === 0) {
      return undefined;
    }
    if (
      match.content === marker ||
      match.content === REDACTED_MARKER ||
      match.content === REDACTION_TRUNCATION_MARKER
    ) {
      return undefined;
    }
    if (!match.quoted && context === "business" && WAF_PLACEHOLDER_PATTERN.test(match.content)) {
      return undefined;
    }
    if (match.scheme && match.key.toLowerCase() === "authorization") {
      const scheme = authorizationScheme(match.content);
      if (scheme !== undefined) {
        return `${scheme} ${marker}`;
      }
    }
    return marker;
  });
  if (shortSecrets.length > 0) {
    result = replaceKeyValueMatches(result, GENERIC_KV_PATTERN, (match) => {
      if (match.content.length === 0) {
        return undefined;
      }
      const replaced = replaceShortSecretOccurrences(match.content, shortSecrets, marker);
      return replaced === match.content ? undefined : replaced;
    });
  }
  return result;
}

interface KeyValueMatch {
  readonly key: string;
  readonly content: string;
  readonly quoted: boolean;
  readonly scheme: boolean;
}

function replaceKeyValueMatches(
  text: string,
  pattern: RegExp,
  replacer: (match: KeyValueMatch) => string | undefined,
): string {
  if (!/[:=：＝]/u.test(text)) return text;
  const folded = foldAsciiFullwidth(text);
  let result = "";
  let cursor = 0;
  for (const match of folded.matchAll(pattern)) {
    const groups = match.groups;
    if (match.index === undefined || groups === undefined) {
      continue;
    }
    const keyGroup = groups["key"] ?? groups["authKey"];
    const contentGroup = groups["dq"] ?? groups["sq"] ?? groups["bare"] ?? groups["authValue"];
    if (keyGroup === undefined || contentGroup === undefined) {
      continue;
    }
    const quoted = groups["dq"] !== undefined || groups["sq"] !== undefined;
    const matchEnd = match.index + match[0].length;
    const contentEnd = quoted ? matchEnd - 1 : matchEnd;
    const contentStart = contentEnd - contentGroup.length;
    const replacement = replacer({
      key: text.slice(match.index, match.index + keyGroup.length),
      content: text.slice(contentStart, contentEnd),
      quoted,
      scheme: groups["authValue"] !== undefined,
    });
    if (replacement === undefined) {
      continue;
    }
    result += text.slice(cursor, contentStart) + replacement;
    cursor = contentEnd;
  }
  return result + text.slice(cursor);
}

function authorizationScheme(content: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9._~+/=-]*)[ \t]+/.exec(content);
  return match?.[1];
}

function foldAsciiFullwidth(text: string): string {
  return text.replace(/[\uFF01-\uFF5E\u3000]/gu, (character) =>
    character === "\u3000" ? " " : String.fromCharCode(character.charCodeAt(0) - 0xfee0),
  );
}

function replaceShortSecretOccurrences(
  content: string,
  shortSecrets: readonly string[],
  marker: string,
): string {
  let result = content;
  for (const secret of shortSecrets) {
    let replaced = "";
    let cursor = 0;
    while (cursor < result.length) {
      const found = result.indexOf(secret, cursor);
      if (found === -1) {
        replaced += result.slice(cursor);
        break;
      }
      const before = found === 0 ? "" : (result[found - 1] ?? "");
      const afterIndex = found + secret.length;
      const after = afterIndex >= result.length ? "" : (result[afterIndex] ?? "");
      replaced += result.slice(cursor, found);
      if (!isAsciiWordChar(before) && !isAsciiWordChar(after)) {
        replaced += marker;
        cursor = afterIndex;
      } else {
        replaced += result.slice(found, afterIndex);
        cursor = afterIndex;
      }
    }
    result = replaced;
  }
  return result;
}

function isAsciiWordChar(character: string): boolean {
  if (character.length === 0) {
    return false;
  }
  const code = character.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function redactValueInternal(
  value: unknown,
  context: RedactionContext,
  variants: readonly string[],
  shortSecrets: readonly string[],
  sensitiveFields: ReadonlySet<string>,
  transformText: ((text: string) => string) | undefined,
  state: RedactionState,
  depth: number,
  ancestors: WeakSet<object>,
  structure: ValueStructure,
): unknown {
  state.nodes += 1;
  if (state.nodes > state.budget.maxNodes) {
    return budgetFailure(state, "node budget exceeded");
  }
  if (depth > state.budget.maxDepth) {
    state.report.truncated = true;
    return REDACTED_MARKER;
  }
  if (state.truncated) {
    return REDACTION_TRUNCATION_MARKER;
  }

  if (typeof value === "string") {
    return redactTextInternal(
      value,
      context,
      variants,
      shortSecrets,
      REDACTED_MARKER,
      FULL_TEXT_RULES,
      state,
      transformText,
    );
  }
  if (typeof value === "bigint") {
    return redactTextInternal(
      value.toString(),
      context,
      variants,
      shortSecrets,
      REDACTED_MARKER,
      FULL_TEXT_RULES,
      state,
      transformText,
    );
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value !== "object") {
    return UNSUPPORTED_MARKER;
  }
  if (ancestors.has(value)) {
    return UNSUPPORTED_MARKER;
  }

  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return cloneArray(
          descriptors,
          context,
          variants,
          shortSecrets,
          sensitiveFields,
          transformText,
          state,
          depth,
          ancestors,
          structure,
        );
      }
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        return UNSUPPORTED_MARKER;
      }
      return cloneObject(
        descriptors,
        context,
        variants,
        shortSecrets,
        sensitiveFields,
        transformText,
        state,
        depth,
        ancestors,
        structure,
      );
    } finally {
      ancestors.delete(value);
    }
  } catch {
    return UNSUPPORTED_MARKER;
  }
}

function cloneArray(
  descriptors: PropertyDescriptorMap,
  context: RedactionContext,
  variants: readonly string[],
  shortSecrets: readonly string[],
  sensitiveFields: ReadonlySet<string>,
  transformText: ((text: string) => string) | undefined,
  state: RedactionState,
  depth: number,
  ancestors: WeakSet<object>,
  structure: ValueStructure,
): unknown[] {
  const lengthDescriptor = descriptors["length"];
  const length =
    lengthDescriptor !== undefined &&
    "value" in lengthDescriptor &&
    typeof lengthDescriptor.value === "number"
      ? lengthDescriptor.value
      : 0;
  if (length > state.budget.maxNodes) {
    return [budgetFailure(state, "array length budget exceeded")];
  }
  const clone: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (state.truncated) break;
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined) {
      clone.push(null);
      continue;
    }
    if (!("value" in descriptor)) {
      clone.push(UNSUPPORTED_MARKER);
      continue;
    }
    clone.push(
      redactValueInternal(
        descriptor.value,
        context,
        variants,
        shortSecrets,
        sensitiveFields,
        transformText,
        state,
        depth + 1,
        ancestors,
        structure,
      ),
    );
  }
  return clone;
}

function cloneObject(
  descriptors: PropertyDescriptorMap,
  context: RedactionContext,
  variants: readonly string[],
  shortSecrets: readonly string[],
  sensitiveFields: ReadonlySet<string>,
  transformText: ((text: string) => string) | undefined,
  state: RedactionState,
  depth: number,
  ancestors: WeakSet<object>,
  structure: ValueStructure,
): Record<string, unknown> {
  const clone: Record<string, unknown> = {};
  const suffixes = new Map<string, number>();
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (state.truncated) break;
    if (!descriptor.enumerable) {
      continue;
    }
    if (isDangerousKey(key)) {
      continue;
    }
    const safeKey = redactTextInternal(
      key,
      context,
      variants,
      shortSecrets,
      REDACTED_MARKER,
      FULL_TEXT_RULES,
      state,
    );
    if (isDangerousKey(safeKey)) {
      continue;
    }
    const sensitive = isSensitiveFieldName(key, structure, sensitiveFields);
    const child = sensitive
      ? UNSUPPORTED_MARKER
      : !("value" in descriptor)
        ? UNSUPPORTED_MARKER
        : redactValueInternal(
            descriptor.value,
            context,
            variants,
            shortSecrets,
            sensitiveFields,
            transformText,
            state,
            depth + 1,
            ancestors,
            childValueStructure(structure, key),
          );
    defineCloneKey(clone, safeKey, child, suffixes);
  }
  return clone;
}

function defineCloneKey(
  clone: Record<string, unknown>,
  key: string,
  value: unknown,
  suffixes: Map<string, number>,
): void {
  let candidate = key;
  let suffix = suffixes.get(key) ?? 2;
  while (Object.hasOwn(clone, candidate)) {
    candidate = `${key}#${suffix}`;
    suffix += 1;
  }
  suffixes.set(key, suffix);
  Object.defineProperty(clone, candidate, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isDangerousKey(key: string): boolean {
  const normalized = key.normalize("NFKC").trim().toLowerCase();
  return DANGEROUS_KEYS.has(normalized);
}

function buildSensitiveFieldSet(extra: readonly string[] | undefined): ReadonlySet<string> {
  const fields = new Set<string>();
  for (const field of DEFAULT_SENSITIVE_FIELDS) {
    addSensitiveVariants(fields, field);
  }
  if (extra !== undefined) {
    for (const field of extra) {
      addSensitiveVariants(fields, field);
    }
  }
  return fields;
}

function addSensitiveVariants(fields: Set<string>, field: string): void {
  const normalized = normalizeFieldName(field);
  if (normalized.length === 0) {
    return;
  }
  fields.add(normalized);
  fields.add(normalized.replace(/[_-]/gu, ""));
  fields.add(normalized.replace(/[_-]/gu, "_"));
}

function isSensitiveKey(key: string, fields: ReadonlySet<string>): boolean {
  const normalized = normalizeFieldName(key);
  return fields.has(normalized) || fields.has(normalized.replace(/[_-]/gu, ""));
}

function normalizeFieldName(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint") {
    return String(error);
  }
  if (typeof error === "symbol") {
    return error.description ?? "Symbol";
  }
  if (error === null) {
    return "null";
  }
  if (error === undefined) {
    return "undefined";
  }
  if (typeof error !== "object") {
    return UNSUPPORTED_MARKER;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, "message");
    if (descriptor === undefined) {
      return UNSUPPORTED_MARKER;
    }
    if ("value" in descriptor && typeof descriptor.value === "string") {
      return descriptor.value;
    }
    return UNSUPPORTED_MARKER;
  } catch {
    return UNSUPPORTED_MARKER;
  }
}
