import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeSshFingerprint, verifyKnownHost } from "../../src/transport/known-hosts.js";

const tempDirs: string[] = [];

async function createKnownHostsFile(contents: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "safeline-kh-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "known_hosts");
  await writeFile(filePath, contents, "utf8");
  return filePath;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("known-hosts verification", () => {
  const hostKey = Buffer.from("AAAAC3NzaC1lZDI1NTE5AAAAIExampleHostKeyBytes0123456789", "base64");
  const encodedKey = hostKey.toString("base64");
  const otherKey = Buffer.from("AAAAC3NzaC1lZDI1NTE5AAAAIDifferentHostKeyBytes012345", "base64");
  const otherEncoded = otherKey.toString("base64");

  it("verifies plain host entries and ignores comments and blank lines", async () => {
    const khPath = await createKnownHostsFile(
      `\n# comment line\nexample.test ssh-ed25519 ${encodedKey} comment\n`,
    );

    await expect(
      verifyKnownHost({ host: "example.test", hostKey, knownHostsPaths: [khPath] }),
    ).resolves.toEqual({ ok: true, matchedBy: "known_hosts" });
  });

  it("verifies [host]:port, comma-separated, wildcard, and negated patterns", async () => {
    const khPath = await createKnownHostsFile(
      [
        `[bastion.test]:2222 ssh-ed25519 ${encodedKey}`,
        `alpha.test,*.edge.test,!bad.edge.test ssh-ed25519 ${encodedKey}`,
      ].join("\n"),
    );

    await expect(
      verifyKnownHost({ host: "bastion.test", port: 2222, hostKey, knownHostsPaths: [khPath] }),
    ).resolves.toEqual({ ok: true, matchedBy: "known_hosts" });
    await expect(
      verifyKnownHost({ host: "bastion.test", port: 22, hostKey, knownHostsPaths: [khPath] }),
    ).resolves.toEqual({ ok: false, reason: "Host is not present in known_hosts." });

    await expect(
      verifyKnownHost({ host: "gw1.edge.test", hostKey, knownHostsPaths: [khPath] }),
    ).resolves.toEqual({ ok: true, matchedBy: "known_hosts" });
    await expect(
      verifyKnownHost({ host: "bad.edge.test", hostKey, knownHostsPaths: [khPath] }),
    ).resolves.toEqual({ ok: false, reason: "Host is not present in known_hosts." });
  });

  it("verifies OpenSSH HMAC-SHA1 hashed host entries for default and custom ports", async () => {
    const salt1 = randomBytes(20);
    const hash1 = createHmac("sha1", salt1).update("hashed.test", "utf8").digest();
    const salt2 = randomBytes(20);
    const hash2 = createHmac("sha1", salt2).update("[hashed.test]:2222", "utf8").digest();

    const khPath = await createKnownHostsFile(
      [
        `|1|${salt1.toString("base64")}|${hash1.toString("base64")} ssh-ed25519 ${encodedKey}`,
        `|1|${salt2.toString("base64")}|${hash2.toString("base64")} ssh-ed25519 ${encodedKey}`,
      ].join("\n"),
    );

    await expect(
      verifyKnownHost({ host: "hashed.test", hostKey, knownHostsPaths: [khPath] }),
    ).resolves.toEqual({ ok: true, matchedBy: "known_hosts" });
    await expect(
      verifyKnownHost({ host: "hashed.test", port: 2222, hostKey, knownHostsPaths: [khPath] }),
    ).resolves.toEqual({ ok: true, matchedBy: "known_hosts" });
  });

  it("rejects @revoked, unknown hosts, and mismatched host keys", async () => {
    const mismatchedPath = await createKnownHostsFile(`example.test ssh-ed25519 ${otherEncoded}\n`);
    await expect(
      verifyKnownHost({ host: "example.test", hostKey, knownHostsPaths: [mismatchedPath] }),
    ).resolves.toEqual({ ok: false, reason: "Host key does not match known_hosts." });

    const revokedPath = await createKnownHostsFile(
      `@revoked example.test ssh-ed25519 ${encodedKey}\nexample.test ssh-ed25519 ${encodedKey}\n`,
    );
    await expect(
      verifyKnownHost({ host: "example.test", hostKey, knownHostsPaths: [revokedPath] }),
    ).resolves.toEqual({ ok: false, reason: "Host key is marked @revoked in known_hosts." });

    // A later @revoked entry in the same file must override an earlier trusted entry.
    const reversedRevokedPath = await createKnownHostsFile(
      `example.test ssh-ed25519 ${encodedKey}\n@revoked example.test ssh-ed25519 ${encodedKey}\n`,
    );
    await expect(
      verifyKnownHost({ host: "example.test", hostKey, knownHostsPaths: [reversedRevokedPath] }),
    ).resolves.toEqual({ ok: false, reason: "Host key is marked @revoked in known_hosts." });

    // A @revoked entry in a later file (e.g. /etc/ssh/ssh_known_hosts) must override
    // an earlier trusted entry in ~/.ssh/known_hosts.
    const userTrustedPath = await createKnownHostsFile(`example.test ssh-ed25519 ${encodedKey}\n`);
    const systemRevokedPath = await createKnownHostsFile(
      `@revoked example.test ssh-ed25519 ${encodedKey}\n`,
    );
    await expect(
      verifyKnownHost({
        host: "example.test",
        hostKey,
        knownHostsPaths: [userTrustedPath, systemRevokedPath],
      }),
    ).resolves.toEqual({ ok: false, reason: "Host key is marked @revoked in known_hosts." });

    await expect(
      verifyKnownHost({ host: "unknown.test", hostKey, knownHostsPaths: [mismatchedPath] }),
    ).resolves.toEqual({ ok: false, reason: "Host is not present in known_hosts." });
  });

  it("matches explicit SHA256 fingerprint ignoring optional base64 padding", async () => {
    const fp = computeSshFingerprint(hostKey);
    expect(fp.startsWith("SHA256:")).toBe(true);

    await expect(
      verifyKnownHost({ host: "any.test", hostKey, expectedFingerprint: fp }),
    ).resolves.toEqual({ ok: true, matchedBy: "fingerprint" });

    await expect(
      verifyKnownHost({ host: "any.test", hostKey, expectedFingerprint: `${fp}=` }),
    ).resolves.toEqual({ ok: true, matchedBy: "fingerprint" });

    await expect(
      verifyKnownHost({
        host: "any.test",
        hostKey,
        expectedFingerprint: computeSshFingerprint(otherKey),
      }),
    ).resolves.toEqual({ ok: false, reason: "Host key fingerprint does not match." });
  });
});
