import { promises as fsPromises, realpathSync } from "node:fs";
import { homedir, tmpdir as osTmpdir } from "node:os";
import {
  isAbsolute,
  join as joinPath,
  parse as parsePath,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";

/**
 * The subset of `node:path` used by this module. One instance is chosen per
 * resolution (win32 for an injected/real Windows platform, POSIX otherwise) so
 * defaults, containment checks and path components never mix separator styles.
 */
interface PathApi {
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
  isAbsolute(path: string): boolean;
  relative(from: string, to: string): string;
  parse(path: string): { readonly root: string };
  readonly sep: string;
}

const posixPath: PathApi = {
  isAbsolute,
  join: joinPath,
  parse: parsePath,
  relative,
  resolve,
  sep,
};

function pathApiFor(platform: NodeJS.Platform): PathApi {
  return platform === "win32" ? win32 : posixPath;
}

export interface LogPathFileSystemPort {
  mkdir(
    path: string,
    options: { readonly recursive: boolean; readonly mode: number },
  ): Promise<void>;
  lstat(path: string): Promise<{
    readonly mode: number;
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
  }>;
  stat(path: string): Promise<{ readonly mode: number; isDirectory(): boolean }>;
  realpath(path: string): Promise<string>;
}

export interface LogDirectoryOptions {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly tmpdir?: string;
  /** Explicit user override (`--log-dir`). Still subject to safety checks. */
  readonly directory?: string;
  readonly fs?: LogPathFileSystemPort;
}

/**
 * Fixed rejection reason for every unsafe/unusable log location. The CLI catches
 * this and falls back to memory-only logging; the message never includes a path.
 */
export class LogDirectoryError extends Error {
  readonly code = "ERR_UNSAFE_LOG_DIRECTORY";

  constructor() {
    super("Log directory is not safe to use.");
    this.name = "LogDirectoryError";
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

function homeDirectory(options: LogDirectoryOptions, pathApi: PathApi): string {
  const env = options.env ?? process.env;
  const fromOptions = nonEmpty(options.home);
  if (fromOptions !== undefined) {
    return pathApi.resolve(fromOptions);
  }
  const fromEnv = nonEmpty(env["HOME"]) ?? nonEmpty(env["USERPROFILE"]);
  return pathApi.resolve(fromEnv ?? homedir());
}

/**
 * Pure platform-directory resolution. Does not touch the file system, so it is
 * safe to call with an injected platform (for example to test Windows paths on
 * a POSIX host).
 */
export function resolveLogDirectoryPath(options: LogDirectoryOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const override = nonEmpty(options.directory);
  const pathApi = pathApiFor(platform);

  if (override !== undefined) {
    if (!pathApi.isAbsolute(override)) {
      throw new LogDirectoryError();
    }
    return pathApi.resolve(override);
  }

  const home = homeDirectory(options, pathApi);
  if (platform === "win32") {
    const localAppData = nonEmpty(env["LOCALAPPDATA"]) ?? pathApi.join(home, "AppData", "Local");
    return pathApi.join(localAppData, "SafeLine-MCP", "Logs");
  }
  if (platform === "darwin") {
    return pathApi.join(home, "Library", "Logs", "SafeLine-MCP");
  }

  const xdgStateHome = nonEmpty(env["XDG_STATE_HOME"]);
  if (xdgStateHome !== undefined && pathApi.isAbsolute(xdgStateHome)) {
    return pathApi.join(xdgStateHome, "safeline-mcp");
  }
  return pathApi.join(home, ".local", "state", "safeline-mcp");
}

function isWithin(child: string, parent: string, pathApi: PathApi): boolean {
  const rel = pathApi.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !pathApi.isAbsolute(rel));
}

function pathComponents(target: string, pathApi: PathApi): string[] {
  const root = pathApi.parse(target).root;
  const rest = target
    .slice(root.length)
    .split(pathApi.sep)
    .filter((part) => part.length > 0);
  const components: string[] = [];
  let current = root;
  for (const part of rest) {
    current = pathApi.join(current, part);
    components.push(current);
  }
  return components;
}

function codedErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

function defaultFs(): LogPathFileSystemPort {
  return {
    async mkdir(path, options) {
      await fsPromises.mkdir(path, { recursive: options.recursive, mode: options.mode });
    },
    async lstat(path) {
      return await fsPromises.lstat(path);
    },
    async stat(path) {
      return await fsPromises.stat(path);
    },
    async realpath(path) {
      return await fsPromises.realpath(path);
    },
  };
}

function assertNotUnderTemp(target: string, options: LogDirectoryOptions, pathApi: PathApi): void {
  const env = options.env ?? process.env;
  const temp = nonEmpty(options.tmpdir) ?? nonEmpty(env["TMPDIR"]) ?? osTmpdir();
  const candidates = [pathApi.resolve(temp)];
  try {
    candidates.push(realpathSync(temp));
  } catch {
    // A non-existent temp directory cannot contain the target.
  }
  for (const candidate of candidates) {
    if (isWithin(target, candidate, pathApi)) {
      throw new LogDirectoryError();
    }
  }
}

function assertNotUnderCwd(target: string, options: LogDirectoryOptions, pathApi: PathApi): void {
  const cwd = pathApi.resolve(options.cwd ?? process.cwd());
  if (isWithin(target, cwd, pathApi)) {
    throw new LogDirectoryError();
  }
}

function assertNotUnderNpmCache(
  target: string,
  options: LogDirectoryOptions,
  pathApi: PathApi,
): void {
  const env = options.env ?? process.env;
  const configured = nonEmpty(env["npm_config_cache"]);
  const candidates =
    configured !== undefined
      ? [pathApi.resolve(configured)]
      : [pathApi.join(homeDirectory(options, pathApi), ".npm")];
  for (const candidate of candidates) {
    if (isWithin(target, candidate, pathApi)) {
      throw new LogDirectoryError();
    }
  }
}

async function assertNoSymlinkInPath(
  target: string,
  fileSystem: LogPathFileSystemPort,
  pathApi: PathApi,
): Promise<void> {
  for (const component of pathComponents(target, pathApi)) {
    let info: Awaited<ReturnType<LogPathFileSystemPort["lstat"]>>;
    try {
      info = await fileSystem.lstat(component);
    } catch (error) {
      if (codedErrorCode(error) === "ENOENT") {
        return;
      }
      throw new LogDirectoryError();
    }
    if (info.isSymbolicLink()) {
      throw new LogDirectoryError();
    }
    if (!info.isDirectory()) {
      throw new LogDirectoryError();
    }
  }
}

/**
 * Create/verify a resolved log directory.
 *
 * POSIX directories must be created (and end up) as `0700`; any group/other
 * permission bit causes a fixed rejection. Windows relies on the user-profile
 * ACL and only rejects symlinks and non-directories.
 */
export async function ensureLogDirectory(
  directory: string,
  options: LogDirectoryOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const pathApi = pathApiFor(platform);
  const fileSystem = options.fs ?? defaultFs();
  const target = pathApi.resolve(directory);

  assertNotUnderTemp(target, options, pathApi);
  assertNotUnderCwd(target, options, pathApi);
  assertNotUnderNpmCache(target, options, pathApi);
  await assertNoSymlinkInPath(target, fileSystem, pathApi);

  try {
    await fileSystem.mkdir(target, { recursive: true, mode: 0o700 });
  } catch {
    throw new LogDirectoryError();
  }

  let info: Awaited<ReturnType<LogPathFileSystemPort["lstat"]>>;
  try {
    info = await fileSystem.lstat(target);
  } catch {
    throw new LogDirectoryError();
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new LogDirectoryError();
  }

  if (platform !== "win32") {
    if ((info.mode & 0o077) !== 0) {
      throw new LogDirectoryError();
    }
    if ((info.mode & 0o700) !== 0o700) {
      throw new LogDirectoryError();
    }
  }

  return target;
}

export async function resolveLogDirectory(options: LogDirectoryOptions = {}): Promise<string> {
  return await ensureLogDirectory(resolveLogDirectoryPath(options), options);
}
