# SafeLine MCP (`@zeyrme/safeline-mcp`) — Agent Rules

Always use `corepack pnpm` to apply the `packageManager` pin and workspace policy. Support Node.js `>=24.0.0` with `@types/node` on 24.x.

## Runtime invariants

- Reserve `stdout` for JSON-RPC. Send bounded, redacted diagnostics to `stderr`. Keep OpenTelemetry disabled.
- Code Mode exposes only `instances`, `search` and `execute`. Run guest JavaScript exclusively in fresh QuickJS WASM workers through `@earendil-works/pi-codemode`.
- Default to `readonly`. Require explicit `full` per instance. Deny unknown operations. Route both tool modes through the selected instance's guard, approval, transport, redaction and output limits.
- Inject `X-SLCE-API-TOKEN` only in host transport. Reject caller credentials, override headers, redirects and external OpenAPI references.
- Keep local inspection passive and scoped to current authority. Preserve unknown outcomes. Read evidence for feedback only on explicit opt-in. Users review and submit drafts manually.
- Keep raw Swagger dumps, credentials and private keys out of Git and packages. Keep generated builds and archives out of Git.

## Before changing a component

Read the matching section before editing. Follow each applicable link for changes spanning components.

- [CLI configuration](docs/architecture.md#cli-configuration) and [STDIO negotiation, ownership and shutdown](docs/architecture.md#stdio-serving-and-ownership)
- [OpenAPI discovery and normalization](docs/architecture.md#openapi-discovery) and [request validation and encoding](docs/architecture.md#request-validation)
- [Endpoint permissions and field redaction](docs/api-audit.md#reviewing-an-operation) with the [whitelist](src/security/whitelist.ts)
- [Conventional adapter, schemas and instance descriptions](docs/architecture.md#conventional-tools) with the [tool builder](src/conventional/tools.ts)
- [Dispatch, Form approval, continuation and approval events](docs/architecture.md#operation-approval-8)
- [QuickJS bridge, budgets and Worker lifetime](docs/architecture.md#quickjs-workers)
- [HTTP retries, SafeLine envelopes and SSH fallback](docs/architecture.md#http-and-ssh)
- [Output selection, resource reads and expiry](docs/architecture.md#output-resources-13)
- [Shared redaction, event recording and log retention](docs/architecture.md#shared-redaction-and-local-diagnostics-9--12)
- [Event reader and operation chains](docs/architecture.md#local-event-reader-and-operation-chains-15), [diagnostic reports](docs/architecture.md#local-diagnostics-16) and [feedback drafts](docs/architecture.md#local-feedback-drafts-17)
- [Compiler, Node APIs and dependency policy](docs/testing-and-performance.md#toolchain--runtime-policy)
- [Contributing](CONTRIBUTING.md) and the relevant [gates](docs/testing-and-performance.md#test-suites--quality-gates), [benchmarks](docs/testing-and-performance.md#performance-gates), [supply chain](docs/testing-and-performance.md#supply-chain--license-verification) or [release procedure](docs/testing-and-performance.md#release-procedure)

## Verification Gates

Run all three before every commit or handoff. Report failures, skipped tests and any blocked frozen install separately.

- `corepack pnpm run check`
- `corepack pnpm run test:e2e`
- `corepack pnpm run build && corepack pnpm run verify:pack`
