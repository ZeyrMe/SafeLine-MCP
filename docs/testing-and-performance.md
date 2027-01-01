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
Artifact upload/download Actions form one group. CodeQL init and analyze form another because
they require matching versions. Pin Actions to full commit SHAs with version comments. No automatic merge is
configured.

These groups apply to version updates. Dependabot security updates remain separate and have no
cooldown; repository security-alert/update settings still control their availability. pnpm's
install-time policy applies to every resolved dependency, including security-update PRs and native
optional packages, and revalidates frozen lockfiles. A security PR does not bypass the seven-day
install policy: urgent exceptions require a deliberate policy decision, never an implicit bypass.
GitHub Actions supports `cooldown.default-days`; see the
[official options reference](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference#cooldown).

## Test Suites & Quality Gates

Start with the [local checks](../CONTRIBUTING.md#quality--security-gates). The `test`, `test:coverage`
and `test:e2e` scripts rebuild the CLI before Vitest. Coverage includes `tests/e2e`. The separate
E2E gate repeats those cases without coverage instrumentation.

Use a physical temporary path for file logging tests. On macOS, `export TMPDIR="$(realpath "$TMPDIR")"`
resolves a symlinked `/var` prefix. If timer tests fail under parallel load, record the failure and
repeat with `VITEST_MAX_WORKERS=1` to check for contention while keeping the same deadlines.

The independent raw STDIO suites exercise both tool modes without importing an MCP SDK client:
legacy revisions `2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`, and modern
`2026-07-28` discovery/envelopes. Synthetic loopback fixtures count actual HTTP requests and use
barriers for cancellation and EOF during discovery. Child environments contain synthetic tokens and
fresh temporary homes; set `TMPDIR` to choose the evidence volume. POSIX signal tests are skipped
on Windows, whose child termination API does not deliver those signals. EOF coverage runs everywhere.
The SDK-client HTTP/HTTPS/SSH E2E cases run with default legacy and explicit auto negotiation and
assert the actual revision. The pack verifier invokes both modes in both eras from the installed archive.

SDK v2's split packages are pinned at `2.6.0`. The client is development-only. Core and the OTel API
are transitive dependencies. Their presence does not enable telemetry. Strict compilation and
declaration emission no longer require the v1 HeadersInit ambient shim. The repository's frozen
install must satisfy the [workspace policy](../pnpm-workspace.yaml). A script may run with existing
dependencies after an install warning. Record that outcome separately and repeat all gates after a
successful frozen install.

`tests/server/read-helpers.test.ts` connects an MCP client to one manager with synthetic Swagger
and OpenAPI documents. It exercises legacy, current, mixed and changed capabilities under the same
reported version, raw request compatibility, redaction, approval intent, partial event pages and
shared budgets. `tests/e2e/client-fixture.e2e.test.ts` checks discovery and a single-page read via STDIO.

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
rejected operations, and monotonic sequence numbers.

`tests/e2e/diagnostics-jsonl.e2e.test.ts` spawns the built CLI with `--log=file` against a loopback
mock, drives a real Code Mode tool call, then parses the actual JSONL output. It asserts the
expected event family is present and scans the raw bytes for the configured synthetic token and
credential shapes; the request path must not appear. The default `memory` and `off` modes are
asserted to create no log directory.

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
modes with memory logging over all five STDIO revisions and repeats the modern revision with logging
off. It covers unavailable discovery, absent evidence and upstream request counts.

For real client, model and UI checks use the [offline acceptance guide](client-acceptance.md).
`tests/e2e/client-fixture.e2e.test.ts` drives the same launcher with raw STDIO, separately checking
accept, decline and unavailable Form behavior in both modes. It also checks the resource tail,
business failure, operation chain, public draft and exact final request counters. This regression
requires no external client, account, model or live SafeLine instance. Record actual client versions,
model settings, observed limits and any untested UI separately in the handoff.

### Performance gates

`check` runs `corepack pnpm run test:performance` after coverage exits. This rebuilds the CLI and
runs each benchmark against compiled output in a separate Node process without instrumentation.

- [Output](../scripts/benchmark-output.mjs) covers IP groups, resources, rules and colliding redacted
  keys. Each fixture uses 10 warmups and 40 samples. P95 must stay below 20 ms. The full-input median
  must be less than six times the quarter-input median plus 1 ms.
- [Conventional tools](../scripts/benchmark-conventional-tools.mjs) compares dynamic operation
  definitions across three instances. The union must contain one tool per operation, have unique
  names and serialize to fewer bytes than per-instance registration. After five warmups the median
  of 20 generations must stay below 250 ms. Fixed tools and protocol framing are outside this measure.

### Long-session probe

Run [the optional probe](../scripts/benchmark-long-session.mjs) separately from coverage and
other CPU-heavy work. It uses Node 24's TypeScript stripping for the independent STDIO helper;
the server under test is the built CLI. Run from the repository root with a writable home.

```sh
corepack pnpm run build
for mode in conventional codemode; do
  node scripts/benchmark-long-session.mjs file 4 "$mode"
  node scripts/benchmark-long-session.mjs file 0 "$mode"
  node scripts/benchmark-long-session.mjs memory 0 "$mode"
done
```

Each run uses a new session with one discovery, 1,200 loopback GETs and zero mutations. The
second argument is the delay in milliseconds after each tool call (one GET in conventional mode,
25 per Code Mode execution). Seven checkpoints each run four list/read pairs and a second list
page pinned across an intervening read. Two final lookups request an old call by ID and time
window. Expect partial historical evidence from healthy POSIX file logging and unavailable old
evidence from memory alone. Timings include STDIO and, in Code Mode, fresh workers; they do not
measure server CPU or assert a production latency guarantee. Broad historical reads can still
exhaust the [shared work budget](architecture.md#local-event-reader-and-operation-chains-15).

Paced file runs require complete operation counts, clean stderr and no gaps. Unpaced file runs
also accept explicit overload, but only when the warning, `degraded` state and coalesced gap
count agree with the missing sequence positions. The conventional workload crosses a segment
boundary. Unit tests separately force queue saturation, short writes and stalled finalization.

### Package verification

`corepack pnpm run verify:pack` packs the existing `dist` directory. Run `corepack pnpm run build`
first. Passing a tarball path uses that archive directly. Use the corresponding checkout because
the [verifier](../scripts/verify-pack.mjs) compares its package name and version with `package.json`
and checks the installed CLI version. It installs with npm in a temporary consumer directory with
lifecycle scripts enabled. This step may contact the registry and is independent of pnpm's frozen
repository install.

The installed CLI must open both Code Mode and conventional STDIO sessions on `2024-11-05` and
`2026-07-28`. The fixture checks the three Code Mode tools, all four fixed conventional tools and
one discovered operation. Both modes draft an `enhancement` without diagnostics and close on EOF.

### Command reference

| Command                              | Scope                                                | Pass Criteria                                                                                                                                           |
| ------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `corepack pnpm run format:check`     | Biome formatting                                     | No formatting differences under the repository configuration                                                                                            |
| `corepack pnpm run lint`             | Biome lint                                           | No errors. Review reported warnings separately.                                                                                                         |
| `corepack pnpm run typecheck`        | `tsc -p tsconfig.json --noEmit`                      | Zero errors under strict TS (`skipLibCheck: false`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`)                               |
| `corepack pnpm run knip`             | Unused files, deps, exports                          | Zero unused exports/dependencies                                                                                                                        |
| `corepack pnpm run test:coverage`    | Unit, integration, E2E and artifact-integrity suites | [Vitest thresholds](../vitest.config.ts) require 85% lines, statements and functions, 80% branches globally and 95% branches in `src/security/**/*.ts`. |
| `corepack pnpm run test:e2e`         | Real spawned STDIO CLI + HTTP/HTTPS/SSH2             | Full Code Mode flow plus conventional `--codemode=false` tool discovery and invocation                                                                  |
| `corepack pnpm run test:performance` | Compiled output and tool aggregation                 | Both [performance gates](#performance-gates) pass.                                                                                                      |
| `corepack pnpm run verify:pack`      | [Installed archive](#package-verification)           | Correct inventory, LF shebang and executable bin. STDIO checks pass and the archive digest stays unchanged.                                             |

## Release Procedure

Release builds use Node.js 24 and `corepack pnpm`. Run **Release** manually with `publish=false` and no tag to verify the current `main` commit. Manual and tag-triggered runs require a commit belonging to `main` with successful push CI. PR runs instead verify the exact PR head, explicitly set `publish=false`, and cannot enter the publish job.

Both paths build, pack once, install and test the exact tarball, generate the SPDX SBOM and SHA-256 manifests, upload the four-file `release-artifacts` archive, and download it by immutable artifact ID into an independent read-only job. That job checks the flat file inventory, regular files, exact LF checksum manifests, and SPDX JSON; it installs and tests the downloaded tarball, dry-runs npm publication, and rechecks the digests. The dry-run compares npm's reported name, version, and SHA-512 integrity with the verified archive. It uses `--force` only with `--dry-run` so verification also works for already-published versions; actual publication retains its version and integrity checks. The job has only `contents: read`, no npm registry authentication, publishing environment, OIDC permission, or release write access. Publishing depends on its success and revalidates the same artifact before publishing that exact tarball, without repacking. A dry-run validates package handling, not OIDC authorization or provenance generation.

Pass local tarballs to npm using an absolute path (as the workflow does) or an explicit `./` relative path. A bare `release-artifacts/package.tgz` can be interpreted as GitHub's `owner/repo` shorthand, even when that file exists. This follows npm's [documented package-spec behavior](https://docs.npmjs.com/cli/v11/commands/npm-publish); changing npm versions is not the fix for an ambiguous argument.

Artifact Actions use Node 24 and require Actions Runner `>=2.327.1`; current hosted runners meet this requirement. Upload retains the existing zipped format, and download uses `digest-mismatch: error`. Inner SHA-256 checks are a separate boundary from the archive digest. Missing/corrupted files, mismatched manifests, nested/extra files, path substitution, and links fail closed. Local payload directories are cleaned with `always()` steps on success, failure, or cancellation (force-terminated hosted jobs also discard their runner); workflow artifacts expire after seven days. The Gitleaks SARIF upload/download path additionally compares the report byte for byte, including when scanning finds a secret. If its immediate download fails, CI clears partial downloads and retries the same immutable artifact ID once after five seconds to allow artifact discovery to catch up with upload finalization. Both attempts enforce the archive digest; a failed retry or byte comparison still fails the job, and a scan failure remains a failure even if report verification succeeds.

To verify a downloaded release manually, run `node scripts/verify-artifacts.mjs path/to/artifact zeyrme-safeline-mcp-X.Y.Z.tgz`, then `corepack pnpm run verify:pack path/to/artifact/zeyrme-safeline-mcp-X.Y.Z.tgz`. The latter creates and removes its own clean temporary install. Verification never uploads packages to npm or creates tags/releases.

For the first npm publication, verify the downloaded checksums and use an npm account authorized for the `@zeyrme` scope with 2FA to publish the verified tarball: `npm publish ./path/to/zeyrme-safeline-mcp-1.0.0.tgz --access public`. A local bootstrap publication does not carry GitHub Actions provenance. Do not rebuild the tarball between verification and publication. Enable Private Vulnerability Reporting before publishing, as required by `SECURITY.md`.

After the package exists, configure its npm Trusted Publisher for GitHub owner `ZeyrMe`, repository `SafeLine-MCP`, workflow filename `release.yml`, and environment `npm-release`, allowing direct `npm publish`. Configure it when ready for the next release: npm requires the first successful publish from a new trusted publisher within two days. The GitHub environment should require maintainer approval and permit only release tags. No long-lived npm token is needed; npm >= 11.5.1 is required for OIDC.

For subsequent releases, update `package.json`, `PACKAGE_VERSION` in [src/version.ts](../src/version.ts),
the changelog and version assertions in the CLI, baseline and STDIO tests. When changing the MCP SDK,
also align `SDK_VERSION` with the server dependency. Diagnostics and issue drafts report these values.
Merge the reviewed change into `main` and wait for successful push CI on that commit. Create and push
the matching stable `vX.Y.Z` tag, then approve the `npm-release` deployment. Dispatch manual publishing
runs **from that release tag** with `tag=vX.Y.Z` and `publish=true`.

The publish job checks SHA-256 manifests and refuses to reuse an existing npm version unless its SHA-512 integrity matches the verified tarball. A retry can finish GitHub Release attachment upload after npm already succeeded. Use the original workflow artifacts when retrying the initial local bootstrap; a rebuilt archive is not assumed to be identical. After publication, install the exact registry version in a clean directory and verify CLI startup and the three-tool STDIO handshake. A failed published version cannot be overwritten: stop promotion and release a corrected new version; never move a release tag or silently replace package contents.

Workflow fixes merged after a release tag do not change that tag's workflow. Re-running a failed run or dispatching from the old tag still uses the old workflow. Under the current tag-only `npm-release` policy, release a new version from a commit containing the fix after its main CI passes. Recovering an unpublished older version with a newer workflow requires a dedicated recovery path that preserves the original artifacts and OIDC provenance; do not move the old tag or fall back to a local token-based publish.

## Supply-Chain & License Verification

- [package.json](../package.json) pins pnpm. [.node-version](../.node-version) selects the development Node major.
- [Workspace policy](../pnpm-workspace.yaml) defines release age, dependency trust, build permissions and integrity checks. CI uses frozen lockfiles and `corepack pnpm audit --prod --audit-level=high` on Linux with current Node 24.
- **Historical audit** at `a87db1f` on 2026-12-11. Re-run the relevant commands for the revision under review. Registry findings and dependency counts can change.
  - `corepack pnpm audit --prod --registry=https://registry.npmjs.org` — 0 known vulnerabilities.
  - `corepack pnpm audit signatures --registry=https://registry.npmjs.org` — 262 packages with verified registry signatures.
  - `corepack pnpm licenses list --prod --json` — 61 production package entries (`42 MIT`, `3 Apache-2.0`, `9 BSD-3-Clause`, `5 ISC`, `1 BSD-2-Clause`, `1 Unlicense`); zero copyleft dependencies. The MCP packages' distributed LICENSE files describe retained MIT contributions during their Apache transition; see NOTICE.
- The [release workflow](../.github/workflows/release.yml) generates the SPDX JSON SBOM via `anchore/sbom-action` alongside SHA-256 manifests.
- **CI secret scanning**: Gitleaks `8.24.3` is downloaded with a pinned SHA-256 checksum and scans the complete history reachable from the checked-out commit, including the root commit, on both pushes and pull requests. `.gitleaksignore` identifies reviewed synthetic redaction-test findings by commit, file, rule, and line. Redacted SARIF reports are retained as workflow artifacts for 7 days; detected secrets or scanner errors fail the job.
- **CodeQL**: The CI workflow uses workflow-based (advanced) setup and uploads analysis results to GitHub Code scanning with `security-events: write`. Code scanning is available for this public repository; private repositories require an eligible GitHub Code Security plan.

## Live SafeLine Read-Only Verification

The following results describe a previous manual check against one deployment. Local verification
gates use controlled fixtures. Operation counts depend on the target's live document and permission.

Verified non-destructively (`--permission readonly` and read-only `GET` queries under explicit `--permission full`) against a live SafeLine WAF instance over both direct HTTPS tunnel and `ssh2` bastion (`<user>@<bastion>:2201` -> `127.0.0.1:9443`):

- Self-signed HTTPS certificates are rejected cleanly without `--insecure` on both direct and SSH paths; per-instance `--insecure` emits `stderr` warnings and enables live Swagger discovery.
- Omitting `--permission` defaults to `readonly` (`83` operations exposed), while `--permission full` exposes `162` operations (`83 readonly + 79 full`).
- SSH host verification succeeded with both `~/.ssh/known_hosts` and explicit `--ssh-fingerprint`, and reachable `SSH_AUTH_SOCK` + ordered `authHandler` fallback authenticated cleanly via default private keys when unrelated agent keys were loaded.
- `GET /api/open/site` returned `5` live protected applications (`data.data.data` pagination), while mutations (`POST`/`PUT`/`DELETE`), `denied` routes, traversal segments, and forbidden headers were blocked locally in `readonly` mode.

## Measured Benchmarks (Local Baseline)

These historical measurements were recorded in `d855f13`. The single `tools/list` comparison used
a naive per-API baseline. Current tool definitions, SDK envelopes and serialized sizes can differ.
Use the [performance gates](#performance-gates) for current acceptance criteria.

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

These measurements from `996e3ca` predate the `requestApproval` field on generated schemas.
Run `corepack pnpm run test:performance` for the current fixture sizes and median. The measurement
covers generated metadata only.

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

## Output Resource Verification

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

The isolated performance gate also includes 2,000 colliding redacted keys, retaining the existing
P95 and linear-scaling limits. Broader comparisons must use the same runtime, source baseline,
fixtures and budgets; report media record retention together with output size and read accuracy.
The checks do not claim model billing/token savings, real assistant link following, or upstream
bandwidth reduction. Resource handling happens after the upstream response and guest projection.

PNG admission relies on a self-test of Node 24's consumed-input `inflateSync({ info: true })`
behavior. Verify it on the minimum Node version as well as the current development runtime.

## Approval Verification

Approval tests cover the common manager boundary, immutable snapshot and strict affirmative
content, bounded pending state, connection-owned SDK adapter and real STDIO application paths.
Legacy `2024-11-05` / `2025-03-26` are tested as unavailable even though the SDK's shared legacy
codec can exchange newer messages. Standard Form paths use `2025-06-18`, `2025-11-25` and modern
`2026-07-28` in both tool modes. Loopback counters distinguish pre-approval zero dispatch, one
approved operation, original-job sequential/parallel continuation and rejected replay. Native
resource readers remain unprompted. SDK clients and raw fixtures are protocol evidence, not a
human UI compatibility claim.

The modern idle interval has no active request ID to cancel. Verify finite wait/logical deadlines,
EOF cleanup and active-handler cancellation separately; assert worker exit and independent side
effect counters. Do not emulate continuation by rerunning a script. Negative controls should kill
missing-content acceptance, duplicate consume/replay, parameter substitution, missing final abort
check, error fallback and permission bypass. Keep all mutations outside the production checkout
and restore source before the final gates.

For fast-path comparisons use the same baseline/source, Node runtime and loopback fixture, at
least ten warmups and thirty hot samples per tool mode/policy. Record actual STDIO bytes, tool
schema/instructions size, HTTP counts and timing separately from human waiting. External RSS
samples describe observations, not a process ceiling. Existing output/conventional performance
thresholds remain unchanged. Supply-chain release-age acceptance and the Linux/Windows/minimum
Node CI matrix remain independent of an isolated development result.
