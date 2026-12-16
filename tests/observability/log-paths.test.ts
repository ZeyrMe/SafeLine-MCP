import { chmod, lstat, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureLogDirectory,
  LogDirectoryError,
  resolveLogDirectory,
  resolveLogDirectoryPath,
} from "../../src/observability/log-paths.js";

const created: string[] = [];

async function scratchDirectory(): Promise<string> {
  const directory = await mkdtemp(join(homedir(), ".safeline-paths-"));
  created.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of created.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("resolveLogDirectoryPath", () => {
  it("uses XDG_STATE_HOME on Linux", () => {
    const resolved = resolveLogDirectoryPath({
      platform: "linux",
      home: "/home/example",
      env: { XDG_STATE_HOME: "/var/lib/state" },
    });
    expect(resolved).toBe("/var/lib/state/safeline-mcp");
  });

  it("falls back to ~/.local/state on Linux", () => {
    const resolved = resolveLogDirectoryPath({
      platform: "linux",
      home: "/home/example",
      env: {},
    });
    expect(resolved).toBe("/home/example/.local/state/safeline-mcp");
  });

  it("uses ~/Library/Logs/SafeLine-MCP on macOS", () => {
    const resolved = resolveLogDirectoryPath({
      platform: "darwin",
      home: "/Users/example",
      env: {},
    });
    expect(resolved).toBe("/Users/example/Library/Logs/SafeLine-MCP");
  });

  it("uses %LOCALAPPDATA%/SafeLine-MCP/Logs on Windows", () => {
    const resolved = resolveLogDirectoryPath({
      platform: "win32",
      home: "C:\\Users\\example",
      env: { LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local" },
    });
    expect(resolved).toBe(win32.join("C:\\Users\\example\\AppData\\Local", "SafeLine-MCP", "Logs"));
  });

  it("uses the profile fallback when LOCALAPPDATA is absent on Windows", () => {
    const resolved = resolveLogDirectoryPath({
      platform: "win32",
      home: "C:\\Users\\example",
      env: {},
    });
    expect(resolved).toBe(
      win32.join("C:\\Users\\example", "AppData", "Local", "SafeLine-MCP", "Logs"),
    );
  });

  it("rejects relative explicit overrides", () => {
    expect(() =>
      resolveLogDirectoryPath({ directory: "relative/logs", platform: "linux" }),
    ).toThrow(LogDirectoryError);
  });

  it("resolves a well-formed Windows default when injected on a POSIX host", () => {
    const localAppData = "C:\\Users\\example\\AppData\\Local";
    const resolved = resolveLogDirectoryPath({
      platform: "win32",
      home: "C:\\Users\\example",
      env: { LOCALAPPDATA: localAppData },
    });
    expect(win32.isAbsolute(resolved)).toBe(true);
    expect(resolved.startsWith("/")).toBe(false);
    expect(resolved).toContain("\\");
    expect(win32.relative(localAppData, resolved)).toBe(win32.join("SafeLine-MCP", "Logs"));
  });

  it("uses Windows absoluteness for explicit overrides on a POSIX host", () => {
    const resolved = resolveLogDirectoryPath({
      platform: "win32",
      directory: "D:\\logs",
      env: {},
    });
    expect(resolved).toBe("D:\\logs");
    expect(() =>
      resolveLogDirectoryPath({ platform: "win32", directory: "relative\\logs", env: {} }),
    ).toThrow(LogDirectoryError);
  });
});

describe("ensureLogDirectory", () => {
  it("accepts an explicit override and creates it as 0700", async () => {
    const base = await scratchDirectory();
    const target = join(base, "logs");
    const resolved = await resolveLogDirectory({
      directory: target,
      home: base,
      env: { HOME: base },
    });
    expect(resolved).toBe(target);
    const info = await lstat(target);
    expect(info.isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(info.mode & 0o777).toBe(0o700);
    }
  });

  it("creates the platform default beneath the injected home", async () => {
    const base = await scratchDirectory();
    const resolved = await resolveLogDirectory({
      platform: process.platform,
      home: base,
      env: { HOME: base },
    });
    expect(resolved.startsWith(base)).toBe(true);
    const info = await stat(resolved);
    expect(info.isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(info.mode & 0o777).toBe(0o700);
    }
  });

  it("rejects a directory under the system temp directory", async () => {
    const target = join(tmpdir(), `safeline-unsafe-${process.pid}`);
    await expect(
      resolveLogDirectory({ directory: target, env: process.env }),
    ).rejects.toBeInstanceOf(LogDirectoryError);
  });

  it("rejects a symlink anywhere in the resolved path", async () => {
    const base = await scratchDirectory();
    const target = join(base, "real-logs");
    await mkdir(target, { mode: 0o700 });
    const link = join(base, "linked-logs");
    await symlink(target, link, "dir");
    await expect(
      resolveLogDirectory({ directory: link, home: base, env: { HOME: base } }),
    ).rejects.toBeInstanceOf(LogDirectoryError);
  });

  it("rejects a regular file in the way", async () => {
    const base = await scratchDirectory();
    const blocker = join(base, "blocker");
    await writeFile(blocker, "not a directory");
    await expect(
      resolveLogDirectory({ directory: blocker, home: base, env: { HOME: base } }),
    ).rejects.toBeInstanceOf(LogDirectoryError);
  });

  it.skipIf(process.platform === "win32")(
    "rejects a group/world-accessible directory",
    async () => {
      const base = await scratchDirectory();
      const target = join(base, "insecure");
      await mkdir(target, { mode: 0o700 });
      await chmod(target, 0o777);
      await expect(
        resolveLogDirectory({ directory: target, home: base, env: { HOME: base } }),
      ).rejects.toBeInstanceOf(LogDirectoryError);
    },
  );

  it("keeps the error message fixed and path-free", async () => {
    const error = await resolveLogDirectory({
      directory: join(tmpdir(), "safeline-fixed-error"),
      env: process.env,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LogDirectoryError);
    expect((error as Error).message).toBe("Log directory is not safe to use.");
    expect((error as Error).message).not.toContain(tmpdir());
  });

  it("is directly usable with ensureLogDirectory", async () => {
    const base = await scratchDirectory();
    const target = join(base, "direct");
    await expect(ensureLogDirectory(target, { home: base, env: { HOME: base } })).resolves.toBe(
      target,
    );
  });
});
