# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.1] - 2027-01-02

### Changed

- Code Mode highlights per-instance reads, shows how to distinguish unknown results from empty lists and supports certificate discovery in English and Chinese.
- Scripts that appear to define an uncalled arrow function can receive a correction hint. Unknown query parameters now include guidance based on the selected instance's operation.

## [1.3.0] - 2027-01-02

### Fixed

- Pass caller scripts separately from the fixed QuickJS helper bootstrap. The guest compiles each script as an independent async function body.

### Added

- Code Mode can rank authorized operations with English and Chinese terms, generate locally validated request templates and inspect per-instance read capabilities.
- Optional read helpers preserve redacted values for unfamiliar response shapes. Event paging and incremental aggregation check the instance's parameter and response contract and report partial results.

### Changed

- File logging can queue up to 1,024 short records within the 512 KiB budget to absorb bursts during segment rotation.
- Update SSH tunnels to `ssh2` 2.0.0, the QuickJS sandbox to `@earendil-works/pi-codemode` 1.11.0 and the MCP server and test client to 2.6.0. Diagnostics and feedback drafts report the updated SDK version. Refs #44, #45, #46.
- Update Biome to 2.6.12, Knip to 6.58.0 and Node.js type declarations to 24.19.5. Refs #41, #42.

## [1.2.0] - 2027-01-01

### Added

- **Offline client acceptance**: Adds a loopback-only fixture and paired task guide for checking both tool modes, resource recovery, failure inspection, opt-in drafts and Form decisions without a live instance.

- **Local GitHub issue drafts** for bugs, compatibility problems and enhancements via `feedback.draft` in Code Mode and `feedback` in conventional mode. Diagnostics are opt-in. Users review and submit the title and Markdown body manually. Refs #17.

- **Local diagnostic extraction** selects bounded startup, discovery and failure evidence from the current process and connection. Reports separate observations, gaps and hints, preserve uncertain writes and check current instance permissions without rediscovery. Refs #16.

- **Bounded Local Operation Chains**: Adds a shared validated memory/JSONL event reader, explicit-ID reconstruction and current-connection authorized list/read views. Code Mode keeps three tools with `chain.list/read`; conventional mode adds `operation_chain`. Approval, dispatch, upstream outcome, delivery, missing evidence and pagination remain separate. No new dependencies, body capture, cross-session access, telemetry, diff or replay. Refs #15.

- **Operation-bound Form Approval**: Adds `--approval=auto|required|off` and per-operation `requestApproval` in both tool modes. Confirmation applies once to the validated request and cannot expand permissions. Legacy forms and modern continuations keep the original job without replaying earlier writes. Local events distinguish approval from dispatch and execution. Refs #8.
- **Bounded Output Resources**: Large results can include session- and instance-scoped references to safe text, JSON and supported media. Read exact byte ranges with `artifact.read` in Code Mode or `artifacts_read` in conventional mode. Native MCP Resources shares the store. Resource events exclude payloads and URIs. Refs #13.
- **Unified Bounded Redaction**: Business output, schemas, errors, QuickJS host-bridge values, and protocol errors now share one redaction policy with explicit budgets. It masks registered instance secrets (including Base64, base64url, hex, JSON-escaped, single/double URL-encoded, and fully percent-encoded variants), mixed-case credential headers, cookies, bearer tokens, JWTs, PEM private keys, URL userinfo, and sensitive key/value pairs, while preserving legitimate WAF data such as attack IPs, domains, rules, statistics, and `token=rule-037` placeholder text. Structure traversal is bounded and fail-closed; getters, `toJSON`, cycles, dangerous keys, and budget exhaustion never fall back to raw data. Refs #9.
- **Correlated Runtime Events & Local Diagnostics**: Adds an SDK-independent, validated event union (`process`, `session`, `discovery`, `call`, `operation`, `http.attempt`, `output`, `host.diagnostic`, `sink.gap`) with host-generated IDs, explicit parents, per-process sequence numbers, and separate dispatch/resolution/delivery/termination facts. Default `--log=memory` keeps a bounded in-memory buffer; `--log=file` adds private, rotated, retention-bounded local JSONL; `--log=off` disables optional retention. No telemetry, exporter, remote endpoint, or new MCP tool is introduced, and OpenTelemetry stays disabled. Refs #12.
- **Local Log Safety Hardening**: The active JSONL marker is refreshed on every write so a long-running process is never mistaken for an orphan, and shutdown bounds file-system finalization (tail read, `sync`, `close`) with the same flush deadline so a stalled disk cannot block exit. Refs #12.
- **Diagnostic Fact Corrections** — A retried GET records attempts `1` and `2` in agreement with `operation.end.httpAttempts`. Each final tool result, including an error, records one `output.end`. `session.negotiated` is parented to `process.start`. The Code Mode output formatter skips model-supplied `toJSON` while sizing a value. `process.end` records `sinkState` before the final drain. The CLI warns on `stderr` if that drain fails or times out. Refs #9, #12.
- **Automatic MCP Protocol Negotiation**: Official SDK 2.5.0 STDIO serving supports legacy initialization and modern `2026-07-28` discovery/envelopes in both tool modes with unchanged CLI configuration. Independent raw protocol tests cover probe fallback, cancellation and process shutdown; exact-package checks exercise both eras. SDK diagnostics stay on controlled stderr and OpenTelemetry remains disabled. Refs #11.
- **Bounded Code Mode Runtime & Execution Facts**: Adds execute-only `runtime.sleep()` and `runtime.budget()` with monotonic deadline accounting, concurrent wait reservations, bounded host calls, and cancellation cleanup. API calls beyond four now use a per-execution FIFO queue without increasing HTTP concurrency. Every execution reports frozen partial-completion, not-dispatched, unknown, and unsettled facts; no automatic pacing, write replay, background scheduling, or dependency changes are introduced. Refs #23.
- **OpenAPI Request & Response Fidelity**: Preserves parameter descriptions, examples, defaults, serialization metadata, JSON parameter content, request media types, and response status/header/schema declarations across Swagger 2.0 and OpenAPI 3.x. Shared request serialization supports declared query, path, simple-header styles, and JSON content headers, with safe percent/Unicode encoding and deterministic rejection of unsupported forms. Refs #22.
- **SDK-Independent Execution Semantics**: Both MCP modes now report bounded source, stage, dispatch, outcome, HTTP diagnostics, and retry/replay guidance. `httpAttempts` distinguishes real transport attempts from the existing host-call `requestCount`; Code Mode retains `{ data }` and conventional tools retain `value` for successful upstream bodies. Refs #22.

