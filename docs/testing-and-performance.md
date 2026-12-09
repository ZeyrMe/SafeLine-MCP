# Testing, Supply Chain & Performance Benchmarks

## Test Suites & Quality Gates

The `test`, `test:coverage`, and `test:e2e` scripts build the CLI before running Vitest, so the STDIO E2E tests work from a fresh checkout and exercise current build output.

`corepack pnpm run check` also runs `test:performance` after the coverage suite exits. This builds the CLI and runs `scripts/benchmark-output.mjs` and `scripts/benchmark-conventional-tools.mjs` in separate Node processes against compiled output, without coverage instrumentation or concurrent Vitest workers. The three truncation fixtures retain the P95 `< 20 ms` gate and the linear-scaling check (four times the input must take less than six times the median plus 1 ms), using 40 samples after 10 warmups. The conventional benchmark checks union deduplication, unique stable names, lower union payload than duplicated per-instance registration, and a generation median below 250 ms. Run `corepack pnpm run test:performance` to repeat these gates independently.

| Command                           | Scope                                                | Pass Criteria                                                                                                                                                             |
| --------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `corepack pnpm run format:check`  | Biome 2.6.9 formatting                               | Zero diffs (`LF`, 2 spaces, width 100)                                                                                                                                    |
| `corepack pnpm run lint`          | Biome 2.6.9 lint                                     | Zero errors/warnings                                                                                                                                                      |
| `corepack pnpm run typecheck`     | `tsc -p tsconfig.json --noEmit`                      | Zero errors under strict TS (`skipLibCheck: false`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`)                                                 |
| `corepack pnpm run knip`          | Unused files, deps, exports                          | Zero unused exports/dependencies                                                                                                                                          |
| `corepack pnpm run test:coverage` | All unit/integration/E2E suites (`310` tests)        | Global `lines >= 85%` (`90.22%`), `stmts >= 85%` (`89.83%`), `funcs >= 85%` (`92.81%`), `branches >= 80%` (`83.14%`); `src/security/**/*.ts` `branches >= 95%` (`95.31%`) |
| `corepack pnpm run test:e2e`      | Real spawned STDIO CLI + HTTP/HTTPS/SSH2             | Full Code Mode flow plus conventional `--codemode=false` tool discovery and invocation                                                                                    |
| `corepack pnpm run verify:pack`   | `pnpm pack` -> clean temp `npm install` -> STDIO MCP | Valid tarball whitelist (`58` files, `zeyrme-safeline-mcp-1.0.0.tgz`), LF shebang, `0755` bin, default `tools/list` = `["execute", "instances", "search"]`                |

## Release Procedure

Release builds use Node.js 24 and `corepack pnpm`. Run **Release** manually with `publish=false` and no tag to verify the current `main` commit and download the `release-artifacts` artifact without publishing. The selected commit must belong to `main` and have a successful push CI run. The workflow packs once, then installs and verifies that exact tarball with `corepack pnpm run verify:pack path/to/package.tgz`; it also produces an SPDX SBOM and SHA-256 manifests.

For the first npm publication, verify the downloaded checksums and use an npm account authorized for the `@zeyrme` scope with 2FA to publish the verified tarball: `npm publish path/to/zeyrme-safeline-mcp-1.0.0.tgz --access public`. A local bootstrap publication does not carry GitHub Actions provenance. Do not rebuild the tarball between verification and publication. Enable Private Vulnerability Reporting before publishing, as required by `SECURITY.md`.

After the package exists, configure its npm Trusted Publisher for GitHub owner `ZeyrMe`, repository `SafeLine-MCP`, workflow filename `release.yml`, and environment `npm-release`, allowing direct `npm publish`. Configure it when ready for the next release: npm requires the first successful publish from a new trusted publisher within two days. The GitHub environment should require maintainer approval and permit only release tags. No long-lived npm token is needed; npm >= 11.5.1 is required for OIDC.

For subsequent releases, update the package version and changelog, commit with Conventional Commits, push to `main`, and wait for CI to pass for that commit. Create and push the matching `vX.Y.Z` tag, then approve the `npm-release` deployment. Manual publishing runs must also be dispatched **from that release tag**, with `tag=vX.Y.Z` and `publish=true`, to satisfy the environment's tag policy. Stable versions only are supported.

The publish job checks SHA-256 manifests and refuses to reuse an existing npm version unless its SHA-512 integrity matches the verified tarball. A retry can finish GitHub Release attachment upload after npm already succeeded. Use the original workflow artifacts when retrying the initial local bootstrap; a rebuilt archive is not assumed to be identical. After publication, install the exact registry version in a clean directory and verify CLI startup and the three-tool STDIO handshake. A failed published version cannot be overwritten: stop promotion and release a corrected new version; never move a release tag or silently replace package contents.

## Supply-Chain & License Verification

- **Package manager**: `pnpm@12.26.0` pinned via `packageManager` and `.node-version` (`24`).
- **Workspace policy (`pnpm-workspace.yaml`)**: `minimumReleaseAge: 10080` (7 days), `minimumReleaseAgeStrict: true`, `trustPolicy: no-downgrade`, `blockExoticSubdeps: true`, `strictDepBuilds: true`, `allowBuilds: { ssh2: false, cpu-features: false }`, `verifyStoreIntegrity: true`, `strictPeerDependencies: true`.
- **Audits**:
  - `corepack pnpm audit --prod --registry=https://registry.npmjs.org` — 0 known vulnerabilities.
  - `corepack pnpm audit signatures --registry=https://registry.npmjs.org` — 313 packages with verified registry signatures.
  - `corepack pnpm licenses list --prod --json` — 142 production package entries (`117 MIT`, `10 BSD-3-Clause`, `12 ISC`, `2 BSD-2-Clause`, `1 Unlicense`); zero copyleft dependencies.
- **SBOM**: Generated in `.github/workflows/release.yml` via `anchore/sbom-action` (`spdx-json`) alongside SHA-256 manifests (`syft`/`cdxgen` are not pre-installed in the local dev container).
- **CI secret scanning**: Gitleaks `8.24.3` is downloaded with a pinned SHA-256 checksum and scans the complete history reachable from the checked-out commit, including the root commit, on both pushes and pull requests. `.gitleaksignore` identifies reviewed synthetic redaction-test findings by commit, file, rule, and line. Redacted SARIF reports are retained as workflow artifacts for 7 days; detected secrets or scanner errors fail the job.
- **CodeQL**: The CI workflow uses workflow-based (advanced) setup and uploads analysis results to GitHub Code scanning with `security-events: write`. Code scanning is available for this public repository; private repositories require an eligible GitHub Code Security plan.

## Live SafeLine Read-Only Verification

Verified non-destructively (`--permission readonly` and read-only `GET` queries under explicit `--permission full`) against a live SafeLine WAF instance over both direct HTTPS tunnel and `ssh2` bastion (`<user>@<bastion>:2201` -> `127.0.0.1:9443`):

- Self-signed HTTPS certificates are rejected cleanly without `--insecure` on both direct and SSH paths; per-instance `--insecure` emits `stderr` warnings and enables live Swagger discovery.
- Omitting `--permission` defaults to `readonly` (`83` operations exposed), while `--permission full` exposes `162` operations (`83 readonly + 79 full`).
- SSH host verification succeeded with both `~/.ssh/known_hosts` and explicit `--ssh-fingerprint`, and reachable `SSH_AUTH_SOCK` + ordered `authHandler` fallback authenticated cleanly via default private keys when unrelated agent keys were loaded.
- `GET /api/open/site` returned `5` live protected applications (`data.data.data` pagination), while mutations (`POST`/`PUT`/`DELETE`), `denied` routes, traversal segments, and forbidden headers were blocked locally in `readonly` mode.

## Measured Benchmarks (Local Baseline)

Measured on **macOS `darwin/arm64`**, **Node.js `v24.13.0`**, using the complete SafeLine `v9.4.7` Swagger 2.0 specification (`156` paths, `236` operations, `270` definitions -> `83 readonly` / `79 full` / `74 denied`, `162` exposed in `full` mode). Token counts are estimated via `UTF-8 JSON bytes / 4` (`approx_chars_div_4`).

The static whitelist now audits `256` operations across versions (`236` from `v9.4.7` plus `20` historical entries, see [API Audit](api-audit.md)). These baselines stay unchanged because they measure one `v9.4.7` document: an instance exposes only the intersection of its own live Swagger document and the whitelist, so the 20 historical operations are absent from this fixture and `162` remains the exposed count.

| Metric                                                           | Samples |                                           Measured Result |
| ---------------------------------------------------------------- | ------- | --------------------------------------------------------: |
| Naive per-API `tools/list` (`162` whitelisted ops)               | 1       |                         `54,320` bytes (~`13,580` tokens) |
| Code Mode 3-tool `tools/list` (`instances`, `search`, `execute`) | 1       |                             `3,668` bytes (~`917` tokens) |
| `tools/list` payload & token reduction                           | -       |                                      **93.25% reduction** |
| Full Swagger 2.0 -> OpenAPI 3.0 conversion + whitelist index     | 1       |                                                 `64.2 ms` |
| Cold CLI startup -> `tools/list` (STDIO)                         | 3       |             avg `230.2 ms` (`235.4`, `271.9`, `183.3 ms`) |
| MCP `search` call (STDIO + QuickJS WASM worker)                  | 3       |                 avg `50.4 ms` (`50.0`, `54.7`, `46.6 ms`) |
| MCP `execute` 4-request `Promise.all` batch (STDIO + WASM)       | 3       |                 avg `37.0 ms` (`36.9`, `38.4`, `35.7 ms`) |
| QuickJS WASM sandbox init + `search` (in-process)                | 5       | avg `15.2 ms` (`30.2`, `11.8`, `11.2`, `11.0`, `11.6 ms`) |
| Spawned CLI server RSS after Swagger init + `search` + `execute` | 1       |                                               `161.9 MiB` |

### Conventional Tool Aggregation Benchmark

The deterministic synthetic benchmark uses `162` operations across three instances with shared names and version-like schema differences. It compares registration of the complete operation set once per instance against union registration:

| Metric                                     |               Measured Result |
| ------------------------------------------ | ----------------------------: |
| Per-instance registration                  | `486` tools / `491,081` bytes |
| Union registration                         | `162` tools / `187,397` bytes |
| Payload reduction from union deduplication |                      `61.84%` |
| Union generation median                    |                    `4.757 ms` |

These figures measure metadata generation for the fixture, not model billing or a live SafeLine deployment. They are reproduced by `corepack pnpm run test:performance`; the benchmark also asserts unique names, a smaller union payload, and a generation median below `250 ms`.

### Enhancement Benchmarks (Synthetic Local Mock Fixtures, Node.js `v24.13.0`)

Measured on **macOS `darwin/arm64`** (`40` runs after `10` warmups for truncation; `30` hot requests after warmup for transport; synthetic `162`-op SafeLine-derived Swagger fixture for catalog & gzip):

| Benchmark                                                      |   Baseline / Identity |   Enhanced / Pooled |       Measured Delta |
| -------------------------------------------------------------- | --------------------: | ------------------: | -------------------: |
| IP groups truncation (`1,000 × 5` IPs)                         |   `2,413 ms` (legacy) |      P95 `2.501 ms` |   **< 20 ms target** |
| Resources truncation (`500 × 400` chars)                       |   `1,420 ms` (legacy) |      P95 `1.257 ms` |   **< 20 ms target** |
| Skynet rules truncation (`1,000` rules)                        |   `4,765 ms` (legacy) |      P95 `2.764 ms` |   **< 20 ms target** |
| Sites truncation (`200 × 1,200` chars)                         | `0.95 ms` (under cap) |      P95 `1.047 ms` |   **< 20 ms target** |
| SSH+HTTPS hot request P50 (`30` reqs)                          |  `1.788 ms` (`30` ch) | `0.365 ms` (`0` ch) | **79.58% reduction** |
| Swagger gzip wire bytes                                        |           `267,261 B` |          `12,241 B` | **95.42% reduction** |
| Sites payload gzip wire bytes                                  |           `259,716 B` |           `2,742 B` | **98.94% reduction** |
| Readonly `catalog()` vs full `schema()` (`approx_chars_div_4`) |       `34,564` tokens |      `3,654` tokens | **89.43% reduction** |
| Full `catalog()` vs full `schema()` (`approx_chars_div_4`)     |       `86,043` tokens |      `7,318` tokens | **91.50% reduction** |
