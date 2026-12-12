import os from "node:os";
import path from "node:path";
import process from "node:process";

import { Command, CommanderError } from "commander";
import { z } from "zod";

import type {
  CliConfig,
  InstanceConfig,
  LogLevel,
  LogMode,
  PermissionLevel,
  SshConfig,
} from "../types/contracts.js";
import { PACKAGE_VERSION } from "../version.js";

const DEFAULT_TOKEN_ENV = "SAFELINE_TOKEN";
const DEFAULT_PERMISSION: PermissionLevel = "readonly";
const DEFAULT_LOG_MODE: LogMode = "memory";
const DEFAULT_LOG_LEVEL: LogLevel = "info";
const LOG_MODES: readonly LogMode[] = ["memory", "file", "off"];
const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FINGERPRINT_PATTERN = /^SHA256:(?=[A-Za-z0-9+/]*$)[A-Za-z0-9+/]{43}=?$/;
const SSH_SPEC_PATTERN =
  /^(?<username>[^@\s]+)@(?<host>\[[^\]\s]+\]|[^:@\s]+)(?::(?<port>[0-9]+))?$/;
const NUL_PATTERN = /\0/;

const nameSchema = z.string().regex(NAME_PATTERN);
const permissionSchema = z.enum(["readonly", "full"]);
const envVarSchema = z.string().regex(ENV_VAR_PATTERN);
const fingerprintSchema = z.string().regex(FINGERPRINT_PATTERN);
const sshKeySchema = z.string().min(1);
const swaggerUrlSchema = z
  .string()
  .regex(/^\//)
  .or(z.string().regex(/^https?:\/\//i));

const instanceJsonSchema = z.strictObject({
  name: nameSchema,
  url: z.string().min(1),
  tokenEnv: envVarSchema.default(DEFAULT_TOKEN_ENV),
  permission: permissionSchema.default(DEFAULT_PERMISSION),
  ssh: z.string().min(1).optional(),
  sshKey: sshKeySchema.optional(),
  sshFingerprint: fingerprintSchema.optional(),
  insecure: z.boolean().default(false),
  swaggerUrl: swaggerUrlSchema.optional(),
});

const singleInstanceSchema = z.strictObject({
  url: z.string().min(1),
  name: nameSchema.default("default"),
  tokenEnv: envVarSchema.default(DEFAULT_TOKEN_ENV),
  permission: permissionSchema.default(DEFAULT_PERMISSION),
  ssh: z.string().min(1).optional(),
  sshKey: sshKeySchema.optional(),
  sshFingerprint: fingerprintSchema.optional(),
  insecure: z.boolean().default(false),
  swaggerUrl: swaggerUrlSchema.optional(),
});

export class CliConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliConfigError";
  }
}

export class CliExitError extends Error {
  public readonly code: string;
  public readonly exitCode: number;

  public constructor(code: string, exitCode: number, message?: string) {
    super(message ?? code);
    this.name = "CliExitError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const property = issue.path.map(String).join(".");
      return property.length === 0 ? issue.message : `${property}: ${issue.message}`;
    })
    .join("; ");
}

function parseZod<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new CliConfigError(formatZodError(result.error));
  }
  return result.data;
}