### Fixed

- **Zed configuration**: Use the documented flat command, arguments and environment settings in both setup guides.
- **Code Mode parameter guidance**: The generated declarations and QuickJS binding now describe typed header values and single host-side encoding. Credential and override headers remain forbidden.
- **Long-session inspection**: Return explicitly partial recent pages and avoid full JSONL scans for retained calls. Keep validated operation templates on approval refusals and mark conflicting approval ownership as unknown on both sides.
- **Diagnostic file writes**: Batch complete JSONL lines within the existing queue and segment limits. Coalesce overload losses before shutdown and warn without logging paths or replaying work.
- **Wide Redacted Results**: Avoids allocating per-group match indices and redistributing space to fixed-size scalar fields. Large objects with colliding redacted keys retain deterministic suffixes, approval notices and truncation details under the existing output limits.
- **Output Completeness**: Depth, cycle, unsupported-value, and normalization-budget loss are explicitly marked. Resource metadata and body references are published together within output budgets. Oversized read batches return a controlled error instead of partial payloads with inconsistent cursors. Refs #13.
- **Local Session and Tool Events**: Discovery-only probes no longer create sessions, and legacy fallback records one negotiated revision. Unregistered conventional tool names are recorded as `unknown` instead of being copied into diagnostics or misreported as `instances`. Refs #9, #12.
- **Schema Redaction and Traversal Budgets**: Discovery and conventional tool metadata preserve credential-named property definitions and boolean schemas while still sanitizing example/default values. Exhausted shared redaction budgets stop sibling traversal, and colliding redacted keys use monotonic suffix counters. Delimiter-aware text scans remove unnecessary work without relaxing the existing output performance gate. Refs #9.
- **Shutdown and Termination Evidence**: Both tool modes now drain cancelled calls and discovery before the final process event and log flush. Returned sandbox errors are no longer reported as dropped output, and call events preserve host-observed budget, timeout, and cancellation classifications independently of script-controlled values. Refs #12.
- **Safe Upstream Error Propagation**: Reads non-2xx bodies within existing streaming limits, preserves HTTP status even when parsing/decompression fails, and safely exposes selected JSON/plain-text reasons, delta-seconds `Retry-After`, and allowlisted request IDs. Raw HTML, error bodies, stack traces, credentials, and unlisted headers stay outside model output; conventional metadata and Code Mode discovery results are recursively redacted, including catalog filtering. Only non-empty string/object SafeLine `err` envelopes are treated as confirmed business failures.
- **Deterministic Code Mode Error Bridge**: Uses pi-codemode's public `start()` / `deliver()` error properties for caught guest errors and deterministic sequence correlation for uncaught host failures, without trusting guest-forged execution facts. Concurrent HTTP operations still run in parallel; bridge responses are applied in deterministic call order.
- **Execution Reliability**: Unclassified write failures preserve replay uncertainty in both tool modes. Concurrent callers can cancel discovery independently; the last cancellation records one terminal event without waiting for a late response. Cancelled or released reservations cannot launch a Worker after their slot has been reassigned.

