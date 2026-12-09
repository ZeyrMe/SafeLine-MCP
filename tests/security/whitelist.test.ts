import { describe, expect, it } from "vitest";
import {
  isOperationAllowedForPermission,
  resolveWhitelistTier,
  SAFELINE_WHITELIST_ENTRIES,
  SAFELINE_WHITELIST_STATS,
} from "../../src/security/whitelist.js";
import type { HttpMethod, WhitelistEntry } from "../../src/types/contracts.js";

interface LegacyOperation {
  readonly method: HttpMethod;
  readonly path: string;
  readonly tier: WhitelistEntry["tier"];
  readonly redactResponseFields?: readonly string[];
}

/**
 * The 20 historical operations from issue #6. Every one is audited against the
 * live whitelist below, so a silent tier or redaction drift fails here.
 */
const LEGACY_OPERATIONS: readonly LegacyOperation[] = [
  { method: "GET", path: "/api/business/audit_log", tier: "readonly" },
  { method: "GET", path: "/api/commercial/block_page", tier: "readonly" },
  { method: "GET", path: "/api/commercial/block_page_list", tier: "readonly" },
  { method: "GET", path: "/api/open/dashboard/intercepts", tier: "readonly" },
  { method: "GET", path: "/api/open/dashboard/requests", tier: "readonly" },
  { method: "GET", path: "/api/open/dashboard/user/counts", tier: "readonly" },
  { method: "GET", path: "/api/stat/basic/access", tier: "readonly" },
  { method: "GET", path: "/api/stat/basic/attack", tier: "readonly" },
  { method: "GET", path: "/api/stat/basic/error_status_code", tier: "readonly" },
  { method: "GET", path: "/api/stat/basic/location", tier: "readonly" },
  { method: "POST", path: "/api/alarm/test", tier: "full" },
  { method: "PUT", path: "/api/commercial/skynet/rule", tier: "full" },
  { method: "PUT", path: "/api/commercial/syslog", tier: "full" },
  { method: "PUT", path: "/api/open/acl/relieve", tier: "full" },
  {
    method: "GET",
    path: "/api/alarm",
    tier: "denied",
    redactResponseFields: ["token", "sign"],
  },
  { method: "GET", path: "/api/mcp", tier: "denied", redactResponseFields: ["secret"] },
  {
    method: "POST",
    path: "/api/api/commercial/dashboard/token",
    tier: "denied",
    redactResponseFields: ["data"],
  },
  { method: "POST", path: "/api/mcp", tier: "denied", redactResponseFields: ["secret"] },
  { method: "PUT", path: "/api/alarm", tier: "denied" },
  {
    method: "PUT",
    path: "/api/open/system/network_proxy",
    tier: "denied",
    redactResponseFields: ["username", "password"],
  },
];

