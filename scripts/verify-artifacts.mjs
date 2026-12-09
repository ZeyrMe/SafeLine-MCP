import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const [directory, tarball, ...extra] = process.argv.slice(2);
if (!directory || !tarball || extra.length > 0) {
  throw new Error("Usage: node scripts/verify-artifacts.mjs <directory> <tarball.tgz>");
}
if (!/^zeyrme-safeline-mcp-\d+\.\d+\.\d+\.tgz$/.test(tarball)) {
  throw new Error("Invalid release tarball filename");
}

// Named artifact downloads must contain these four regular files at the root.
// Reject nesting, unexpected files, links, and manifests naming other paths.
const payloads = [tarball, "sbom.spdx.json"];
const expected = payloads.flatMap((name) => [name, `${name}.sha256`]).sort();
const actual = readdirSync(directory).sort();
if (JSON.stringify(actual) !== JSON.stringify(expected)) {
  throw new Error(`Unexpected release artifact files: ${JSON.stringify(actual)}`);
}
for (const name of expected) {
  if (!lstatSync(path.join(directory, name)).isFile()) {
    throw new Error(`Release artifact must be a regular file: ${name}`);
  }
}
for (const name of payloads) {
  const manifest = readFileSync(path.join(directory, `${name}.sha256`), "utf8");
  const digest = createHash("sha256")
    .update(readFileSync(path.join(directory, name)))
    .digest("hex");
  if (manifest !== `${digest}  ${name}\n`) {
    throw new Error(`SHA-256 manifest mismatch: ${name}`);
  }
}
const sbom = JSON.parse(readFileSync(path.join(directory, "sbom.spdx.json"), "utf8"));
if (sbom.spdxVersion !== "SPDX-2.3" || !Array.isArray(sbom.packages)) {
  throw new Error("Expected an SPDX 2.3 JSON SBOM with a package inventory");
}
console.log(`Verified four release files and SHA-256 manifests: ${tarball}`);