export function parseSshSpec(raw: string): Omit<SshConfig, "keyPath" | "fingerprint"> {
  const value = parseZod(z.string().min(1), raw);
  const match = SSH_SPEC_PATTERN.exec(value);
  if (match === null) {
    throw new CliConfigError(
      `ssh: expected "user@host[:port]" (IPv6 hosts must use brackets): "${value}"`,
    );
  }

  const groups: Record<string, string | undefined> | undefined = match.groups;
  const username: string | undefined = groups?.["username"];
  const host: string | undefined = groups?.["host"];
  const portText: string | undefined = groups?.["port"];
  if (username === undefined || host === undefined) {
    throw new CliConfigError(`ssh: invalid spec "${value}"`);
  }

  const port = portText === undefined ? 22 : Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new CliConfigError(`ssh: port must be between 1 and 65535, got "${portText ?? ""}"`);
  }

  const bracketed = host.startsWith("[") && host.endsWith("]");
  const normalizedHost = bracketed ? host.slice(1, -1) : host;
  if (normalizedHost.length === 0) {
    throw new CliConfigError(`ssh: host must not be empty in "${value}"`);
  }

  return { username, host: normalizedHost, port };
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  const unbracketed =
    normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;

  if (unbracketed === "localhost" || unbracketed === "::1") {
    return true;
  }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(unbracketed)) {
    return false;
  }

  const parts = unbracketed.split(".");
  const octets = parts.map((octet) => Number.parseInt(octet, 10));
  const firstOctet = octets[0];
  return (
    parts.length === 4 &&
    firstOctet !== undefined &&
    firstOctet === 127 &&
    octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
  );
}

function parseHttpUrl(rawUrl: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new CliConfigError(`${field}: expected a valid absolute http or https URL`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliConfigError(`${field}: expected an http or https URL, got "${url.protocol}"`);
  }
  return url;
}

export function validateInstanceUrl(
  rawUrl: string,
  hasSsh: boolean,
): { url: string; origin: string } {
  if (rawUrl.includes("?")) {
    throw new CliConfigError("url: query strings are not allowed");
  }
  if (rawUrl.includes("#")) {
    throw new CliConfigError("url: fragments are not allowed");
  }

  const url = parseHttpUrl(rawUrl, "url");
  if (url.username.length > 0 || url.password.length > 0) {
    throw new CliConfigError("url: userinfo is not allowed");
  }

  if (url.protocol === "http:" && !hasSsh && !isLoopbackHost(url.hostname)) {
    throw new CliConfigError(
      `url: plain HTTP direct connections must use a loopback host, got "${url.hostname}"`,
    );
  }

  return { url: url.href, origin: url.origin };
}

export function validateSwaggerUrl(rawSwaggerUrl: string, instanceOrigin: string): string {
  const instanceUrl = parseHttpUrl(instanceOrigin, "swaggerUrl");

  let swaggerUrl: URL;
  if (rawSwaggerUrl.startsWith("/")) {
    try {
      swaggerUrl = new URL(rawSwaggerUrl, instanceUrl);
    } catch {
      throw new CliConfigError("swaggerUrl: expected a valid path or absolute URL");
    }
  } else {
    swaggerUrl = parseHttpUrl(rawSwaggerUrl, "swaggerUrl");
  }

  if (swaggerUrl.username.length > 0 || swaggerUrl.password.length > 0) {
    throw new CliConfigError("swaggerUrl: userinfo is not allowed");
  }
  if (rawSwaggerUrl.includes("#")) {
    throw new CliConfigError("swaggerUrl: fragments are not allowed");
  }
  if (swaggerUrl.origin !== instanceUrl.origin) {
    throw new CliConfigError(
      `swaggerUrl: expected same origin as instance "${instanceOrigin}", got "${swaggerUrl.origin}"`,
    );
  }
  return swaggerUrl.href;
}

