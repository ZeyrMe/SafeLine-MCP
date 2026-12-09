import { afterEach, describe, expect, it, vi } from "vitest";
import { getPackageVersion, runCli } from "../../src/cli/index.js";

describe("CLI runner", () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("exposes package version", () => {
    expect(getPackageVersion()).toBe("1.1.0");
  });

  it("handles --version and --help cleanly via CliExitError", async () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runCli(["--version"]);
    expect(process.exitCode).toBe(0);
    expect(stdoutSpy).toHaveBeenCalled();

    process.exitCode = undefined;
    await runCli(["--help"]);
    expect(process.exitCode).toBe(0);
  });

  it("writes safe error to stderr and sets exitCode=1 on invalid config", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await runCli(["--url", "http://remote.example.com:9443"]);
    expect(process.exitCode).toBe(1);
    const written = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(written).toContain("Error:");
    expect(written).toContain("loopback");
  });
});
