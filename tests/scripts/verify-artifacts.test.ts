import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tarball = "zeyrme-safeline-mcp-1.0.0.tgz";
const verifier = path.resolve("scripts/verify-artifacts.mjs");
const temporary: string[] = [];

function fixture(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "safeline-artifacts-test-"));
  temporary.push(directory);
  const payloads = {
    [tarball]: Buffer.from([0x1f, 0x8b, 0, 0xff, 0x0a]),
    "sbom.spdx.json": Buffer.from(JSON.stringify({ spdxVersion: "SPDX-2.3", packages: [] })),
  };
  for (const [name, bytes] of Object.entries(payloads)) {
    writeFileSync(path.join(directory, name), bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(directory, `${name}.sha256`), `${digest}  ${name}\n`);
  }
  return directory;
}

function verify(directory: string, filename = tarball) {
  return spawnSync(process.execPath, [verifier, directory, filename], { encoding: "utf8" });
}

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("release artifact integrity boundary", () => {
  it("accepts a flat download with exact binary bytes and LF manifests", () => {
    const result = verify(fixture());
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Verified four release files");
  });

  it.each([tarball, `${tarball}.sha256`, "sbom.spdx.json", "sbom.spdx.json.sha256"])(
    "fails closed when %s is missing",
    (name) => {
      const directory = fixture();
      rmSync(path.join(directory, name));
      expect(verify(directory).status).toBe(1);
    },
  );

  it.each([tarball, "sbom.spdx.json"])("rejects corrupted %s", (name) => {
    const directory = fixture();
    writeFileSync(path.join(directory, name), "corrupted");
    expect(verify(directory).stderr).toContain("SHA-256 manifest mismatch");
  });

  it.each(["../outside.tgz", "other.tgz", "nested/package.tgz", "x\n.tgz"])(
    "rejects an unsafe or unexpected tarball name: %s",
    (name) => expect(verify(fixture(), name).status).toBe(1),
  );

  it("rejects nested and extra files rather than searching for a matching payload", () => {
    const directory = fixture();
    mkdirSync(path.join(directory, "release-artifacts"));
    expect(verify(directory).stderr).toContain("Unexpected release artifact files");
    rmSync(path.join(directory, "release-artifacts"), { recursive: true });
    writeFileSync(path.join(directory, "unexpected.txt"), "extra");
    expect(verify(directory).status).toBe(1);
  });

  it("rejects manifests redirecting the checksum to another path or adding entries", () => {
    const directory = fixture();
    const manifest = path.join(directory, `${tarball}.sha256`);
    const original = readFileSync(manifest, "utf8");
    for (const value of [
      original.replace(tarball, "../outside.tgz"),
      original + original,
      original.replace(/^[a-f0-9]{64}/, "0".repeat(64)),
      original.replaceAll("\n", "\r\n"),
    ]) {
      writeFileSync(manifest, value);
      expect(verify(directory).status).toBe(1);
    }
  });

  it("rejects a linked artifact even when its bytes and checksum match", () => {
    const directory = fixture();
    const file = path.join(directory, tarball);
    const other = mkdtempSync(path.join(os.tmpdir(), "safeline-link-test-"));
    temporary.push(other);
    const target = path.join(other, tarball);
    writeFileSync(target, readFileSync(file));
    rmSync(file);
    // Windows directory junctions need no symlink privilege and are also invalid artifacts.
    symlinkSync(
      process.platform === "win32" ? other : target,
      file,
      process.platform === "win32" ? "junction" : "file",
    );
    expect(verify(directory).stderr).toContain("must be a regular file");
  });

  it("rejects a checksummed payload that is not an SPDX package inventory", () => {
    const directory = fixture();
    const name = "sbom.spdx.json";
    const bytes = Buffer.from("{}");
    writeFileSync(path.join(directory, name), bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(directory, `${name}.sha256`), `${digest}  ${name}\n`);
    expect(verify(directory).stderr).toContain("SPDX 2.3");
  });
});
