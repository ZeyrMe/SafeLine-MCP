import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  CliConfigError,
  CliExitError,
  createCliProgram,
  isLoopbackHost,
  parseCliArgs,
  parseSshSpec,
  validateInstanceUrl,
  validateSwaggerUrl,
} from "../../src/cli/config.js";

const ENV = Object.freeze({
  SAFELINE_TOKEN: "test-token",
  ALT_TOKEN: "alt-token",
  EMPTY_TOKEN: "",
  WHITESPACE_TOKEN: "   ",
});

describe("approval policy", () => {
  it("defaults to auto without changing the default permission", () => {
    const config = parseCliArgs(["--url", "https://waf.example.test"], ENV);
    expect(config.approval).toBe("auto");
    expect(config.instances[0]?.permission).toBe("readonly");
  });

  it.each(["auto", "required", "off"])("accepts %s with either instance layout", (mode) => {
    expect(
      parseCliArgs(["--url", "https://waf.example.test", `--approval=${mode}`], ENV).approval,
    ).toBe(mode);
    expect(
      parseCliArgs(
        [
          "--instance",
          JSON.stringify({ name: "test", url: "https://waf.example.test" }),
          "--codemode=false",
          `--approval=${mode}`,
        ],
        ENV,
      ).approval,
    ).toBe(mode);
  });

  it.each(["true", "false", "", "AUTO", "required,off", "unknown"])(
    "rejects invalid policy %s",
    (mode) => {
      expect(() =>
        parseCliArgs(["--url", "https://waf.example.test", `--approval=${mode}`], ENV),
      ).toThrow(CliConfigError);
    },
  );

  it("keeps approval process-wide and rejects it inside an instance", () => {
    expect(() =>
      parseCliArgs(
        [
          "--instance",
          JSON.stringify({ name: "test", url: "https://waf.example.test", approval: "off" }),
        ],
        ENV,
      ),
    ).toThrow(CliConfigError);
  });
});

describe("parseSshSpec", () => {
  it("defaults to port 22", () => {
    expect(parseSshSpec("admin@example.com")).toEqual({
      username: "admin",
      host: "example.com",
      port: 22,
    });
  });

  it("parses explicit IPv6 bracket hosts and ports", () => {
    expect(parseSshSpec("admin@[2001:db8::1]:2222")).toEqual({
      username: "admin",
      host: "2001:db8::1",
      port: 2222,
    });
    expect(parseSshSpec("admin@[::1]")).toEqual({
      username: "admin",
      host: "::1",
      port: 22,
    });
  });

  it("rejects invalid usernames, hosts, and ports", () => {
    expect(() => parseSshSpec("@example.com")).toThrow(CliConfigError);
    expect(() => parseSshSpec("admin@")).toThrow(CliConfigError);
    expect(() => parseSshSpec("admin@example.com:0")).toThrow(CliConfigError);
    expect(() => parseSshSpec("admin@example.com:65536")).toThrow(CliConfigError);
    expect(() => parseSshSpec("admin@[2001:db8::1")).toThrow(CliConfigError);
  });
});

