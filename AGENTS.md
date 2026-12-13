# SafeLine MCP (`@zeyrme/safeline-mcp`) — Agent Rules

Always invoke pnpm via `corepack pnpm` so `pnpm@12.26.0` (from `packageManager`) enforces `pnpm-workspace.yaml` rules instead of a mismatched global binary.

Keep runtime support at Node.js `>=24.0.0` and `@types/node` on 24.x. Before compiler or dependency-policy changes, read [docs/testing-and-performance.md](docs/testing-and-performance.md#toolchain--runtime-policy); TypeScript 7's unstable API is not a replacement for the JavaScript Compiler API.

## Verification Gates

Run before every commit or handoff:

- `corepack pnpm run check`
- `corepack pnpm run test:e2e`
- `corepack pnpm run build && corepack pnpm run verify:pack`

## Core Guardrails & Non-Obvious Decisions

- **MCP STDIO protocol**: Default Code Mode exposes only `instances`, `search`, and `execute`; `--codemode=false` exposes `instances`, `artifacts_read`, `operation_chain`, `feedback`, plus the union of dynamically authorized operation tools. Keep `stdout` strictly reserved for JSON-RPC frames; emit all warnings and diagnostics to `stderr`.
- **Default `readonly`, explicit `full`**: Classify new or unknown SafeLine endpoints as denied by default; check real Swagger request/response schemas (including auth/password fields) before promoting any endpoint in `src/security/whitelist.ts`.
- **Host-only credentials & pinned origins**: Inject `X-SLCE-API-TOKEN` solely inside host transport, strip caller auth/override headers, reject redirects, and block external `$ref` values prior to OpenAPI conversion.
- **QuickJS WASM execution boundary**: Run all model-supplied JS exclusively through `@earendil-works/pi-codemode` (`CodemodeSandbox` with bounded `WorkerPool.reserve()`, `acquireWorker()`, and `onWorkerStarted()` exit tracking), keeping executions stateless and bounded rather than evaluating JS on the Node host.
- **Conventional tools reuse the host pipeline**: Generate conventional tools only from each initialized instance's authorized `OpenApiIndex`; keep aggregation in `src/conventional/tools.ts`, execute through `InstanceManager.executeOperation()`, and never bypass the whitelist, request guard, target-instance validation, redaction, output caps, or bounded concurrency.
- **Approval boundary**: Read [operation approval](docs/architecture.md#operation-approval-8) before editing manager dispatch, Form adapters, continuation or approval events. Keep validation before approval, immutable single-operation consume before dispatch, and the original bounded job across modern rounds.
- **Output resource boundary**: Keep admission after final projection and shared redaction, references atomic with their side table, and reads bound to the host-created session/instance. See [resource ownership and budgets](docs/architecture.md#output-resources-13) before editing output, readers, or lifecycle.
- **SSH agent fallback**: Keep `isAgentSocketReachable()` + ordered `authHandler` fallback in `src/transport/ssh-tunnel.ts` so active `SSH_AUTH_SOCK` environments (such as macOS `launchd` with unrelated keys or stale sockets) still fall back cleanly to default private keys.
- **Dual-era STDIO ownership**: Use official `serveStdio`; its factory may create a disposable modern probe before a legacy instance. Keep discovery and `InstanceManager` process-owned; only wire closure or process shutdown closes shared clients. Keep SDK diagnostics on controlled `stderr` and OpenTelemetry disabled.
- **Clean repository hygiene**: Keep raw proprietary Swagger dumps, real API tokens, SSH private keys, and built/packed outputs out of git commits and npm tarballs.

- **Local evidence boundary**: Before editing event readers, chain queries or scoped summaries, read [reader/chain contracts](docs/architecture.md#local-event-reader-and-operation-chains-15). Keep host-only scope, passive current authority, bounded evidence and unknown states; chain inspection must send no business HTTP.
- **Feedback privacy**. Keep `feedback.draft` and `feedback` local. Read evidence only on explicit opt-in and project fixed public categories. Never include raw diagnostic reports or submit issues automatically.

## Reference Pointers

- **Editing transport, SSH tunneling, OpenAPI normalization, SafeLine response envelopes, or QuickJS WASM sandbox** -> read [docs/architecture.md](docs/architecture.md).
- **Changing conventional tool aggregation, schema merging, instance descriptions, or the native MCP tool adapter** -> read [docs/architecture.md](docs/architecture.md) and inspect [src/conventional/tools.ts](src/conventional/tools.ts).
- **Adding, auditing, or changing SafeLine API permissions or field redaction** -> read [docs/api-audit.md](docs/api-audit.md) and inspect [src/security/whitelist.ts](src/security/whitelist.ts).
- **Running releases, updating supply-chain baselines, verification gates, or benchmarks** -> read [docs/testing-and-performance.md](docs/testing-and-performance.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
