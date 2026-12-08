# SafeLine MCP (Unofficial)

> **Unofficial Notice**: This is an independent, third-party Model Context Protocol (MCP) server for SafeLine WAF (雷池). It is **not** affiliated with, endorsed by, or maintained by Chaitin Tech (长亭科技). Do not use official Chaitin/SafeLine logos or represent this project as an official integration.

[中文文档 (README.zh-CN.md)](README.zh-CN.md) · [Architecture](docs/architecture.md) · [API Audit (236 ops)](docs/api-audit.md) · [Security Policy](SECURITY.md)

SafeLine MCP connects AI assistants over **MCP STDIO** to any number of SafeLine WAF instances via direct HTTPS, loopback HTTP, or automatic in-process SSH tunnels. Instead of registering hundreds of bloated MCP tools, it uses the **Code Mode** model (`instances`, `search`, `execute`) backed by an isolated **QuickJS WebAssembly** sandbox (`@earendil-works/pi-codemode`).

## Key Features

- **Three Tools Only**: `instances`, `search`, and `execute`—keeping MCP `tools/list` context overhead minimal while covering the full audited SafeLine API.
- **Read-Only by Default**: Instances default to `readonly`; mutating WAF/site/policy endpoints require explicit `--permission full` per instance.
- **236-Operation Audited Whitelist**: Every operation from SafeLine WAF `v9.4.7` Swagger is manually reviewed (`readonly` / `full` / `denied`), blocking token/auth/user/TOTP/license/private-key/SSRF/binary-download endpoints in all modes ([docs/api-audit.md](docs/api-audit.md)).
- **Multi-Instance & Automatic SSH Tunneling**: Connect multiple instances concurrently via `--instance` JSON flags with built-in `ssh2.forwardOut` tunneling (no local port forwarding, no external `ssh` binary, no remote shell).
- **Strong Sandbox & Transport Isolation**: QuickJS WASM worker threads (`60s` timeout, `64 MiB` heap, `4` global workers, `50` requests / `4` concurrent per `execute`), host-only `X-SLCE-API-TOKEN` injection, strict `known_hosts` / SHA-256 fingerprint verification, and `4 MiB` streaming response caps.

## Compatibility Matrix

| Component         | Supported Baseline                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| SafeLine WAF      | Tested against `v9.4.7` Swagger 2.0 (`156` paths, `236` operations, `270` definitions); also supports OpenAPI `3.x` discovery |
| Node.js           | `>= 24.0.0` (Node 24 LTS)                                                                                                     |
| Package Manager   | `pnpm@12.26.0` (frozen lockfile + supply-chain policy); `npm` / `npx` compatible for end users                                |
| Operating Systems | Linux, macOS, Windows                                                                                                         |
| MCP Transport     | STDIO (`@modelcontextprotocol/sdk` `1.32.2`)                                                                                  |

## Installation & Usage

> **Publishing Note**: Before publishing to npm, replace the `@<owner>/safeline-mcp` placeholder in examples and `package.json` with your actual owned npm scope.

### Single Instance (Default `readonly`)

```bash
export SAFELINE_TOKEN="<your-safeline-api-token>"
npx -y @<owner>/safeline-mcp --url https://waf.example.com:9443
```

### Multi-Instance with SSH Tunnel & Mixed Permissions

```bash
export WAF_HK_TOKEN="<hk-token>"
export WAF_US_TOKEN="<us-token>"
npx -y @<owner>/safeline-mcp \
  --instance '{"name":"hk","url":"https://127.0.0.1:9443","ssh":"admin@hk.example.com","tokenEnv":"WAF_HK_TOKEN","insecure":true}' \
  --instance '{"name":"us","url":"https://waf.example.com:9443","tokenEnv":"WAF_US_TOKEN","permission":"full"}'
```

## CLI Reference

### Single-Instance Flags

| Flag                       | Default          | Description                                                                                                                                                                                  |
| -------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--url <url>`              | Required         | Absolute `http://` or `https://` SafeLine management URL (no query, fragment, or userinfo). Plain `http://` without `--ssh` is allowed only on loopback (`127.0.0.0/8`, `localhost`, `::1`). |
| `--name <name>`            | `default`        | Instance identifier (`[a-zA-Z0-9._-]{1,64}`).                                                                                                                                                |
| `--token-env <envVar>`     | `SAFELINE_TOKEN` | Environment variable name holding the `X-SLCE-API-TOKEN` value.                                                                                                                              |
| `--permission <level>`     | `readonly`       | `readonly` or `full`.                                                                                                                                                                        |
| `--ssh <user@host[:port]>` | -                | Optional SSH tunnel (`port` defaults to `22`; IPv6 requires brackets, e.g. `admin@[::1]:2222`). Target `--url` is resolved/connected from the SSH host.                                      |
| `--ssh-key <path>`         | -                | Optional private key path (supports `~`). Falls back to `SSH_AUTH_SOCK` or default `~/.ssh/id_{ed25519,ecdsa,rsa}`.                                                                          |
| `--ssh-fingerprint <fp>`   | -                | Optional OpenSSH `SHA256:...` host key fingerprint. If omitted, verifies against system `known_hosts`. Unknown hosts are always rejected.                                                    |
| `--insecure`               | `false`          | Skip TLS certificate verification **only for this instance's HTTPS requests** (prints a warning to `stderr`; does not weaken SSH host verification).                                         |
| `--swagger-url <url>`      | Auto-discover    | Optional same-origin Swagger/OpenAPI JSON path or URL override.                                                                                                                              |

