import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";

/** Host-only provenance. Never accepted in an MCP argument or emitted in query results. */
export interface FileIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly uid: string;
  readonly mode: number;
  readonly nlink: string;
}
export interface EventSegment {
  readonly index: number;
  readonly identity: FileIdentity;
}
export interface EventFileSource {
  readonly directory: string;
  readonly directoryIdentity: FileIdentity;
  readonly namespace: string;
  readonly segments: readonly EventSegment[];
}
export function fileIdentity(info: BigIntStats): FileIdentity {
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    uid: String(info.uid),
    mode: Number(info.mode),
    nlink: String(info.nlink),
  };
}
export function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
}
export function privateMode(identity: FileIdentity, directory: boolean): boolean {
  if (process.platform === "win32") return false; // Node has no reparse-safe open primitive.
  return (
    (identity.mode & 0o777) === (directory ? 0o700 : 0o600) &&
    identity.uid === String(process.getuid?.()) &&
    (directory || identity.nlink === "1")
  );
}
/** Captures authority from the opened directory, never a later pathname stat. */
export async function captureEventDirectory(directory: string): Promise<FileIdentity | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    const before = await lstat(directory, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink()) return undefined;
    const handle = await open(
      directory,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    );
    try {
      const actual = await handle.stat({ bigint: true });
      const identity = fileIdentity(actual);
      if (
        !actual.isDirectory() ||
        !sameFile(identity, fileIdentity(before)) ||
        !privateMode(identity, true)
      )
        return undefined;
      return identity;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