function expandHomePath(rawPath: string): string {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function collectInstance(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export function createCliProgram(): Command {
  return new Command("safeline-mcp")
    .description("Configure SafeLine MCP instances")
    .version(PACKAGE_VERSION, "-V, --version", "output the version number")
    .option(
      "--codemode <boolean>",
      'use Code Mode ("true") or conventional tools ("false")',
      "true",
    )
    .option(
      "--approval <mode>",
      "MCP Form approval: auto (on request), required (all full operations), or off",
      "auto",
    )
    .option("--url <url>", "SafeLine instance URL")
    .option("--name <name>", "instance name", "default")
    .option("--token-env <envVar>", "environment variable containing the token")
    .option("--permission <level>", "readonly or full permission level")
    .option("--ssh <spec>", "SSH tunnel as user@host[:port]")
    .option("--ssh-key <path>", "SSH private key path")
    .option("--ssh-fingerprint <fp>", "OpenSSH SHA256 fingerprint")
    .option("--insecure", "allow an insecure HTTPS connection")
    .option("--swagger-url <url>", "Swagger document URL")
    .option("--instance <json>", "instance JSON (repeatable)", collectInstance)
    .option(
      "--log <mode>",
      'local diagnostics: "memory" (default), "file" (memory + JSONL), or "off"',
      DEFAULT_LOG_MODE,
    )
    .option(
      "--log-level <level>",
      "diagnostic verbosity: debug, info, warn, or error",
      DEFAULT_LOG_LEVEL,
    )
    .option("--log-dir <path>", "log directory for --log=file (default: platform user directory)");
}

function providedSingleOptions(program: Command): string[] {
  const keys = [
    "url",
    "name",
    "tokenEnv",
    "permission",
    "ssh",
    "sshKey",
    "sshFingerprint",
    "insecure",
    "swaggerUrl",
  ] as const;

  return keys.filter((key) => {
    const source = program.getOptionValueSource(key);
    return source !== undefined && source !== "default";
  });
}

function parseInstanceJson(raw: string): z.output<typeof instanceJsonSchema> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CliConfigError("instance: expected JSON object");
  }
  return parseZod(instanceJsonSchema, value);
}

function buildInstance(
  raw: z.output<typeof instanceJsonSchema>,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): InstanceConfig {
  const { url, origin } = validateInstanceUrl(raw.url, raw.ssh !== undefined);
  const token = env[raw.tokenEnv];
  if (token === undefined || token.trim().length === 0) {
    throw new CliConfigError(
      `token: environment variable "${raw.tokenEnv}" is empty for instance "${raw.name}"`,
    );
  }

  const ssh = raw.ssh === undefined ? undefined : parseSshSpec(raw.ssh);
  const keyPath = raw.sshKey === undefined ? undefined : expandHomePath(raw.sshKey);
  const sshConfig: SshConfig | undefined =
    ssh === undefined || keyPath === undefined ? ssh : { ...ssh, keyPath };
  const sshConfigWithFingerprint: SshConfig | undefined =
    sshConfig !== undefined && raw.sshFingerprint !== undefined
      ? { ...sshConfig, fingerprint: raw.sshFingerprint }
      : sshConfig;
  const swaggerUrl =
    raw.swaggerUrl === undefined ? undefined : validateSwaggerUrl(raw.swaggerUrl, origin);

  if (raw.insecure && origin.startsWith("https://")) {
    warnings.push(`instance "${raw.name}": --insecure is enabled for an HTTPS instance`);
  }
  if (sshConfig !== undefined && origin.startsWith("http://")) {
    warnings.push(`instance "${raw.name}": plaintext HTTP is used beyond the SSH tunnel endpoint`);
  }

  const instance: InstanceConfig = {
    name: raw.name,
    url,
    origin,
    tokenEnv: raw.tokenEnv,
    token,
    permission: raw.permission,
    ...(sshConfigWithFingerprint === undefined ? {} : { ssh: sshConfigWithFingerprint }),
    insecure: raw.insecure,
    ...(swaggerUrl === undefined ? {} : { swaggerUrl }),
  };
  return instance;
}

function duplicateInstanceName(instances: readonly InstanceConfig[]): string | undefined {
  const seen = new Set<string>();
  for (const instance of instances) {
    if (seen.has(instance.name)) {
      return instance.name;
    }
    seen.add(instance.name);
  }
  return undefined;
}