### Multi-Instance Flag

- `--instance <json>` (repeatable, mutually exclusive with single-instance flags): JSON object supporting `name`, `url`, `tokenEnv`, `permission`, `ssh`, `sshKey`, `sshFingerprint`, `insecure`, and `swaggerUrl`. Unknown fields, duplicate names, and missing env tokens are rejected at startup.

## MCP Client Configuration Examples

> Note: The JSON configurations below follow each client's standard MCP `command` / `args` / `env` schema and have been verified at the protocol level via MCP STDIO E2E tests (`InMemoryTransport` + spawned binary handshake).

### Claude Code / Codex (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@<owner>/safeline-mcp",
        "--instance",
        "{\"name\":\"hk\",\"url\":\"https://127.0.0.1:9443\",\"ssh\":\"admin@hk.example.com\",\"tokenEnv\":\"WAF_HK_TOKEN\",\"insecure\":true}",
        "--instance",
        "{\"name\":\"us\",\"url\":\"https://waf.example.com:9443\",\"tokenEnv\":\"WAF_US_TOKEN\",\"permission\":\"full\"}"
      ],
      "env": {
        "WAF_HK_TOKEN": "<hk-token>",
        "WAF_US_TOKEN": "<us-token>"
      }
    }
  }
}
```

### Zed (`context_servers` in `settings.json`)

```json
{
  "context_servers": {
    "safeline": {
      "command": {
        "path": "npx",
        "args": ["-y", "@<owner>/safeline-mcp", "--url", "https://waf.example.com:9443"],
        "env": {
          "SAFELINE_TOKEN": "<token>"
        }
      }
    }
  }
}
```

### PI (`~/.pi/agent/mcp.json`)

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@<owner>/safeline-mcp",
        "--url",
        "https://waf.example.com:9443",
        "--permission",
        "readonly"
      ],
      "env": {
        "SAFELINE_TOKEN": "<token>"
      }
    }
  }
}
```

## Tools Overview

1. **`instances()`**: Returns `{ instances: [{ name, status, permission, docsStatus, availableOperations, error? }] }`. Never leaks tokens or internal host addresses.
2. **`search({ instance?, code, truncate? })`**: Runs an async JS function body inside QuickJS WASM with `await safeline.schema()` (no network access).
3. **`execute({ instance?, code, truncate? })`**: Runs an async JS function body inside QuickJS WASM with `await safeline.request({ method, path, query?, body?, headers? })`. Paths must be canonical SafeLine API paths (e.g. `/api/open/events`).

## SSH, Certificates & Troubleshooting

- **SSH Agent & Keys**: If `--ssh-key` is omitted, `safeline-mcp` checks `SSH_AUTH_SOCK` and then `~/.ssh/id_ed25519`, `~/.ssh/id_ecdsa`, and `~/.ssh/id_rsa`. Interactive passphrase prompts are intentionally disabled.
- **Host Verification (`known_hosts`)**: Supports standard `host`, `[host]:port`, comma-separated patterns, hashed `|1|...` entries, and `@revoked` markers in `~/.ssh/known_hosts` and `/etc/ssh/ssh_known_hosts`. Use `ssh-keyscan -p <port> <host>` or `--ssh-fingerprint SHA256:...` to pin a host explicitly; unknown hosts are never auto-trusted.
- **Self-Signed SafeLine Certificates**: SafeLine management UIs often use self-signed TLS certificates. Prefer pinning/trusting the CA via `NODE_EXTRA_CA_CERTS`, or pass `--insecure` only on the specific instance that needs it.
- **HTTP 200 `{ err }` Errors**: SafeLine returns HTTP `200` with a non-empty `err` field for API-level errors; `safeline-mcp` detects and reports these cleanly while treating `{ msg: "..." }` without `err` as success.

## Development & Verification

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run check        # Biome format/lint + tsc + knip + Vitest coverage
corepack pnpm run test:e2e     # STDIO & transport E2E tests
corepack pnpm run build        # Build dist/
corepack pnpm run verify:pack  # Install local tarball in clean temp dir and test STDIO MCP
```

## License & Attribution

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for third-party dependency attributions.
