# Contributing

For bugs, compatibility issues and feature requests, include a minimal example with fictional
data, the affected versions and the expected behavior. You can [draft an issue locally](README.md#draft-a-github-issue-locally-17)
and review it before sharing. Report suspected security problems [privately](SECURITY.md#reporting-a-vulnerability).

## Prerequisites

Use current Node.js 24 LTS and Corepack. [package.json](package.json) pins pnpm and the native
TypeScript compiler. Keep the Node.js 24.0.0 runtime floor and `@types/node` on 24.x. Read the
[toolchain policy and CI matrix](docs/testing-and-performance.md#toolchain--runtime-policy)
before changing compiler versions, Node APIs or update groups.

## Development Setup

```bash
corepack enable
corepack pnpm install --frozen-lockfile
```

If the minimum release age blocks installation, keep the policy and lockfile intact. Record the
affected package and retry the frozen install when eligible. Tests run with existing dependencies
are useful development evidence. Release acceptance requires a successful frozen install and fresh
checks on the same revision. See [dependency updates](docs/testing-and-performance.md#dependency-updates).

## Preparing a change

- Base independent work on current `main`. For dependent changes, identify the prerequisite branch
  and review the diff against that branch so the PR contains only its own changes.
- Keep user-visible behavior in [English](README.md) and [简体中文](README.zh-CN.md) aligned.
  Record changes under [Unreleased](CHANGELOG.md#unreleased). Put design decisions and their
  tradeoffs in the relevant [architecture section](docs/architecture.md). For permission changes,
  follow the [operation review](docs/api-audit.md#reviewing-an-operation).
- Verify relative links, heading anchors and examples against the revision that will carry them.
  Keep branch-specific test results and release dates in the PR or local handoff.

## Quality & Security Gates

Run the local checks before opening a PR. Build immediately before checking the package.

```bash
corepack pnpm run check
corepack pnpm run test:e2e
corepack pnpm run build && corepack pnpm run verify:pack
```

`check` includes coverage and isolated performance checks. `verify:pack` installs the tarball in a
temporary npm consumer with install scripts enabled and may need registry access. See [test scopes
and pass criteria](docs/testing-and-performance.md#test-suites--quality-gates). [CI](.github/workflows/ci.yml)
also checks line endings, audits production dependencies on Linux with current Node 24, and runs
Gitleaks and CodeQL.

### Coverage Requirements

[Vitest thresholds](vitest.config.ts) apply globally and separately to security branches. Include
the coverage result and explain skipped tests when reporting verification.

## Conventions

- Follow **Conventional Commits** (`feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`).
- Use UTF-8 and a final newline. [Git attributes](.gitattributes) select LF for text and CRLF for `.bat` and `.cmd` files.
- Do **not** commit real SafeLine API tokens, production hostnames, SSH private keys, or raw proprietary Swagger documents. Use synthetic test fixtures in `tests/`.
- Do **not** weaken `pnpm-workspace.yaml` supply-chain constraints, `tsconfig.json` strict flags, or `src/security/whitelist.ts` defaults.
