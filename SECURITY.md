# Security Policy

## Project Scope & Affiliation

**SafeLine MCP (Unofficial)** is an independent, third-party Model Context Protocol (MCP) integration for SafeLine WAF. It is **not** affiliated with, endorsed by, or maintained by Chaitin Tech (长亭科技).

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately rather than opening a public GitHub issue:

- **Pre-publish prerequisite**: Before publishing this repository or package publicly, maintainers **must** enable **GitHub Private Vulnerability Reporting** in the repository's _Security_ settings (`Settings -> Security -> Code security and analysis -> Private vulnerability reporting`).
- Once enabled on the public GitHub repository, submit reports via the repository's **Security -> Advisories -> Report a vulnerability** workflow.

Please include:

1. Affected component (`cli`, `transport`, `openapi`, `security`, `codemode`, `instances`, or `server`)
2. Reproduction steps or proof of concept (without real production tokens or private keys)
3. Potential impact (e.g. credential exposure, SSRF, sandbox escape, whitelist bypass)

## Security Model Summary

- **Default readonly**: Write operations require explicit `--permission full` per instance.
- **Static 256-operation whitelist**: Unknown endpoints and auth/token/user/TOTP/license/private-key operations are denied in both `readonly` and `full` modes. `256` is the cross-version audit total; each instance exposes only the intersection of its own live Swagger document and this list.
- **Host-only secrets**: `X-SLCE-API-TOKEN` is read from the configured environment variable and injected solely by the host HTTP client; model code in the QuickJS-WASI sandbox never sees tokens, environment variables, filesystem, or generic `fetch`.
- **Strict transport**: Direct HTTP is restricted to loopback hosts (`127.0.0.0/8`, `localhost`, `::1`); remote targets require HTTPS (with TLS verification enabled by default) or an SSH tunnel verified via OpenSSH SHA256 fingerprint or `known_hosts` (never trusting unknown hosts).
- **Supply-chain controls**: `pnpm@12.26.0` enforces a 7-day `minimumReleaseAge`, `trustPolicy: no-downgrade`, `strictDepBuilds: true`, and `allowBuilds: false` for optional native `ssh2` / `cpu-features` scripts.
