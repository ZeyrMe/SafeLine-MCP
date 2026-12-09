# Contributing

Thank you for your interest in **SafeLine MCP (Unofficial)**.

## Prerequisites

- **Node.js**: 24 LTS (`.node-version`)
- **pnpm**: `12.26.0` (enforced via `packageManager` and `corepack`)

## Development Setup

```bash
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm run check
```

## Quality & Security Gates

Every change must pass all checks locally before opening a PR:

```bash
corepack pnpm run check        # Biome format/lint + tsc --noEmit + knip + Vitest coverage + isolated performance gate
corepack pnpm run test:e2e     # STDIO MCP end-to-end tests
corepack pnpm run build        # Compile TypeScript to dist/
corepack pnpm run verify:pack  # Install local pnpm tarball in clean temp dir and verify bin E2E
```

### Coverage Requirements

- Global: `lines >= 85%`, `statements >= 85%`, `functions >= 85%`, `branches >= 80%`
- Security modules (`src/security/**/*.ts`): `branches >= 95%`

## Conventions

- Follow **Conventional Commits** (`feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`).
- Keep line endings `LF`, encoding `UTF-8`, and trailing newlines as configured in `.editorconfig` and `.gitattributes`.
- Do **not** commit real SafeLine API tokens, production hostnames, SSH private keys, or raw proprietary Swagger documents. Use synthetic test fixtures in `tests/`.
- Do **not** weaken `pnpm-workspace.yaml` supply-chain constraints, `tsconfig.json` strict flags, or `src/security/whitelist.ts` defaults.
