# Testing, Supply Chain & Performance Benchmarks

## Test Suites & Quality Gates

| Command                           | Scope                                                | Pass Criteria                                                                                                             |
| --------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `corepack pnpm run format:check`  | Biome 2.6.9 formatting                               | Zero diffs (`LF`, 2 spaces, width 100)                                                                                    |
| `corepack pnpm run lint`          | Biome 2.6.9 lint                                     | Zero errors/warnings                                                                                                      |
| `corepack pnpm run typecheck`     | `tsc -p tsconfig.json --noEmit`                      | Zero errors under strict TS (`skipLibCheck: false`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`) |
| `corepack pnpm run knip`          | Unused files, deps, exports                          | Zero unused exports/dependencies                                                                                          |
| `corepack pnpm run test:coverage` | All 15 unit/integration/E2E suites                   | Global `lines >= 85%`, `stmts >= 85%`, `funcs >= 85%`, `branches >= 80%`; `src/security/**/*.ts` `branches >= 95%`        |
| `corepack pnpm run test:e2e`      | Real spawned STDIO CLI + HTTP/HTTPS/SSH2             | Full `instances` / `search` / `execute` protocol flow                                                                     |
| `corepack pnpm run verify:pack`   | `pnpm pack` -> clean temp `npm install` -> STDIO MCP | Valid tarball whitelist, LF shebang, `0755` bin, `tools/list` = `["execute", "instances", "search"]`                      |

## Supply-Chain & License Verification

- **Package manager**: `pnpm@12.26.0` pinned via `packageManager` and `.node-version` (`24`).
- **Workspace policy (`pnpm-workspace.yaml`)**: `minimumReleaseAge: 10080` (7 days), `minimumReleaseAgeStrict: true`, `trustPolicy: no-downgrade`, `blockExoticSubdeps: true`, `strictDepBuilds: true`, `allowBuilds: { ssh2: false, cpu-features: false }`, `verifyStoreIntegrity: true`, `strictPeerDependencies: true`.
- **Audits**:
  - `corepack pnpm audit --prod --registry=https://registry.npmjs.org` — 0 known vulnerabilities.
  - `corepack pnpm audit signatures --registry=https://registry.npmjs.org` — 313 packages with verified registry signatures.
  - `corepack pnpm licenses list --prod --json` — 142 production package entries (`117 MIT`, `10 BSD-3-Clause`, `12 ISC`, `2 BSD-2-Clause`, `1 Unlicense`); zero copyleft dependencies.
- **SBOM**: Generated in `.github/workflows/release.yml` via `anchore/sbom-action` (`spdx-json`) alongside SHA-256 manifests (`syft`/`cdxgen` are not pre-installed in the local dev container).

## Measured Benchmarks (Local Baseline)

Measured on **macOS `darwin/arm64`**, **Node.js `v24.13.0`**, using the complete SafeLine `v9.4.7` Swagger 2.0 specification (`156` paths, `236` operations, `270` definitions -> `83 readonly` / `79 full` / `74 denied`, `162` exposed in `full` mode). Token counts are estimated via `UTF-8 JSON bytes / 4` (`approx_chars_div_4`).

| Metric                                                           | Samples |                                           Measured Result |
| ---------------------------------------------------------------- | ------- | --------------------------------------------------------: |
| Naive per-API `tools/list` (`162` whitelisted ops)               | 1       |                         `54,107` bytes (~`13,527` tokens) |
| Code Mode 3-tool `tools/list` (`instances`, `search`, `execute`) | 1       |                             `3,678` bytes (~`920` tokens) |
| `tools/list` payload & token reduction                           | -       |                                      **93.20% reduction** |
| Full Swagger 2.0 -> OpenAPI 3.0 conversion + whitelist index     | 1       |                                                 `62.8 ms` |
| Cold CLI startup -> `tools/list` (STDIO)                         | 3       |             avg `216.3 ms` (`274.8`, `188.2`, `185.9 ms`) |
| MCP `search` call (STDIO + QuickJS WASM worker)                  | 3       |                 avg `55.7 ms` (`70.1`, `48.6`, `48.3 ms`) |
| MCP `execute` 4-request `Promise.all` batch (STDIO + WASM)       | 3       |                 avg `48.6 ms` (`48.3`, `48.2`, `49.2 ms`) |
| QuickJS WASM sandbox init + `search` (in-process)                | 5       | avg `29.5 ms` (`43.7`, `27.6`, `28.5`, `25.0`, `22.9 ms`) |
| Spawned CLI server RSS after Swagger init + `search` + `execute` | 1       |                                               `165.0 MiB` |
