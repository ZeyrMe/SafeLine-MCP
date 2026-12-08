import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export interface VerifyKnownHostInput {
  readonly host: string;
  readonly port?: number;
  readonly hostKey: Buffer;
  readonly expectedFingerprint?: string;
  readonly knownHostsPaths?: readonly string[];
}

export type KnownHostVerification =
  | { readonly ok: true; readonly matchedBy: "fingerprint" | "known_hosts" }
  | { readonly ok: false; readonly reason: string };

interface KnownHostEntry {
  readonly revoked: boolean;
  readonly patternsField: string;
  readonly key: Buffer;
}

const DEFAULT_KNOWN_HOSTS_PATHS = ["~/.ssh/known_hosts", "/etc/ssh/ssh_known_hosts"];

export function computeSshFingerprint(hostKey: Buffer): string {
  const digest = createHash("sha256").update(hostKey).digest("base64");
  return `SHA256:${digest.replace(/=+$/u, "")}`;
}

export async function verifyKnownHost(input: VerifyKnownHostInput): Promise<KnownHostVerification> {
  // Explicit per-instance SHA-256 fingerprint pin (--ssh-fingerprint) takes
  // precedence over known_hosts files so operators can pin a specific host key.
  const actualFingerprint = computeSshFingerprint(input.hostKey);
  if (input.expectedFingerprint !== undefined) {
    if (!sameFingerprint(input.expectedFingerprint, actualFingerprint)) {
      return { ok: false, reason: "Host key fingerprint does not match." };
    }
    return { ok: true, matchedBy: "fingerprint" };
  }

  const port = input.port ?? 22;
  const host = normalizeHost(input.host);
  const paths = input.knownHostsPaths ?? DEFAULT_KNOWN_HOSTS_PATHS;

  let sawHostMatch = false;
  let matchedTrusted = false;

  // Scan every configured file and entry so a later @revoked entry (including
  // one in /etc/ssh/ssh_known_hosts) always overrides an earlier trusted key.
  for (const filePath of paths) {
    const entries = await readKnownHostEntries(filePath);
    for (const entry of entries) {
      if (!matchesKnownHostPatterns(entry.patternsField, host, port)) {
        continue;
      }

      if (entry.revoked) {
        if (entry.key.length === 0 || entry.key.equals(input.hostKey)) {
          return { ok: false, reason: "Host key is marked @revoked in known_hosts." };
        }
        continue;
      }

      sawHostMatch = true;
      if (entry.key.equals(input.hostKey)) {
        matchedTrusted = true;
      }
    }
  }

  if (matchedTrusted) {
    return { ok: true, matchedBy: "known_hosts" };
  }
  if (sawHostMatch) {
    return { ok: false, reason: "Host key does not match known_hosts." };
  }
  return { ok: false, reason: "Host is not present in known_hosts." };
}

async function readKnownHostEntries(filePath: string): Promise<readonly KnownHostEntry[]> {
  let contents: string;
  try {
    contents = await readFile(resolveKnownHostsPath(filePath), "utf8");
  } catch {
    return [];
  }

  const entries: KnownHostEntry[] = [];
  for (const line of contents.split(/\r?\n/u)) {
    const entry = parseKnownHostLine(line);
    if (entry !== undefined) {
      entries.push(entry);
    }
  }
  return entries;
}

function resolveKnownHostsPath(filePath: string): string {
  if (filePath === "~") {
    return homedir();
  }
  if (filePath.startsWith("~/")) {
    return path.join(homedir(), filePath.slice(2));
  }
  return filePath;
}

