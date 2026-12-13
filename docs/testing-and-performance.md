# Testing, Supply Chain & Performance Benchmarks

## Toolchain & Runtime Policy

Use current stable Node.js 24 LTS for development. The runtime floor remains `>=24.0.0`,
and `@types/node` stays on 24.x independently of the development runtime. Node declarations can
describe APIs added in later 24.x releases; the minimum-version CI job is the runtime check.
CI runs the full quality, E2E, build, and exact-package gates on current Node 24 on Linux,
macOS, and Windows, and on Linux with Node 24.0.0 and current Node 26. Node 26 is a forward
compatibility check; it does not change the development baseline.

The Node 24.0.0 CI job updates its bundled Corepack to `0.34.7` before installing dependencies:
the bundled `0.32.0` assumes pnpm's old JavaScript entrypoint and cannot launch pnpm 12 from a cold
cache. Corepack 0.34.7 supports both Node 24.0.0 and native pnpm; newer Corepack lines require a
later Node minor. This is a development-tool requirement, not a package runtime dependency.

TypeScript `7.0.2` is the stable native compiler selected after strict compilation with both
`6.0.3` and `7.0.2`. All strict options remain enabled, including `skipLibCheck: false`;
ES2024, NodeNext, declaration emission, and source maps remain configured. The JavaScript and
declaration outputs were identical to 5.9.3 on the migration baseline; native source maps have
minor mapping differences. The native compiler's platform packages are optional development
dependencies, selected by pnpm for the host. They do not enter the consumer package dependency
graph and need no install-script permission or release-age exception.

The repository does not consume the JavaScript TypeScript Compiler API. Knip 6 uses Oxc for
parsing and resolution; Vitest/Vite and Biome do not use the project's compiler for their analysis.
Check actual imports and call sites when adding tools: TypeScript 7's `unstable/*` APIs are not
compatible replacements for the old `typescript` API. Do not introduce a second compiler solely
to satisfy a new tool without reviewing its maintenance cost. See the official
[TypeScript 6 transition notes](https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/)
and [TypeScript 7 announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/).

### Dependency Updates

Dependabot checks npm and GitHub Actions weekly, with a seven-day version-update cooldown for
both ecosystems. Minor/patch MCP schema updates are reviewed together (`@modelcontextprotocol/*`
and Zod), Vitest and its coverage packages update together, and minor/patch Biome and Knip updates
share a group. TypeScript, pi-codemode, SSH, AJV, and OpenAPI conversion updates remain independent;
major updates are independently reviewable except for tightly coupled Vitest and artifact pairs.
Node type versions `>=25` are excluded until the supported Node baseline deliberately changes.
Artifact upload/download Actions are updated together, while other release and security Actions
remain separate, always pinned to full commit SHAs with version comments. No automatic merge is
configured.

