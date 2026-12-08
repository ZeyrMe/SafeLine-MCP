import { describe, expect, it } from "vitest";
import {
  isOperationAllowedForPermission,
  resolveWhitelistTier,
  SAFELINE_WHITELIST_ENTRIES,
  SAFELINE_WHITELIST_STATS,
} from "../../src/security/whitelist.js";

describe("SafeLine static whitelist", () => {
  it("covers all 236 operations with unique method+path keys and consistent stats", () => {
    expect(SAFELINE_WHITELIST_ENTRIES).toHaveLength(236);
    expect(SAFELINE_WHITELIST_STATS.total).toBe(236);
    expect(
      SAFELINE_WHITELIST_STATS.readonly +
        SAFELINE_WHITELIST_STATS.full +
        SAFELINE_WHITELIST_STATS.denied,
    ).toBe(236);

    const keys = new Set(
      SAFELINE_WHITELIST_ENTRIES.map((entry) => `${entry.method} ${entry.path}`),
    );
    expect(keys.size).toBe(236);

    for (const entry of SAFELINE_WHITELIST_ENTRIES) {
      expect(entry.path.startsWith("/api/")).toBe(true);
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }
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
