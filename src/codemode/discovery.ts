import type {
  ApiCatalog,
  ApiCatalogEntry,
  ApiCatalogFilter,
  ApiOperation,
} from "../types/contracts.js";

// Terms expand discovery only. Never translate a path or method during dispatch.
const concepts = [
  {
    words: ["站点", "网站", "应用", "域名", "site", "website", "domain", "application"],
    paths: ["/open/site"],
    categories: ["web_services"],
  },
  { words: ["证书", "certificate"], paths: ["/open/cert"], categories: ["ssl_cert"] },
  {
    words: [
      "攻击记录",
      "攻击",
      "攻击事件",
      "拦截记录",
      "安全事件",
      "事件",
      "events",
      "attack log",
      "attack event",
    ],
    paths: ["/open/events"],
    categories: ["attacks"],
  },
  {
    words: ["攻击统计", "拦截统计", "attack statistics", "intercepts"],
    paths: ["/stat/basic/attack", "/stat/advance/attack", "/dashboard/intercepts"],
    categories: [],
  },
  {
    words: ["访问统计", "请求统计", "access statistics"],
    paths: ["/stat/basic/access", "/stat/advance/access", "/dashboard/requests"],
    categories: [],
  },
  {
    words: ["黑名单", "白名单", "封禁", "拉黑", "ip group", "blacklist", "allowlist", "blocklist"],
    paths: ["/ip_group", "/acl", "/ipgroup"],
    categories: ["ratelimit"],
  },
  {
    words: ["规则", "防护策略", "rules", "policy"],
    paths: ["/rule", "/policy"],
    categories: ["enhance_rule"],
  },
  { words: ["系统", "运行状态", "system"], paths: ["/system"], categories: ["system"] },
  { words: ["审计", "audit log"], paths: ["/audit_log"], categories: ["audit"] },
];

export function findOperations(
  catalog: (filter: ApiCatalogFilter) => ApiCatalog,
  filter: ApiCatalogFilter,
): ApiCatalog {
  const { query, offset = 0, limit = 10, ...filters } = filter;
  const term = query?.trim().toLowerCase() ?? "";
  if (
    !term ||
    term.length > 256 ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(limit) ||
    offset < 0 ||
    limit < 0
  ) {
    throw new Error(
      "find requires a search term (1–256 characters) and non-negative integer offset and limit",
    );
  }
  const visible = catalog(filters);
  const tokens = term.split(/[\s/_.-]+/).filter(Boolean);
  const matches = concepts
    .map((concept) => ({
      ...concept,
      specificity: Math.max(
        0,
        ...concept.words.filter((word) => term.includes(word)).map((word) => word.length),
      ),
    }))
    .filter((match) => match.specificity > 0);
  function rank(entry: ApiCatalogEntry): number {
    const path = entry.path.toLowerCase();
    if (`${entry.method.toLowerCase()} ${path}` === term) return 100;
    if (path === term) return 90;
    if (path.includes(term)) return 80;
    let score = 0;
    for (const { paths, categories, specificity } of matches) {
      if (paths.some((part) => path.endsWith(part))) score += 40 + specificity;
      else if (paths.some((part) => path.includes(part)) || categories.includes(entry.category))
        score += 20;
    }
    const metadata = [entry.category, ...entry.tags].join(" ").toLowerCase();
    const summary = entry.summary?.toLowerCase() ?? "";
    if (metadata.includes(term)) score += 10;
    if (summary.includes(term)) score += 5;
    if (score === 0 && tokens.length > 1) {
      const text = [path, metadata, summary].join(" ");
      if (tokens.every((token) => text.includes(token))) return 1;
    }
    return score;
  }
  const ranked = visible.operations
    .map((entry) => ({ entry, score: rank(entry) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  return {
    ...visible,
    offset,
    limit,
    matchedOperations: ranked.length,
    hasMore: offset + limit < ranked.length,
    operations: ranked.slice(offset, offset + limit).map((item) => item.entry),
  };
}

function pageExample(name: string, schema: Record<string, unknown>) {
  if (schema["type"] !== "integer" || (name !== "page" && name !== "page_size")) return undefined;
  const min = typeof schema["minimum"] === "number" ? Math.ceil(schema["minimum"]) : 1;
  const max =
    typeof schema["maximum"] === "number" ? Math.floor(schema["maximum"]) : Number.MAX_SAFE_INTEGER;
  if (min > max) return undefined;
  return name === "page" ? min : Math.min(max, Math.max(min, 20));
}

// Only suggest inert scalar query values. ID, header and body values require caller input.
export function exampleFor(op: ApiOperation, validate?: (request: unknown) => boolean) {
  const missing: string[] = [];
  const query: Record<string, unknown> = Object.create(null);
  for (const parameter of op.parameters) {
    const { name, schema } = parameter;
    const required = parameter.required || parameter.in === "path";
    if (
      parameter.in === "query" &&
      !parameter.parameterMediaType &&
      typeof schema === "object" &&
      schema !== null &&
      /^[a-z][\w-]{0,63}$/i.test(name) &&
      !/(?:id$|token|password|secret|key|auth|cookie|credential|signature|session|^constructor$|^prototype$)/i.test(
        name,
      )
    ) {
      const value =
        parameter.example ??
        schema["example"] ??
        schema["default"] ??
        (Array.isArray(schema["enum"]) ? schema["enum"][0] : undefined) ??
        pageExample(name, schema);
      if (
        (typeof value === "string" && /^[\w.-]{1,64}$/.test(value)) ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      ) {
        query[name] = value;
        continue;
      }
    }
    if (required) missing.push(`${parameter.in}.${name}`);
  }
  if (op.requestBodyRequired) missing.push("body");
  const request = {
    method: op.method,
    path: op.path,
    ...(Object.keys(query).length ? { query } : {}),
  };
  const validated = missing.length === 0 && !op.path.includes("{") && validate?.(request) === true;
  return { request, missing, validated };
}