### Changed

- **Development tooling**: Updates Biome to 2.6.11 and Knip to 6.56.0. Pins both CodeQL steps to 4.39.7 and groups future updates to keep their versions aligned.

- **MCP session ownership**: Shares connection setup, approval continuation and call accounting between adapters. Approval policy types no longer depend on execution or request contracts. Tool names, permission defaults and dependencies are unchanged.
- **Code Mode Runtime**: Updates `@earendil-works/pi-codemode` to 1.8.0. Guest scripts can declare local `tools` and `console` bindings without colliding with wrapper parameters.
- **Split MCP SDK Packages**: Replaces the production v1 SDK with `@modelcontextprotocol/server@2.5.0`, uses `@modelcontextprotocol/client@2.5.0` for tests, and removes the obsolete HeadersInit shim. Code Mode schemas use Zod objects; dynamic conventional schemas and host validation remain authoritative. SDK protocol errors retain their error codes and pass through existing secret redaction. Refs #11.
- **Lossless Parameter Validation**: Unknown query/header names and scalar/array mismatches are rejected consistently in both modes. Ambiguous numeric strings, arbitrary object coercion, unsupported collection/media forms, and non-JSON values no longer silently change representation. Existing legal request forms, default-deny authorization, pinned origins, whitelists, and output budgets remain in place. See the README compatibility notes. Refs #22.
- **Response Expansion Budget**: The legacy successful response schema is selected from already-normalized response declarations instead of expanding the same schema twice. Large operations retain discovery and execution within the existing per-operation expansion limit. Refs #24.

## [1.1.1] - 2026-12-10

### Fixed

- **Unambiguous npm Tarball Publication**: Publish the verified release tarball using an absolute path so npm cannot interpret it as a GitHub repository shorthand. The independent read-only artifact job now dry-runs npm publication and compares the package name, version, and SHA-512 integrity before the OIDC publish job can run. This release includes the 1.1.0 changes, whose npm publication did not complete.

## [1.1.0] - 2026-12-10

### Added

- **Verified Artifact Round Trip**: PRs and non-publishing Release runs now upload and independently download the exact npm tarball, SPDX SBOM, and SHA-256 manifests with read-only permissions. Strict inventory/digest checks and installed-package tests in both tool modes gate publication; Gitleaks SARIF reports are also downloaded and compared byte for byte.
- **Node Compatibility Matrix**: Full verification on current Node 24 for Linux/macOS/Windows, plus Linux checks at Node 24.0.0 and current Node 26; the runtime floor and Node 24 declaration policy are preserved.
- **Optional Conventional MCP Tools (`--codemode=false`)**: Registers the union of successfully discovered, authorized operations as native JSON Schema tools with stable collision-safe names, permissive shared discovery schemas, deterministic minimal instance/parameter differences, explicit multi-instance targeting, and native MCP annotations. Execution reuses the existing whitelist, request guard, path binding, transports, timeout/cancellation, redaction, and structured output limits; Code Mode remains the default and is unchanged.
- **Legacy SafeLine API Whitelist Coverage**: Audited and added 20 historical method/path pairs (`10 readonly`, `4 full`, `6 denied`) observed only in older SafeLine Swagger documents, extending the static whitelist from `236` to `256` operations (`93 readonly`, `83 full`, `80 denied`). Each instance still exposes only the intersection of its own live Swagger document and the whitelist, so `256` is a cross-version audit total rather than a per-instance operation count; no version detection, path alias, method translation, or static Swagger bundling was introduced. The historical doubled-prefix path `POST /api/api/commercial/dashboard/token` stays `denied` and is never rewritten or called.
- **AI-Native `search` Discovery (`safeline.catalog` & `safeline.operation`)**: Derived directly from each instance's single authoritative `OpenApiIndex` alongside `safeline.schema()`, enabling lightweight keyword/category/tag/method/tier filtering, pagination, and on-demand per-operation schema inspection without extra MCP tool calls.
- **Generic O(N) Structured Budget Truncation**: Replaced allowlist-only array trimming and repeated `JSON.stringify` passes with a single-pass `SizeNode` tree + median-of-medians water-fill budget allocator enforcing dual char (`24,000` / `120,000`) and UTF-8 byte (`65,536` / `262,144`) caps, surrogate-safe string clipping, and RFC 6901 JSON Pointer `truncationInfo.cuts`.
- **Per-Instance Keep-Alive Pooling & Streaming Gzip**: Enabled isolated keep-alive pooling across direct HTTP/HTTPS and SSH-tunneled HTTP/HTTPS, shutdown cancellation for queued writes and retry backoff, and streaming `gzip`/`x-gzip`/`identity` decompression with independent 4 MiB `wireBytes` and `rawBytes` caps.
- **OpenAPI 2.0/3.0/3.1 Compatibility & Fault Isolation**: Upgraded validation to `Ajv2020` (Draft 2020-12 / OAS 3.1 `prefixItems`, `dependentSchemas`, `dependentRequired`, `unevaluatedProperties`, `$defs`, `const`, boolean schemas, and Draft-04/07 translations), added `2xx`/`2XX` response selection, `$ref` sibling conjunctions, canonical path deduplication, and per-operation error isolation with redacted `stderr` warnings.