function parseKnownHostLine(line: string): KnownHostEntry | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return undefined;
  }

  const fields = trimmed.split(/\s+/u);
  let index = 0;
  let revoked = false;

  const first = fields[0];
  if (first === undefined) {
    return undefined;
  }
  if (first.startsWith("@")) {
    if (first === "@revoked") {
      revoked = true;
    } else {
      // @cert-authority or unknown markers are not host-key matches.
      return undefined;
    }
    index = 1;
  }

  const patternsField = fields[index];
  const keyType = fields[index + 1];
  const encodedKey = fields[index + 2];
  if (patternsField === undefined || keyType === undefined || encodedKey === undefined) {
    return undefined;
  }

  const key = Buffer.from(encodedKey, "base64");
  if (key.length === 0) {
    return undefined;
  }

  return {
    revoked,
    patternsField,
    key,
  };
}

function normalizeHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function matchesKnownHostPatterns(patternsField: string, host: string, port: number): boolean {
  if (patternsField.startsWith("|1|")) {
    return matchesHashedHost(patternsField, host, port);
  }

  let matchedPositive = false;
  for (const rawPattern of patternsField.split(",")) {
    const trimmed = rawPattern.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const negated = trimmed.startsWith("!");
    const pattern = negated ? trimmed.slice(1) : trimmed;
    const matched = matchesSinglePattern(pattern, host, port);
    if (negated && matched) {
      return false;
    }
    if (!negated && matched) {
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

function matchesHashedHost(hashedPattern: string, host: string, port: number): boolean {
  const parts = hashedPattern.split("|");
  if (parts.length !== 4 || parts[1] !== "1") {
    return false;
  }
  const encodedSalt = parts[2];
  const encodedHash = parts[3];
  if (encodedSalt === undefined || encodedHash === undefined) {
    return false;
  }

  const salt = Buffer.from(encodedSalt, "base64");
  const expectedHash = Buffer.from(encodedHash, "base64");
  if (salt.length === 0 || expectedHash.length === 0) {
    return false;
  }

  const candidates = port === 22 ? [host] : [`[${host}]:${port}`];
  for (const target of candidates) {
    const actualHash = createHmac("sha1", salt).update(target, "utf8").digest();
    if (actualHash.length === expectedHash.length && timingSafeEqual(actualHash, expectedHash)) {
      return true;
    }
  }
  return false;
}

function matchesSinglePattern(pattern: string, host: string, port: number): boolean {
  const parsed = parseHostAndPortPattern(pattern);
  if (parsed === undefined) {
    return false;
  }
  const expectedPort = parsed.port ?? 22;
  if (expectedPort !== port) {
    return false;
  }
  return wildcardMatches(parsed.host.toLowerCase(), host);
}

function parseHostAndPortPattern(
  pattern: string,
): { readonly host: string; readonly port: number | undefined } | undefined {
  if (pattern.startsWith("[")) {
    const closeIdx = pattern.indexOf("]");
    if (closeIdx === -1) {
      return undefined;
    }
    const host = pattern.slice(1, closeIdx);
    const rest = pattern.slice(closeIdx + 1);
    if (rest.length === 0) {
      return { host, port: undefined };
    }
    if (!rest.startsWith(":")) {
      return undefined;
    }
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return undefined;
    }
    return { host, port };
  }

  return { host: pattern, port: undefined };
}

function wildcardMatches(pattern: string, value: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return pattern === value;
  }
  let regexSource = "^";
  for (const ch of pattern) {
    if (ch === "*") {
      regexSource += ".*";
    } else if (ch === "?") {
      regexSource += ".";
    } else {
      regexSource += ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    }
  }
  regexSource += "$";
  return new RegExp(regexSource, "u").test(value);
}

function sameFingerprint(expected: string, actual: string): boolean {
  const expectedBuffer = Buffer.from(normalizeFingerprint(expected));
  const actualBuffer = Buffer.from(normalizeFingerprint(actual));
  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }
  return timingSafeEqual(expectedBuffer, actualBuffer);
}

function normalizeFingerprint(fingerprint: string): string {
  const trimmed = fingerprint.trim();
  if (trimmed.startsWith("SHA256:")) {
    return `SHA256:${trimmed.slice("SHA256:".length).replace(/=+$/u, "")}`;
  }
  return trimmed.replace(/=+$/u, "");
}
