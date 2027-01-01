import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getPackageVersion } from "../src/cli/index.js";
import { SDK_VERSION } from "../src/version.js";

describe("baseline", () => {
  it("returns version", () => {
    expect(getPackageVersion()).toBe("1.3.0");
  });

  it("reports the pinned MCP server version in diagnostics and feedback", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(SDK_VERSION).toBe(manifest.dependencies["@modelcontextprotocol/server"]);
  });
});