export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): CliConfig {
  const program = createCliProgram().exitOverride();

  try {
    program.parse([...argv], { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      throw new CliExitError(error.code, error.exitCode, error.message);
    }
    throw error;
  }

  const rawOptions: Record<string, unknown> = program.opts();
  const rawInstances: unknown = rawOptions["instance"];
  const codemode = parseCodemode(rawOptions["codemode"]);
  const approval = parseZod(z.enum(["auto", "required", "off"]), rawOptions["approval"]);
  const log = parseLogOptions(program, rawOptions);
  const singleInstanceOptions = { ...rawOptions };
  delete singleInstanceOptions["codemode"];
  delete singleInstanceOptions["approval"];
  delete singleInstanceOptions["log"];
  delete singleInstanceOptions["logLevel"];
  delete singleInstanceOptions["logDir"];
  const warnings: string[] = [];
  const instances: InstanceConfig[] = [];

  if (Array.isArray(rawInstances)) {
    const provided = providedSingleOptions(program);
    if (provided.length > 0) {
      throw new CliConfigError(
        `--instance cannot be combined with single-instance option${provided.length === 1 ? "" : "s"}: ${provided.map((key) => `--${key.replace(/[A-Z]/g, (character) => `-${character.toLowerCase()}`)}`).join(", ")}`,
      );
    }

    const parsedInstances = rawInstances.map((raw) => parseInstanceJson(String(raw)));
    for (const rawInstance of parsedInstances) {
      instances.push(buildInstance(rawInstance, env, warnings));
    }

    const duplicate = duplicateInstanceName(instances);
    if (duplicate !== undefined) {
      throw new CliConfigError(`instance: duplicate name "${duplicate}"`);
    }
  } else {
    const rawSingle = parseZod(singleInstanceSchema, singleInstanceOptions);
    instances.push(buildInstance(rawSingle, env, warnings));
  }

  if (instances.length === 0) {
    throw new CliConfigError(
      "instance: provide --url for a single instance or at least one --instance JSON value",
    );
  }

  return { instances, codemode, approval, warnings, log };
}

function parseCodemode(value: unknown): boolean {
  if (value === "true" || value === true) {
    return true;
  }
  if (value === "false" || value === false) {
    return false;
  }
  throw new CliConfigError(`codemode: expected "true" or "false", got "${String(value)}"`);
}

function parseLogOptions(program: Command, rawOptions: Record<string, unknown>): CliConfig["log"] {
  const rawMode = rawOptions["log"];
  const mode = parseLogEnum("log", rawMode, LOG_MODES, DEFAULT_LOG_MODE);
  const rawLevel = rawOptions["logLevel"];
  const level = parseLogEnum("log-level", rawLevel, LOG_LEVELS, DEFAULT_LOG_LEVEL);

  const rawDirectory = rawOptions["logDir"];
  if (rawDirectory !== undefined && typeof rawDirectory !== "string") {
    throw new CliConfigError("log-dir: expected a directory path");
  }
  const dirProvided =
    rawDirectory !== undefined && program.getOptionValueSource("logDir") !== "default";
  if (dirProvided && mode !== "file") {
    throw new CliConfigError("log-dir: requires --log=file");
  }
  if (!dirProvided) {
    return { mode, level };
  }

  const raw = rawDirectory as string;
  if (raw.trim().length === 0 || NUL_PATTERN.test(raw)) {
    throw new CliConfigError("log-dir: expected a non-empty directory path");
  }
  return { mode, level, directory: path.resolve(expandHomePath(raw)) };
}

function parseLogEnum<T extends string>(
  field: string,
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    throw new CliConfigError(
      `${field}: expected ${formatAllowed(allowed)}, got "${String(value)}"`,
    );
  }
  const candidate = value.trim().toLowerCase();
  const match = allowed.find((entry) => entry === candidate);
  if (match === undefined) {
    throw new CliConfigError(`${field}: expected ${formatAllowed(allowed)}, got "${value}"`);
  }
  return match;
}

function formatAllowed(allowed: readonly string[]): string {
  return allowed
    .map((entry) => `"${entry}"`)
    .join(", ")
    .replace(/, ([^,]*)$/, " or $1");
}
