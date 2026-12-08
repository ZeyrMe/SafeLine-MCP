# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-08

### Added

- **Three-tool MCP STDIO Server** (`instances`, `search`, `execute`) built on `@modelcontextprotocol/sdk` `1.32.2`.
- **Code Mode Sandbox** powered by `@earendil-works/pi-codemode` (`quickjs-wasi` worker threads) with 60s timeout, 64 MiB heap cap, 64 KiB code size cap, global 4-worker pool (`acquireWorker`), per-execute 50-request / 4-concurrency / 16 MiB cumulative response caps, and structured 24k-char output truncation.
- **Multi-instance CLI & Config**: Single-instance flags (`--url`, `--name`, `--token-env`, `--permission`, `--ssh`, `--ssh-key`, `--ssh-fingerprint`, `--insecure`, `--swagger-url`) and repeatable `--instance` JSON objects validated via `commander` + `zod` (published under `@zeyrme/safeline-mcp`).
- **Transport & SSH Tunneling**: Direct HTTPS/loopback-HTTP and `ssh2.forwardOut` channel tunneling with SNI/TLS verification (including literal-IP SAN identity checks), OpenSSH `known_hosts` (including hashed `|1|...` and `@revoked` precedence), SHA256 fingerprint pinning, reachable `SSH_AUTH_SOCK` + ordered `authHandler` fallback to default private keys, streaming 4 MiB response cap, redirect rejection, and host-only `X-SLCE-API-TOKEN` injection.
- **OpenAPI Discovery & Indexing**: Startup per-instance Swagger discovery (`/swagger/doc.json`, static `/swagger/index.html` / `swagger-initializer.js` parsing, or explicit same-origin `--swagger-url`), external `$ref` blocking, Swagger 2.0 -> OpenAPI 3.0 conversion, `:param` normalization, and cycle-safe local `$ref` expansion.
- **Security Guard & 236-Operation Whitelist**: Manually audited static whitelist (`readonly`, `full`, `denied`), AJV request parameter/body validation, path traversal / double-encoding / forbidden-header blocking, and secret/field redaction.
- **CI/CD & Supply-Chain Baseline**: `pnpm@12.26.0` with 7-day `minimumReleaseAge`, `trustPolicy: no-downgrade`, `strictDepBuilds: true`, cross-platform CI (Linux/macOS/Windows), Gitleaks, CodeQL, Dependabot, and OIDC provenance release workflow.