These groups apply to version updates. Dependabot security updates remain separate and have no
cooldown; repository security-alert/update settings still control their availability. pnpm's
install-time policy applies to every resolved dependency, including security-update PRs and native
optional packages, and revalidates frozen lockfiles. A security PR does not bypass the seven-day
install policy: urgent exceptions require a deliberate policy decision, never an implicit bypass.
GitHub Actions supports `cooldown.default-days`; see the
[official options reference](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference#cooldown).

## Test Suites & Quality Gates

The `test`, `test:coverage`, and `test:e2e` scripts build the CLI before running Vitest, so the STDIO E2E tests work from a fresh checkout and exercise current build output.

The independent raw STDIO suites exercise both tool modes without importing an MCP SDK client:
legacy revisions `2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`, and modern
`2026-07-28` discovery/envelopes. Synthetic loopback fixtures count actual HTTP requests and use
barriers for cancellation and EOF during discovery. Child environments contain synthetic tokens and
fresh temporary homes; set `TMPDIR` to choose the evidence volume. POSIX signal tests are skipped
on Windows, whose child termination API does not deliver those signals. EOF coverage runs everywhere.
The SDK-client HTTP/HTTPS/SSH E2E cases run with default legacy and explicit auto negotiation and
assert the actual revision. The pack verifier invokes both modes in both eras from the installed archive.

SDK v2's split packages are pinned at `2.5.0`; the client is development-only, core and the OTel API
are transitive dependencies. Their presence does not enable telemetry. Strict compilation and
declaration emission no longer require the v1 HeadersInit ambient shim. Production installs must
still pass the unchanged release-age and other workspace policies, including frozen lockfile checks.

Redaction (#9) and runtime diagnostics (#12) are covered by focused suites plus real-path
integration. `tests/security/redact*.test.ts` exercises known-secret variants, mixed-case
credential headers, cookies, bearer tokens, JWTs, PEM blocks, URL userinfo, JSON escaping, encoded
variants, dangerous keys, cycles, getters/`toJSON`/proxies, depth, node/text/variant budgets, and
fail-closed behavior, alongside positive WAF fixtures (attack IPs, domains, rules, statistics, and
`token=rule-037` placeholder text) that must survive unchanged. `tests/observability/`
covers the strict event validator, recorder correlation/sequence behavior, the bounded memory
buffer, JSONL rotation/retention/fault isolation, and platform log-path safety with an injectable
file-system port. `tests/observability/integration.test.ts` runs the real manager and both server
adapters to prove one correlated `call` -> `operation` -> `http.attempt` chain, zero attempts for
rejected operations, and monotonic sequence numbers. `tests/observability/server-events.test.ts`
checks both tool modes against two instances, linking each operation and HTTP attempt to its
discovery ID without logging the instance name.

`tests/e2e/diagnostics-jsonl.e2e.test.ts` spawns the built CLI with `--log=file` against a loopback
mock, drives a real Code Mode tool call, then parses the actual JSONL output. It asserts the
expected event family is present and scans the raw bytes for the configured synthetic token and
credential shapes; the request path must not appear. Both modes also exercise repeated probes,
legacy fallback, and modern listing, direct calls or a resource method as the first request.
The JSONL must contain zero sessions for
probes alone, one for the selected revision, and no unregistered conventional tool name.
The default `memory` and `off` modes are asserted to create no log directory.

Operation chains (#15) have independent pure reconstruction fixtures in `tests/chains/`, covering
explicit parent attribution, overlap, approval-only evidence, absent terminals, retries, conflicts,
cycles, malformed/truncated input and scoped ownership. Reader tests exercise actual emitted JSONL,
creation-handle identity, replacement/symlink/private modes, tail corruption and retained I/O slots.
Inspector tests cover passive authority, cross-instance filtering, strict queries, cursor membership,
output bounds and zero query HTTP; delivery tests run real WASM bridge handoff/discard paths.
`tests/e2e/operation-chain.e2e.test.ts` drives both modes across all five STDIO revisions, modern
multi-round continuation, log off, partial script execution and query budgets using synthetic loopback
request/effect counts. Protocol tests establish wire behavior, not human UI or real-model usability.
Windows disk supplementation intentionally remains disabled pending an equivalent identity boundary;
POSIX-only filesystem assertions are skipped there. See [reader/chain limits](architecture.md#local-event-reader-and-operation-chains-15).

`tests/observability/diagnostics.test.ts` covers #16 with real manager and recorder paths, disabled
logging, missing prefixes, malformed records, changed permissions, cross-instance attribution,
unknown writes and bounded reports. Reader and server-event tests cover cancellation during queueing,
host-only startup and discovery scope, and attribution of failed QuickJS searches.

For #17, `tests/feedback/` exercises all three templates, explicit evidence selection, hostile
records, encoded private values and cancellation. `tests/codemode/feedback.test.ts` checks QuickJS
admission, accounting and output isolation. `tests/e2e/feedback.e2e.test.ts` exercises both tool
modes over all five STDIO revisions, including unavailable discovery and disabled logging, and
checks upstream request counts. Package verification invokes both draft adapters.

`corepack pnpm run check` also runs `test:performance` after the coverage suite exits. This builds the CLI and runs `scripts/benchmark-output.mjs` and `scripts/benchmark-conventional-tools.mjs` in separate Node processes against compiled output, without coverage instrumentation or concurrent Vitest workers. The three truncation fixtures retain the P95 `< 20 ms` gate and the linear-scaling check (four times the input must take less than six times the median plus 1 ms), using 40 samples after 10 warmups. The conventional benchmark checks union deduplication, unique stable names, lower union payload than duplicated per-instance registration, and a generation median below 250 ms. Run `corepack pnpm run test:performance` to repeat these gates independently.

File-logging fixtures create unique scratch directories beneath the host user's home and remove
them after each test. The log-path safety checks reject temporary directories and symlink
components. Pure path-resolution tests inject each platform and use its path semantics
independently of the host; actual POSIX permission-bit tests run only on POSIX hosts, since Windows
relies on profile ACLs instead.

`corepack pnpm run check` also runs `test:performance` after the coverage suite exits. This builds the CLI and runs `scripts/benchmark-output.mjs` and `scripts/benchmark-conventional-tools.mjs` in separate Node processes against compiled output, without coverage instrumentation or concurrent Vitest workers. The three truncation fixtures and the redacted-key collision fixture retain the P95 `< 20 ms` gate and the linear-scaling check (four times the input must take less than six times the median plus 1 ms), using 40 samples after 10 warmups. The conventional benchmark checks union deduplication, unique stable names, lower union payload than duplicated per-instance registration, and a generation median below 250 ms. Run `corepack pnpm run test:performance` to repeat these gates independently.

| Command                           | Scope                                                                 | Pass Criteria                                                                                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `corepack pnpm run format:check`  | Biome formatting                                                      | Zero diffs (`LF`, 2 spaces, width 100)                                                                                                                                                                  |
| `corepack pnpm run lint`          | Biome lint                                                            | Zero errors/warnings                                                                                                                                                                                    |
| `corepack pnpm run typecheck`     | `tsc -p tsconfig.json --noEmit`                                       | Zero errors under strict TS (`skipLibCheck: false`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`)                                                                               |
| `corepack pnpm run knip`          | Unused files, deps, exports                                           | Zero unused exports/dependencies                                                                                                                                                                        |
| `corepack pnpm run test:coverage` | All unit/integration/E2E and artifact-integrity suites                | Global `lines >= 85%`, `statements >= 85%`, `functions >= 85%`, `branches >= 80%`; `src/security/**/*.ts` `branches >= 95%`. Current counts and results are emitted by Vitest.                          |
| `corepack pnpm run test:e2e`      | Real spawned STDIO CLI + HTTP/HTTPS/SSH2                              | Full Code Mode flow plus conventional `--codemode=false` tool discovery and invocation                                                                                                                  |
| `corepack pnpm run verify:pack`   | Exact `pnpm pack` tarball -> clean temp consumer install -> STDIO MCP | Required/forbidden files, LF shebang, executable bin, both modes and protocol eras, QuickJS discovery and request execution, text/structured equivalence, clean EOF shutdown, unchanged archive digest. |

### Redacted keys and truncation

The collision benchmark includes both credential matching and output allocation. The matcher
folds fullwidth ASCII one UTF-16 code unit at a time. Each match starts with its key and ends
with the captured value or its closing quote. Keep those invariants when changing either pattern:
the replacement offsets refer to the original, unmodified text. Regression tests cover mixed
delimiters, adjacent matches, short secrets and non-BMP characters. Fixed-size scalars already
fit their minimum allocation; truncation tests check the retained values, key order, omitted
counts and host approval notices together.

## Release Procedure

Release builds use Node.js 24 and `corepack pnpm`. Run **Release** manually with `publish=false` and no tag to verify the current `main` commit. Manual and tag-triggered runs require a commit belonging to `main` with successful push CI. PR runs instead verify the exact PR head, explicitly set `publish=false`, and cannot enter the publish job.

Both paths build, pack once, install and test the exact tarball, generate the SPDX SBOM and SHA-256 manifests, upload the four-file `release-artifacts` archive, and download it by immutable artifact ID into an independent read-only job. That job checks the flat file inventory, regular files, exact LF checksum manifests, and SPDX JSON; it installs and tests the downloaded tarball, dry-runs npm publication, and rechecks the digests. The dry-run compares npm's reported name, version, and SHA-512 integrity with the verified archive. It uses `--force` only with `--dry-run` so verification also works for already-published versions; actual publication retains its version and integrity checks. The job has only `contents: read`, no npm registry authentication, publishing environment, OIDC permission, or release write access. Publishing depends on its success and revalidates the same artifact before publishing that exact tarball, without repacking. A dry-run validates package handling, not OIDC authorization or provenance generation.

Pass local tarballs to npm using an absolute path (as the workflow does) or an explicit `./` relative path. A bare `release-artifacts/package.tgz` can be interpreted as GitHub's `owner/repo` shorthand, even when that file exists. This follows npm's [documented package-spec behavior](https://docs.npmjs.com/cli/v11/commands/npm-publish); changing npm versions is not the fix for an ambiguous argument.

Artifact Actions use Node 24 and require Actions Runner `>=2.327.1`; current hosted runners meet this requirement. Upload retains the existing zipped format, and download uses `digest-mismatch: error`. Inner SHA-256 checks are a separate boundary from the archive digest. Missing/corrupted files, mismatched manifests, nested/extra files, path substitution, and links fail closed. Local payload directories are cleaned with `always()` steps on success, failure, or cancellation (force-terminated hosted jobs also discard their runner); workflow artifacts expire after seven days. The Gitleaks SARIF upload/download path additionally compares the report byte for byte, including when scanning finds a secret. If its immediate download fails, CI clears partial downloads and retries the same immutable artifact ID once after five seconds to allow artifact discovery to catch up with upload finalization. Both attempts enforce the archive digest; a failed retry or byte comparison still fails the job, and a scan failure remains a failure even if report verification succeeds.

To verify a downloaded release manually, run `node scripts/verify-artifacts.mjs path/to/artifact zeyrme-safeline-mcp-X.Y.Z.tgz`, then `corepack pnpm run verify:pack path/to/artifact/zeyrme-safeline-mcp-X.Y.Z.tgz`. The latter creates and removes its own clean temporary install. Verification never uploads packages to npm or creates tags/releases.

For the first npm publication, verify the downloaded checksums and use an npm account authorized for the `@zeyrme` scope with 2FA to publish the verified tarball: `npm publish ./path/to/zeyrme-safeline-mcp-1.0.0.tgz --access public`. A local bootstrap publication does not carry GitHub Actions provenance. Do not rebuild the tarball between verification and publication. Enable Private Vulnerability Reporting before publishing, as required by `SECURITY.md`.

After the package exists, configure its npm Trusted Publisher for GitHub owner `ZeyrMe`, repository `SafeLine-MCP`, workflow filename `release.yml`, and environment `npm-release`, allowing direct `npm publish`. Configure it when ready for the next release: npm requires the first successful publish from a new trusted publisher within two days. The GitHub environment should require maintainer approval and permit only release tags. No long-lived npm token is needed; npm >= 11.5.1 is required for OIDC.

For subsequent releases, update the package version and changelog, commit with Conventional Commits, push to `main`, and wait for CI to pass for that commit. Create and push the matching `vX.Y.Z` tag, then approve the `npm-release` deployment. Manual publishing runs must also be dispatched **from that release tag**, with `tag=vX.Y.Z` and `publish=true`, to satisfy the environment's tag policy. Stable versions only are supported.

The publish job checks SHA-256 manifests and refuses to reuse an existing npm version unless its SHA-512 integrity matches the verified tarball. A retry can finish GitHub Release attachment upload after npm already succeeded. Use the original workflow artifacts when retrying the initial local bootstrap; a rebuilt archive is not assumed to be identical. After publication, install the exact registry version in a clean directory and verify CLI startup and the three-tool STDIO handshake. A failed published version cannot be overwritten: stop promotion and release a corrected new version; never move a release tag or silently replace package contents.

Workflow fixes merged after a release tag do not change that tag's workflow. Re-running a failed run or dispatching from the old tag still uses the old workflow. Under the current tag-only `npm-release` policy, release a new version from a commit containing the fix after its main CI passes. Recovering an unpublished older version with a newer workflow requires a dedicated recovery path that preserves the original artifacts and OIDC provenance; do not move the old tag or fall back to a local token-based publish.

## Supply-Chain & License Verification

- **Package manager**: `pnpm@12.26.0` pinned via `packageManager` and `.node-version` (`24`).
- **Workspace policy (`pnpm-workspace.yaml`)**: `minimumReleaseAge: 10080` (7 days), `minimumReleaseAgeStrict: true`, `minimumReleaseAgeIgnoreMissingTime: false`, `trustPolicy: no-downgrade`, `trustLockfile: false`, `blockExoticSubdeps: true`, `strictDepBuilds: true`, `allowBuilds: { ssh2: false, cpu-features: false }`, `verifyStoreIntegrity: true`, `strictPeerDependencies: true`, `saveExact: true`; CI uses frozen lockfiles.
- **Audits**:
  - `corepack pnpm audit --prod --registry=https://registry.npmjs.org` — 0 known vulnerabilities.
  - `corepack pnpm audit signatures --registry=https://registry.npmjs.org` — all audited packages must have verified registry signatures.
  - `corepack pnpm licenses list --prod --json` — 61 production package entries (`42 MIT`, `3 Apache-2.0`, `9 BSD-3-Clause`, `5 ISC`, `1 BSD-2-Clause`, `1 Unlicense`); zero copyleft dependencies. The MCP packages' distributed LICENSE files describe retained MIT contributions during their Apache transition; see NOTICE.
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

### Observability Overhead (#9 / #12)

Measured on 2026-12-16 with Node.js `24.22.3`, macOS `darwin/arm64`, without coverage or
concurrent test workers. Baseline: `main` at `c8af7e592275`; candidate: PR #32 `aef6458` plus
the shutdown/termination fixes (before the subsequent text-scan optimization).
`scripts/benchmark-observability.mjs` alternates baseline and
candidate formatter order, uses 10 warmups and 40 samples, and checks serialized output and
credential suppression. It measures the existing public formatter including redaction and
truncation, rather than claiming an isolated regex cost.

| Formatter fixture       | Baseline median / P95 | Candidate median / P95 |
| ----------------------- | --------------------: | ---------------------: |
| Small WAF result        |    0.0075 / 0.0110 ms |     0.0232 / 0.0514 ms |
| 1,000 WAF rules         |    1.5193 / 1.6802 ms |     6.5855 / 7.0145 ms |
| Credential-shaped error |    0.0027 / 0.0030 ms |     0.0099 / 0.0118 ms |

This is a real CPU regression in exchange for broader bounded redaction, not a performance win.
The large fixture remains below the existing 20 ms P95 output gate on this machine. Different
machines and payloads need their own measurement; these samples do not establish production
latency or leakage coverage beyond the asserted canary.

The later `a2a2a11` CI run exposed this cost on hosted runners: the IP-group fixture reached
21.397 ms P95 on Linux and 27.999 ms on macOS, failing the unchanged 20 ms gate despite passing all
674 tests. Profiling identified repeated fullwidth folding and credential scans on strings lacking
the required separators. The follow-up keeps fullwidth matching, known-secret replacement and all
budgets, skips scans only when their delimiters are absent, and folds fullwidth characters without
rebuilding every ASCII string. On the same local Node 24.22.3/macOS arm64 setup, the isolated output
gate then measured P95 3.519 ms (IP groups), 1.420 ms (resources), and 1.992 ms (rules). These are local
post-fix samples, not evidence that the hosted CI rerun has passed.

The same script records seven core lifecycle events per simulated call, with real host ID
generation, validation and default retention limits. Memory is exercised at steady capacity.
`off` runs the same scope-building path with recording disabled. File mode uses ten calls per
batch to stay within the default 256-event queue, writes real files under a unique user-home
scratch directory, checks zero sink loss, drains and removes them. Fifty such batches include
the ten warmups. No HTTP or QuickJS work is included in these event-only timings.

| Mode                             | Host time per call: median / P95 | File drain per ten-call batch: median / P95 |
| -------------------------------- | -------------------------------: | ------------------------------------------: |
| off                              |               0.0039 / 0.0049 ms |                                           — |
| memory                           |               0.0500 / 0.0587 ms |                                           — |
| file (includes memory retention) |               0.0590 / 0.0648 ms |                         9.3857 / 13.4065 ms |

The host columns are batch-normalized costs, not individual-call tail latency. The file drain
includes queued writes, first-segment setup, sync and close; it is not a sustained throughput or
rotation benchmark. Retention limits are tested separately. No Pino/Winston/OTel runtime was
installed for comparison; [ADR 0001](adr/0001-local-diagnostics.md) distinguishes dependency
evaluation from measured project overhead. `package.json` and `pnpm-lock.yaml` are unchanged
against the baseline, so the implementation adds zero resolved runtime dependencies.

To reproduce with already-installed project dependencies and Node 24 (no baseline checkout or
dependency installation is needed):

```sh
corepack pnpm run build
baseline_dir=$(mktemp -d)
trap 'rm -rf "$baseline_dir"' EXIT
git archive c8af7e592275 src tsconfig.json tsconfig.build.json package.json | tar -x -C "$baseline_dir"
ln -s "$PWD/node_modules" "$baseline_dir/node_modules"
corepack pnpm exec tsc -p "$baseline_dir/tsconfig.build.json"
node scripts/benchmark-observability.mjs "$baseline_dir/dist"
```

Omit the argument to measure the current build's formatter and event modes alone. This is an
opt-in diagnostic benchmark, not a new timing gate. Record the baseline commit and candidate
revision beside results when repeating it.

### Historical SafeLine v9.4.7 Baseline

These measurements predate SDK v2 and session resources. In particular, `tools/list` sizes are
historical observations, not the size of the current tool descriptions or schemas.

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

Runtime regression tests cover real host-timer sampling, strict wait inputs and concurrent reservations, zero-wait and host-call floods, four-slot FIFO request execution, cancellation during waits and queued HTTP, late-result freezing, multi-batch Worker exit, 429 feedback without automatic pacing, and a locally observed write disconnect whose side effect remains unknown rather than being replayed. Timing-sensitive cancellation tests use startup barriers; wall-clock tests use tolerances. All network fixtures bind to loopback and use synthetic data and side-effect counters.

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

### Output Resource Verification

`tests/resources-store.test.ts`, `tests/resources-detect.test.ts`,
`tests/output-resources.test.ts`, and `tests/e2e/output-resources.test.ts` cover the shared
store, decoded-data safety, atomic output selection and real STDIO readers. The protocol suite
covers both tool modes with all four legacy revisions and modern `2026-07-28`. Native resource
links are gated at `2025-06-18`; earlier clients retain the independent text/structured fallback.
`resources/read` does not invent a range extension: whole reads above 1,024 bytes return an
explicit fallback error. EOF, one-byte Base64 chunks, Unicode reassembly, unknown references,
foreign sessions/instances, expiry, cancellation and probe disposal have targeted regressions.
Code Mode batches whose final read projection cannot fit return a controlled error rather than
partially formatted payload/cursor objects. One Code Mode-only batch test is deliberately skipped
in conventional mode; both modes run the encoded-secret rejection case.

#### Preview and retrieval costs

The optional benchmark compares `main` at `13452f8` with the resource-enabled formatter in #33
on Node.js 24.22.3, macOS arm64. Both receive the same single fixture credential for redaction.
The script alternates the order, discards 10 warmups, measures 30 samples per fixture and verifies
byte cursors, text/structured equivalence and full reconstruction using a fresh store per result.
The normal frozen install passed with the seven-day release-age policy.

| Generated fixture       | Preview bytes: baseline → #33 | Format P95 (ms): baseline → #33 | Store bytes | Full read: chunks / JSON bytes / P95 (ms) |
| ----------------------- | ----------------------------: | ------------------------------: | ----------: | ----------------------------------------: |
| 18 sites with PNG icons |                23,998 → 3,998 |                   1.568 → 7.393 |     112,536 |                     108 / 147,672 / 0.095 |
| 5,000 IPs               |               24,000 → 23,997 |                  15.265 → 2.785 |      66,265 |                      64 / 100,701 / 0.046 |
| 347 routes              |               23,997 → 23,897 |                   6.089 → 1.726 |      81,430 |                      79 / 124,141 / 0.085 |
| 1,000 rules             |               23,999 → 23,996 |                  14.794 → 4.119 |     286,915 |                     280 / 441,914 / 0.121 |
| 800 orders              |               23,974 → 23,996 |                  11.658 → 2.124 |     148,915 |                     145 / 228,529 / 0.054 |

The site preview retains 18 records instead of 4 (roughly 1,000 vs 6,000 tokens using
`ceil(UTF-8 bytes / 4)`). Preview bytes count `output.text`, not a tokenizer, bill, duplicated
structured content or the entire JSON-RPC frame. Non-media snapshots mainly improve recovery:
the preview can be slightly larger and metadata takes space away from rows. Reading everything
costs extra context. The last column totals independently serialized chunk JSON and times only
the sum of direct `session.read` calls per reconstruction, excluding serialization, MCP, Worker
and HTTP overhead. This processing occurs after the response; upstream bandwidth does not change.

The baseline has no store. Store bytes include the retained payload and 1,024 bytes of logical
metadata per entry. In separate processes formatting all five fixtures 40 times without reads,
median peak RSS across three runs was 208.8 MiB (baseline) and 120.4 MiB (#33). The new formatter
prepares credential variants once per output instead of once per key or string. The table measures
this optimization together with resource handling, not the cost of storage alone. PNG validation
adds CPU work. RSS includes Node, fixtures, allocation and GC effects; the 32 MiB store quota is
not a process memory limit. These measurements do not change the isolated performance gates.

Reproduce from a checkout with the baseline commit and installed project dependencies:

```sh
corepack pnpm run build
baseline_dir=$(mktemp -d)
trap 'rm -rf "$baseline_dir"' EXIT
git archive 13452f8 src tsconfig.json tsconfig.build.json package.json | tar -x -C "$baseline_dir"
ln -s "$PWD/node_modules" "$baseline_dir/node_modules"
corepack pnpm exec tsc -p "$baseline_dir/tsconfig.build.json"
node scripts/benchmark-output-resources.mjs "$baseline_dir/dist"
for mode in baseline resources baseline resources baseline resources; do
  node scripts/benchmark-output-resources.mjs "$baseline_dir/dist" "$mode"
done
```

#### Processing choices

- **Project first.** In a separate QuickJS check with one mock request per run, `JSON.parse` of
  800 orders returned a truncated 23,999-byte preview. Indexing prior prices with `Map` and
  filtering by changed price returned the eight expected IDs in 342 bytes without truncation.
  QuickJS already provides JSON traversal, `filter`, `map`, `atob` and `btoa`. The caller chooses
  the comparison key and meaning of a change; no dedicated diff or query tool was needed.
- **Decode without rendering.** File signatures alone cannot validate CRCs, complete zlib input
  consumption or reconstructed pixels. Node's `inflateSync({ info: true })` behavior is self-tested
  before PNG admission. HTML and XML stay inert; no browser, document parser, network fetcher or
  native image dependency was added. This is a scope decision, not a speed comparison with other
  libraries. The package manifest, license inventory and lockfile are unchanged from the baseline.
- **Refuse rather than spill.** A full store refuses new entries instead of evicting a live link
  or writing data to disk. This avoids file permission and crash-cleanup requirements. Clients
  must handle partial recovery and expiry; a link is not durable storage.

## Approval Verification

Run `corepack pnpm run build` before the STDIO fixtures. For focused coverage, run
`corepack pnpm exec vitest run tests/approval tests/server/approval-adapter.test.ts tests/server/conventional-server.test.ts tests/e2e/approval-adapter.e2e.test.ts tests/e2e/operation-confirmation.e2e.test.ts`.

The service and manager tests check validation before approval, immutable snapshots, exact
affirmative content, single use and bounded capacity. The adapter tests check cancellation before
start, expiry after an approved write, and shutdown while a job is held between modern rounds.
The original job must resume without a second start. A logical timeout after dispatch cannot
promise that replay is safe.

Both tool modes treat `2024-11-05` and `2025-03-26` as unavailable and exercise standard Form
paths for `2025-06-18`, `2025-11-25` and `2026-07-28`. Loopback counters distinguish refusal
before dispatch from cancellation after a write reached the server. JSONL assertions check that
each logical call ends once, no intermediate or abandoned result claims delivery, and `process.end`
comes last. Native resource reads remain unprompted. These fixtures test the protocol, not whether
a particular client displays a human confirmation dialog.
