# SafeLine MCP (Unofficial) — Agent Rules

Independent third-party SafeLine WAF MCP server (`Apache-2.0`, Node 24 LTS, `pnpm@12.26.0`, ESM `NodeNext`, strict TypeScript).

## Verification Gates

Run before every commit or handoff:

- `corepack pnpm run check` (`format:check`, `lint`, `typecheck`, `knip`, `test:coverage`)
- `corepack pnpm run test:e2e`
- `corepack pnpm run build && corepack pnpm run verify:pack`

## Non-Negotiable Invariants

- **Three MCP tools only**: `instances`, `search`, `execute` over STDIO (`stdout` is reserved strictly for JSON-RPC; diagnostics go to `stderr`).
- **Default readonly, explicit full**: New operations and unknown paths/methods are denied by default in `src/security/whitelist.ts` (236 audited operations; see `docs/api-audit.md` when reviewing endpoint permissions).
- **Host-only credentials & URLs**: Inject `X-SLCE-API-TOKEN` in the host transport only, strip caller auth/override headers, pin `config.origin`, reject redirects, and block external `$ref` during Swagger conversion.
- **Sandbox isolation**: Execute model JS exclusively inside `@earendil-works/pi-codemode` QuickJS WASM worker threads (`timeoutMs: 60_000`, `memoryLimitBytes: 64 MiB`, `64 KiB` code cap, global pool max `4` via `acquireWorker()`, per-execute `50` requests / `4` concurrent, stateless across calls). Never use Node `eval`, `new Function`, or `node:vm`.
- **Supply-chain baseline**: Preserve `pnpm-workspace.yaml` (`minimumReleaseAge: 10080`, `trustPolicy: no-downgrade`, `strictDepBuilds: true`, `allowBuilds: { ssh2: false, cpu-features: false }`). Never bypass `--frozen-lockfile` or peer checks.
- **Repo hygiene**: Never commit raw private Swagger dumps, real tokens, SSH private keys, or `dist/`/`.tgz` artifacts.

## Architecture Pointers

- `docs/architecture.md` — Trust boundaries, transport/SSH tunneling, and Code Mode isolation.
- `docs/api-audit.md` — Complete 236-operation SafeLine WAF classification (`readonly` / `full` / `denied`).