describe("isLoopbackHost", () => {
  it.each(["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "127.255.255.255", "::1", "[::1]"])(
    "accepts %s",
    (hostname) => {
      expect(isLoopbackHost(hostname)).toBe(true);
    },
  );

  it.each(["example.com", "10.0.0.1", "128.0.0.1", "127.0.1", "127.0.0.256", "2001:db8::1"])(
    "rejects %s",
    (hostname) => {
      expect(isLoopbackHost(hostname)).toBe(false);
    },
  );
});

describe("validateInstanceUrl", () => {
  it("returns normalized URL and origin", () => {
    expect(validateInstanceUrl("https://example.com/waf", false)).toEqual({
      url: "https://example.com/waf",
      origin: "https://example.com",
    });
    expect(validateInstanceUrl("http://localhost:8000", false)).toEqual({
      url: "http://localhost:8000/",
      origin: "http://localhost:8000",
    });
  });

  it.each([
    ["query", "https://example.com/?token=secret"],
    ["fragment", "https://example.com/#docs"],
    ["userinfo", "https://user:password@example.com"],
    ["relative", "example.com"],
    ["unsupported protocol", "ftp://example.com"],
  ])("rejects %s URLs", (_label, rawUrl) => {
    expect(() => validateInstanceUrl(rawUrl, false)).toThrow(CliConfigError);
  });

  it("allows non-loopback HTTP only when SSH is configured", () => {
    expect(() => validateInstanceUrl("http://example.com", false)).toThrow("loopback");
    expect(validateInstanceUrl("http://example.com", true)).toEqual({
      url: "http://example.com/",
      origin: "http://example.com",
    });
  });
});

describe("validateSwaggerUrl", () => {
  it("resolves a root-relative path against the instance origin", () => {
    expect(validateSwaggerUrl("/swagger.json", "https://example.com")).toBe(
      "https://example.com/swagger.json",
    );
    expect(validateSwaggerUrl("/openapi.json", "http://localhost:8000")).toBe(
      "http://localhost:8000/openapi.json",
    );
  });

  it("accepts an absolute same-origin URL", () => {
    expect(validateSwaggerUrl("https://example.com/docs/swagger.json", "https://example.com")).toBe(
      "https://example.com/docs/swagger.json",
    );
  });

  it("rejects different origins, userinfo, fragments, and relative paths", () => {
    expect(() =>
      validateSwaggerUrl("https://other.example.com/swagger.json", "https://example.com"),
    ).toThrow("same origin");
    expect(() =>
      validateSwaggerUrl("https://user:pass@example.com/swagger.json", "https://example.com"),
    ).toThrow("userinfo");
    expect(() => validateSwaggerUrl("/swagger.json#section", "https://example.com")).toThrow(
      "fragment",
    );
    expect(() => validateSwaggerUrl("swagger.json", "https://example.com")).toThrow(CliConfigError);
  });
});

describe("parseCliArgs single-instance mode", () => {
  it("defaults to Code Mode and accepts explicit boolean values", () => {
    expect(parseCliArgs(["--url", "https://example.com"], ENV).codemode).toBe(true);
    expect(parseCliArgs(["--url", "https://example.com", "--codemode=true"], ENV).codemode).toBe(
      true,
    );
    expect(parseCliArgs(["--url", "https://example.com", "--codemode=false"], ENV).codemode).toBe(
      false,
    );
  });

  it("rejects invalid codemode values without treating them as connection options", () => {
    expect(() => parseCliArgs(["--url", "https://example.com", "--codemode=maybe"], ENV)).toThrow(
      'codemode: expected "true" or "false"',
    );
  });

  it("applies documented defaults and resolves the token from env", () => {
    const result = parseCliArgs(["--url", "https://example.com"], ENV);

    expect(result.instances).toHaveLength(1);
    expect(result.instances[0]).toEqual({
      name: "default",
      url: "https://example.com/",
      origin: "https://example.com",
      tokenEnv: "SAFELINE_TOKEN",
      token: "test-token",
      permission: "readonly",
      insecure: false,
    });
    expect(result.warnings).toEqual([]);
  });

  it("honors custom name, token env, permission, and optional swagger URL", () => {
    const result = parseCliArgs(
      [
        "--url",
        "https://example.com",
        "--name",
        "prod_01",
        "--token-env",
        "ALT_TOKEN",
        "--permission",
        "full",
        "--swagger-url",
        "/swagger.json",
      ],
      ENV,
    );

    expect(result.instances[0]).toMatchObject({
      name: "prod_01",
      tokenEnv: "ALT_TOKEN",
      token: "alt-token",
      permission: "full",
      swaggerUrl: "https://example.com/swagger.json",
    });
  });

  it("expands a leading home path in the SSH key", () => {
    const result = parseCliArgs(
      [
        "--url",
        "https://example.com",
        "--ssh",
        "admin@[2001:db8::1]:2222",
        "--ssh-key",
        "~/.ssh/id_ed25519",
      ],
      ENV,
    );

    expect(result.instances[0]?.ssh).toEqual({
      username: "admin",
      host: "2001:db8::1",
      port: 2222,
      keyPath: path.join(os.homedir(), ".ssh/id_ed25519"),
    });
  });

  it("stores a validated OpenSSH SHA256 fingerprint", () => {
    const fingerprint = "SHA256:47DeQ0kxRTgY/p+r01c7k/e/9zHYAYpB9d0x5h1sY41";
    const result = parseCliArgs(
      [
        "--url",
        "https://example.com",
        "--ssh",
        "admin@example.com",
        "--ssh-fingerprint",
        fingerprint,
      ],
      ENV,
    );

    expect(result.instances[0]?.ssh?.fingerprint).toBe(fingerprint);
  });

  it.each([
    ["empty name", ["--url", "https://example.com", "--name", ""]],
    ["unsafe name", ["--url", "https://example.com", "--name", "bad name"]],
    ["invalid env var", ["--url", "https://example.com", "--token-env", "1BAD"]],
    ["invalid permission", ["--url", "https://example.com", "--permission", "write"]],
    [
      "malformed fingerprint",
      [
        "--url",
        "https://example.com",
        "--ssh",
        "admin@example.com",
        "--ssh-fingerprint",
        "SHA256:abc",
      ],
    ],
    [
      "fingerprint whitespace",
      [
        "--url",
        "https://example.com",
        "--ssh",
        "admin@example.com",
        "--ssh-fingerprint",
        "SHA256:47De Q0kxRTgY/p+r01c7k/e/9zHYAYpB9d0x5h1sY41",
      ],
    ],
  ])("rejects %s", (_label, argv) => {
    expect(() => parseCliArgs(argv, ENV)).toThrow(CliConfigError);
  });

  it("rejects missing and empty tokens without exposing their values", () => {
    expect(() => parseCliArgs(["--url", "https://example.com"], {})).toThrow(
      'environment variable "SAFELINE_TOKEN" is empty',
    );
    expect(() => parseCliArgs(["--url", "https://example.com"], ENV)).not.toThrow();
    expect(() =>
      parseCliArgs(["--url", "https://example.com", "--token-env", "EMPTY_TOKEN"], ENV),
    ).toThrow("EMPTY_TOKEN");
    expect(() =>
      parseCliArgs(["--url", "https://example.com", "--token-env", "WHITESPACE_TOKEN"], ENV),
    ).toThrow("WHITESPACE_TOKEN");
  });

  it("allows direct HTTP only for loopback hosts", () => {
    expect(() => parseCliArgs(["--url", "http://example.com"], ENV)).toThrow("loopback");
    expect(() => parseCliArgs(["--url", "http://127.0.0.1:8000"], ENV)).not.toThrow();
    expect(() => parseCliArgs(["--url", "http://[::1]:8000"], ENV)).not.toThrow();
  });

  it("allows non-loopback HTTP with SSH and warns about plaintext HTTP", () => {
    const result = parseCliArgs(
      ["--url", "http://example.com", "--ssh", "admin@tunnel.example"],
      ENV,
    );

    expect(result.instances[0]?.ssh).toMatchObject({
      username: "admin",
      host: "tunnel.example",
      port: 22,
    });
    expect(result.warnings).toEqual([
      'instance "default": plaintext HTTP is used beyond the SSH tunnel endpoint',
    ]);
  });

  it("warns for insecure HTTPS without exposing secrets", () => {
    const result = parseCliArgs(["--url", "https://example.com", "--insecure"], ENV);

    expect(result.instances[0]?.insecure).toBe(true);
    expect(result.warnings).toEqual([
      'instance "default": --insecure is enabled for an HTTPS instance',
    ]);
    expect(result.warnings.join(" ")).not.toContain("test-token");
  });

  it("rejects invalid single-instance URLs, SSH specs, and swagger origins", () => {
    expect(() => parseCliArgs(["--url", "https://example.com?x=1"], ENV)).toThrow("query");
    expect(() => parseCliArgs(["--url", "https://example.com#x"], ENV)).toThrow("fragment");
    expect(() => parseCliArgs(["--url", "https://user:pass@example.com"], ENV)).toThrow("userinfo");
    expect(() => parseCliArgs(["--url", "https://example.com", "--ssh", "bad"], ENV)).toThrow(
      CliConfigError,
    );
    expect(() =>
      parseCliArgs(
        ["--url", "https://example.com", "--swagger-url", "https://other.example.com/docs"],
        ENV,
      ),
    ).toThrow("same origin");
  });
});

describe("parseCliArgs multi-instance mode", () => {
  it("accepts codemode selection alongside repeatable instances", () => {
    const result = parseCliArgs(
      [
        "--codemode=false",
        "--instance",
        JSON.stringify({ name: "prod", url: "https://prod.example.com" }),
        "--instance",
        JSON.stringify({ name: "staging", url: "https://staging.example.com" }),
      ],
      ENV,
    );

    expect(result.codemode).toBe(false);
    expect(result.instances.map((instance) => instance.name)).toEqual(["prod", "staging"]);
  });

  it("parses repeatable strict JSON instances with defaults", () => {
    const result = parseCliArgs(
      [
        "--instance",
        JSON.stringify({ name: "prod", url: "https://prod.example.com" }),
        "--instance",
        JSON.stringify({
          name: "staging",
          url: "https://staging.example.com",
          tokenEnv: "ALT_TOKEN",
          permission: "full",
          ssh: "admin@[::1]:2222",
          sshKey: "~/.ssh/id_ed25519",
          sshFingerprint: "SHA256:47DeQ0kxRTgY/p+r01c7k/e/9zHYAYpB9d0x5h1sY41",
          insecure: true,
          swaggerUrl: "/swagger.json",
        }),
      ],
      ENV,
    );

    expect(result.instances.map((instance) => instance.name)).toEqual(["prod", "staging"]);
    expect(result.instances[1]).toMatchObject({
      tokenEnv: "ALT_TOKEN",
      token: "alt-token",
      permission: "full",
      swaggerUrl: "https://staging.example.com/swagger.json",
      ssh: {
        username: "admin",
        host: "::1",
        port: 2222,
        keyPath: path.join(os.homedir(), ".ssh/id_ed25519"),
        fingerprint: "SHA256:47DeQ0kxRTgY/p+r01c7k/e/9zHYAYpB9d0x5h1sY41",
      },
    });
  });

  it("rejects unknown fields in instance JSON", () => {
    expect(() =>
      parseCliArgs(
        [
          "--instance",
          JSON.stringify({
            name: "prod",
            url: "https://prod.example.com",
            unknown: true,
          }),
        ],
        ENV,
      ),
    ).toThrow("unknown");
  });

  it("rejects invalid JSON and invalid instance fields without echoing raw secret-bearing payloads", () => {
    const badJson = '{"name":"prod","token":"super-secret-leaked-value"';
    const err = (() => {
      try {
        parseCliArgs(["--instance", badJson], ENV);
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(CliConfigError);
    expect((err as Error).message).toContain("expected JSON");
    expect((err as Error).message).not.toContain("super-secret-leaked-value");

    const userinfoErr = (() => {
      try {
        parseCliArgs(["--url", "https://admin:top-secret-pass@waf.example.com:9443"], ENV);
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(userinfoErr).toBeInstanceOf(CliConfigError);
    expect((userinfoErr as Error).message).toContain("userinfo");
    expect((userinfoErr as Error).message).not.toContain("top-secret-pass");

    expect(() => parseCliArgs(["--instance", JSON.stringify({ name: "prod" })], ENV)).toThrow(
      CliConfigError,
    );
  });

  it("rejects duplicate instance names", () => {
    expect(() =>
      parseCliArgs(
        [
          "--instance",
          JSON.stringify({ name: "prod", url: "https://a.example.com" }),
          "--instance",
          JSON.stringify({ name: "prod", url: "https://b.example.com" }),
        ],
        ENV,
      ),
    ).toThrow('duplicate name "prod"');
  });

  it("rejects single-instance flags mixed with --instance", () => {
    for (const flag of [
      "--url",
      "--name",
      "--token-env",
      "--permission",
      "--ssh",
      "--ssh-key",
      "--ssh-fingerprint",
      "--insecure",
      "--swagger-url",
    ] as const) {
      const argv =
        flag === "--insecure"
          ? ["--instance", JSON.stringify({ name: "a", url: "https://a.example" }), flag]
          : [
              "--instance",
              JSON.stringify({ name: "a", url: "https://a.example" }),
              flag,
              flag === "--permission" ? "full" : "value",
            ];
      expect(() => parseCliArgs(argv, ENV)).toThrow("single-instance");
    }
  });

  it("rejects --instance with no JSON values and neither --url nor --instance", () => {
    expect(() => parseCliArgs(["--instance"], ENV)).toThrow(CliExitError);
    expect(() => parseCliArgs([], ENV)).toThrow("url");
  });
});

describe("parseCliArgs Commander lifecycle", () => {
  it("throws a structured help exit instead of calling process.exit", () => {
    expect(() => parseCliArgs(["--help"], ENV)).toThrow(CliExitError);
    try {
      parseCliArgs(["--help"], ENV);
    } catch (error) {
      expect(error).toBeInstanceOf(CliExitError);
      const exitError = error as CliExitError;
      expect(exitError.code).toBe("commander.helpDisplayed");
      expect(exitError.exitCode).toBe(0);
    }
  });

  it("throws a structured version exit instead of calling process.exit", () => {
    expect(() => parseCliArgs(["--version"], ENV)).toThrow(CliExitError);
    try {
      parseCliArgs(["--version"], ENV);
    } catch (error) {
      expect(error).toBeInstanceOf(CliExitError);
      const exitError = error as CliExitError;
      expect(exitError.code).toBe("commander.version");
      expect(exitError.exitCode).toBe(0);
    }
  });

  it("exposes the same option surface from createCliProgram", () => {
    const flags = createCliProgram()
      .options.map((option) => option.long)
      .filter((flag): flag is string => flag !== undefined);

    expect(flags).toEqual(
      expect.arrayContaining([
        "--url",
        "--name",
        "--token-env",
        "--permission",
        "--ssh",
        "--ssh-key",
        "--ssh-fingerprint",
        "--insecure",
        "--swagger-url",
        "--instance",
      ]),
    );
  });
});

describe("parseCliArgs local diagnostics options", () => {
  it("defaults to bounded in-memory diagnostics at info level", () => {
    const config = parseCliArgs(["--url", "https://waf.example.com"], ENV);
    expect(config.log).toEqual({ mode: "memory", level: "info" });
  });

  it("accepts every documented mode and level, case-insensitively", () => {
    for (const mode of ["memory", "file", "off"] as const) {
      for (const level of ["debug", "info", "warn", "error"] as const) {
        const args = ["--url", "https://waf.example.com", "--log", mode, "--log-level", level];
        if (mode === "file") args.push("--log-dir", "/tmp/safeline-mcp-test-logs");
        expect(parseCliArgs(args, ENV).log).toEqual({
          mode,
          level,
          ...(mode === "file" ? { directory: path.resolve("/tmp/safeline-mcp-test-logs") } : {}),
        });
      }
    }
    expect(
      parseCliArgs(
        [
          "--url",
          "https://waf.example.com",
          "--log",
          "FILE",
          "--log-level",
          "WARN",
          "--log-dir",
          "/tmp/x",
        ],
        ENV,
      ).log,
    ).toEqual({
      mode: "file",
      level: "warn",
      directory: path.resolve("/tmp/x"),
    });
  });

  it("rejects an unknown mode or level without echoing unrelated values", () => {
    expect(() =>
      parseCliArgs(["--url", "https://waf.example.com", "--log", "stderr"], ENV),
    ).toThrow('log: expected "memory", "file" or "off", got "stderr"');
    expect(() =>
      parseCliArgs(["--url", "https://waf.example.com", "--log-level", "verbose"], ENV),
    ).toThrow('log-level: expected "debug", "info", "warn" or "error", got "verbose"');
  });

  it("requires --log=file for --log-dir and rejects empty or NUL-containing paths", () => {
    expect(() =>
      parseCliArgs(["--url", "https://waf.example.com", "--log-dir", "/tmp/x"], ENV),
    ).toThrow("log-dir: requires --log=file");
    expect(() =>
      parseCliArgs(
        ["--url", "https://waf.example.com", "--log", "memory", "--log-dir", "/tmp/x"],
        ENV,
      ),
    ).toThrow("log-dir: requires --log=file");
    expect(() =>
      parseCliArgs(["--url", "https://waf.example.com", "--log", "file", "--log-dir", "   "], ENV),
    ).toThrow("log-dir: expected a non-empty directory path");
    expect(() =>
      parseCliArgs(["--url", "https://waf.example.com", "--log", "file", "--log-dir", "a\0b"], ENV),
    ).toThrow("log-dir: expected a non-empty directory path");
  });

  it("resolves an explicit relative directory against the working directory", () => {
    const config = parseCliArgs(
      ["--url", "https://waf.example.com", "--log", "file", "--log-dir", "relative-logs"],
      ENV,
    );
    expect(config.log.directory).toBe(path.resolve("relative-logs"));
  });

  it("keeps log options out of the single-instance connection schema", () => {
    const config = parseCliArgs(
      ["--url", "https://waf.example.com", "--log", "off", "--log-level", "error"],
      ENV,
    );
    expect(config.instances).toHaveLength(1);
    expect(config.instances[0]).not.toHaveProperty("log");
  });
});
