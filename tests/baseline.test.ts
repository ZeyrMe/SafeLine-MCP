import { describe, expect, it } from "vitest";
import { getPackageVersion } from "../src/cli/index.js";

describe("baseline", () => {
  it("returns version", () => {
    expect(getPackageVersion()).toBe("1.0.0");
  });
});