describe("SafeLine static whitelist", () => {
  it("covers all 256 audited operations with unique method+path keys and consistent stats", () => {
    expect(SAFELINE_WHITELIST_ENTRIES).toHaveLength(256);
    expect(SAFELINE_WHITELIST_STATS).toEqual({
      total: 256,
      readonly: 93,
      full: 83,
      denied: 80,
    });
    expect(
      SAFELINE_WHITELIST_STATS.readonly +
        SAFELINE_WHITELIST_STATS.full +
        SAFELINE_WHITELIST_STATS.denied,
    ).toBe(256);

    const keys = new Set(
      SAFELINE_WHITELIST_ENTRIES.map((entry) => `${entry.method} ${entry.path}`),
    );
    expect(keys.size).toBe(256);

    for (const entry of SAFELINE_WHITELIST_ENTRIES) {
      expect(entry.path.startsWith("/api/")).toBe(true);
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }

    const tierCounts = { readonly: 0, full: 0, denied: 0 };
    for (const entry of SAFELINE_WHITELIST_ENTRIES) {
      tierCounts[entry.tier] += 1;
    }
    expect(tierCounts).toEqual({ readonly: 93, full: 83, denied: 80 });
  });

  it("classifies the 20 legacy operations with their audited tier and redaction policy", () => {
    expect(LEGACY_OPERATIONS).toHaveLength(20);

    const entriesByKey = new Map(
      SAFELINE_WHITELIST_ENTRIES.map((entry) => [`${entry.method} ${entry.path}`, entry]),
    );

    for (const legacy of LEGACY_OPERATIONS) {
      const key = `${legacy.method} ${legacy.path}`;
      const entry = entriesByKey.get(key);
      expect(entry, `Expected ${key} to be audited`).toBeDefined();
      expect(entry?.tier, `Unexpected tier for ${key}`).toBe(legacy.tier);
      expect(entry?.redactResponseFields, `Unexpected redaction for ${key}`).toEqual(
        legacy.redactResponseFields,
      );
      expect(entry?.notes, `Expected ${key} to carry a legacy audit note`).toMatch(/^Legacy/);
    }
  });

  it("resolves legacy tiers through resolveWhitelistTier without widening access", () => {
    for (const legacy of LEGACY_OPERATIONS) {
      const resolution = resolveWhitelistTier(legacy.method, legacy.path);
      if (legacy.tier === "denied") {
        expect(resolution.allowed, `Expected ${legacy.method} ${legacy.path} denied`).toBe(false);
        continue;
      }
      expect(resolution).toMatchObject({
        allowed: true,
        tier: legacy.tier,
        ...(legacy.redactResponseFields === undefined
          ? {}
          : { redactResponseFields: legacy.redactResponseFields }),
      });
    }
  });

  it("keeps the doubled-prefix historical dashboard token path denied and uncallable", () => {
    const resolution = resolveWhitelistTier("POST", "/api/api/commercial/dashboard/token");
    expect(resolution.allowed).toBe(false);
    expect(resolveWhitelistTier("POST", "/api/commercial/dashboard/token").allowed).toBe(false);
    expect(resolveWhitelistTier("GET", "/api/api/commercial/dashboard/token").allowed).toBe(false);
  });

  it("classifies documented readonly, full, and denied examples accurately", () => {
    expect(resolveWhitelistTier("GET", "/api/open/events")).toMatchObject({
      allowed: true,
      tier: "readonly",
    });
    expect(resolveWhitelistTier("POST", "/api/open/site")).toMatchObject({
      allowed: true,
      tier: "full",
    });
    expect(resolveWhitelistTier("POST", "/api/open/policy")).toMatchObject({
      allowed: true,
      tier: "full",
    });
    expect(resolveWhitelistTier("POST", "/api/open/site/healthcheck")).toMatchObject({
      allowed: true,
      tier: "full",
    });

    const deniedCases: readonly [Parameters<typeof resolveWhitelistTier>[0], string][] = [
      ["GET", "/api/open/auth/token"],
      ["PUT", "/api/open/auth/token"],
      ["DELETE", "/api/open/auth/token"],
      ["GET", "/api/open/auth_defense/source/{id}/secret"],
      ["GET", "/api/open/cert/{id}"],
      ["POST", "/api/open/cert"],
      ["GET", "/api/open/system/key"],
      ["GET", "/api/open/mcp"],
      ["POST", "/api/open/mcp"],
      ["GET", "/api/open/users"],
      ["POST", "/api/open/users"],
      ["GET", "/api/open/ipgroup/link"],
      ["POST", "/api/open/ipgroup/link"],
      ["GET", "/api/open/site/{id}/log/download"],
      ["GET", "/api/open/site/{id}/log/detail"],
      ["GET", "/api/commercial/alarm"],
      ["PUT", "/api/commercial/alarm"],
      ["PUT", "/api/open/Commercial/downgrade"],
      ["GET", "/api/open/Commercial/downgrade"],
    ];

    for (const [method, path] of deniedCases) {
      const resolution = resolveWhitelistTier(method, path);
      expect(resolution.allowed, `Expected ${method} ${path} to be denied`).toBe(false);
    }
  });

  it("denies unknown operations and enforces case sensitivity by default", () => {
    expect(resolveWhitelistTier("GET", "/api/open/unknown_endpoint")).toMatchObject({
      allowed: false,
    });
    expect(resolveWhitelistTier("DELETE", "/api/open/events")).toMatchObject({
      allowed: false,
    });
    expect(resolveWhitelistTier("GET", "/api/open/EVENTS")).toMatchObject({
      allowed: false,
    });
    expect(resolveWhitelistTier("PUT", "/api/open/commercial/downgrade")).toMatchObject({
      allowed: false,
    });
  });

  it("enforces readonly vs full permission checks across all entries", () => {
    for (const entry of SAFELINE_WHITELIST_ENTRIES) {
      if (entry.tier === "denied") {
        expect(isOperationAllowedForPermission(entry, "readonly")).toBe(false);
        expect(isOperationAllowedForPermission(entry, "full")).toBe(false);
      } else if (entry.tier === "readonly") {
        expect(isOperationAllowedForPermission(entry, "readonly")).toBe(true);
        expect(isOperationAllowedForPermission(entry, "full")).toBe(true);
      } else {
        expect(isOperationAllowedForPermission(entry, "readonly")).toBe(false);
        expect(isOperationAllowedForPermission(entry, "full")).toBe(true);
      }
    }
  });

  it("attaches response field redaction on static file listing", () => {
    const staticEntry = resolveWhitelistTier("GET", "/api/open/site/{id}/static");
    expect(staticEntry).toMatchObject({
      allowed: true,
      tier: "readonly",
      redactResponseFields: ["content"],
    });
  });
});