### Fixed

- **Pinned Compiler and Dependency Maintenance**: Adopted stable TypeScript 7.0.2 with unchanged strict checks, unified nested scripts on `corepack pnpm`, paired artifact and Vitest updates, grouped related minor/patch updates, and retained independent review for core/security dependencies and compiler majors. Node declarations stay on 24.x; npm and Actions version updates have a seven-day cooldown without changing install-time supply-chain controls.
- **Bounded Async `WorkerPool` Lifecycle**: Replaced fail-fast worker admission with bounded FIFO queueing (`WorkerPool.reserve()`), `onWorkerStarted()` actual-exit tracking, pre-launch slot release on abort/failure, and real-time streaming byte charging into the 16 MiB cumulative execute budget across both successful and failing responses.

## [1.0.0] - 2026-12-08

### Added

- **Three-tool MCP STDIO Server** (`instances`, `search`, `execute`) built on `@modelcontextprotocol/sdk` `1.32.2`.
- **Code Mode Sandbox** powered by `@earendil-works/pi-codemode` (`quickjs-wasi` worker threads) with 60s timeout, 64 MiB heap cap, 64 KiB code size cap, global 4-worker pool (`acquireWorker`), per-execute 50-request / 4-concurrency / 16 MiB cumulative response caps, and structured 24k-char output truncation.
- **Multi-instance CLI & Config**: Single-instance flags (`--url`, `--name`, `--token-env`, `--permission`, `--ssh`, `--ssh-key`, `--ssh-fingerprint`, `--insecure`, `--swagger-url`) and repeatable `--instance` JSON objects validated via `commander` + `zod` (published under `@zeyrme/safeline-mcp`).
- **Transport & SSH Tunneling**: Direct HTTPS/loopback-HTTP and `ssh2.forwardOut` channel tunneling with SNI/TLS verification (including literal-IP SAN identity checks), OpenSSH `known_hosts` (including hashed `|1|...` and `@revoked` precedence), SHA256 fingerprint pinning, reachable `SSH_AUTH_SOCK` + ordered `authHandler` fallback to default private keys, streaming 4 MiB response cap, redirect rejection, and host-only `X-SLCE-API-TOKEN` injection.
- **OpenAPI Discovery & Indexing**: Startup per-instance Swagger discovery (`/swagger/doc.json`, static `/swagger/index.html` / `swagger-initializer.js` parsing, or explicit same-origin `--swagger-url`), external `$ref` blocking, Swagger 2.0 -> OpenAPI 3.0 conversion, `:param` normalization, and cycle-safe local `$ref` expansion.
- **Security Guard & 236-Operation Whitelist**: Manually audited static whitelist (`readonly`, `full`, `denied`), AJV request parameter/body validation, path traversal / double-encoding / forbidden-header blocking, and secret/field redaction.
- **CI/CD & Supply-Chain Baseline**: `pnpm@12.26.0` with 7-day `minimumReleaseAge`, `trustPolicy: no-downgrade`, `strictDepBuilds: true`, cross-platform CI (Linux/macOS/Windows), Gitleaks, CodeQL, Dependabot, and OIDC provenance release workflow.
