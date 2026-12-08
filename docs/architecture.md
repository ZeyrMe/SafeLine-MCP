# Architecture & Trust Boundaries

**SafeLine MCP (Unofficial)** implements the Cloudflare-inspired **Code Mode** pattern (`instances`, `search`, `execute`) on Node.js 24 LTS over STDIO, connecting to one or more SafeLine WAF instances via direct HTTPS, loopback HTTP, or SSH2 `forwardOut` channel tunnels.

## High-Level Architecture

```
MCP Client (STDIO JSON-RPC)
  │
  ▼
src/cli/index.ts + src/cli/config.ts
  │  Validates CLI flags / --instance JSON via Commander + Zod
  │  Reads API tokens from configured env vars (never CLI args)
  ▼
src/server/mcp-server.ts
  │  Registers exactly 3 tools: instances, search, execute
  │  Forwards AbortSignal + enforces readonly/full annotations
  ├──► instances() ──► InstanceManager.getStatuses() (no secrets/URLs)
  ├──► search()    ──► QuickJS WASM Worker (no network, safeline.schema() only)
  └──► execute()   ──► QuickJS WASM Worker (safeline.request() bridge only)
                          │
                          ▼
               src/security/request-guard.ts + whitelist.ts
                 │  Canonical path check, traversal/header block,
                 │  236-op static whitelist + readonly/full check,
                 │  AJV parameter/body validation
                 ▼
               src/transport/http-client.ts (+ ssh-tunnel.ts / known-hosts.ts)
                 │  Pins configured origin, rejects 3xx redirects,
                 │  injects X-SLCE-API-TOKEN in host only,
                 │  streams up to 4 MiB response body
                 ▼
               SafeLine WAF Management API
```

## Trust Boundaries

1. **CLI & Environment Boundary (`src/cli/config.ts`)**
   - Tokens are resolved exclusively from `process.env[tokenEnv]` (default `SAFELINE_TOKEN`).
   - Direct `http://` is permitted only for loopback hosts (`127.0.0.0/8`, `localhost`, `::1`); remote HTTP requires an SSH tunnel.
   - URLs containing queries, fragments, or userinfo (`user:pass@`) are rejected at startup.

2. **Swagger / OpenAPI Untrusted-Input Boundary (`src/openapi/`)**
   - Discovers `/swagger/doc.json` or parses `/swagger/index.html` / `swagger-initializer.js` statically (never executes remote scripts or fetches cross-origin URLs).
   - Rejects any external `$ref` (non-`#/`) before `swagger2openapi` runs (`resolve: false`, `resolveInternal: false`).
   - Normalizes `basePath` + `:param` -> `{param}`, breaks circular `$ref`s, caps `$ref` depth at `8`, structural nesting at `32`, raw doc scan depth at `128`, per-operation expanded nodes at `4,000` (all primitive/object/array slots counted) and document nodes at `100,000`, and strips control/bidi characters from descriptions.
   - Holds documents in memory only (no disk cache across restarts).

3. **Static Whitelist & Request Guard (`src/security/`)**
   - All 236 SafeLine `v9.4.7` operations are explicitly classified as `readonly`, `full`, or `denied` in `src/security/whitelist.ts` (see [API Audit](api-audit.md)).
   - Unknown paths/methods are denied by default; auth, token, user, TOTP, license, private-key certificate, SSRF, and raw binary download endpoints are denied in all modes.
   - `validateAndPrepareRequest()` rejects full URLs, query/fragment injection in `path`, backslashes, `%2f`, `%5c`, `%00`, `%25` double encoding, raw and decoded dot-segments unconditionally, control characters, and forbidden headers (`X-SLCE-API-TOKEN`, `Authorization`, `Cookie`, `Host`, `X-HTTP-Method-Override`, etc.) before AJV validates typed path/query/body schemas (handling OpenAPI formats, `nullable`, boolean schemas, and canonical enum deduplication).

4. **QuickJS WASM Sandbox (`src/codemode/`)**
   - Model-supplied JS runs inside `@earendil-works/pi-codemode` (`quickjs-wasi` inside a Node `worker_threads` Worker), never via host `eval`, `new Function`, or `node:vm`.
   - Each call spawns a fresh stateless sandbox (`store` is never persisted) and closes it in `finally`.
   - Enforced limits: `timeoutMs = 60_000`, `memoryLimitBytes = 64 MiB`, `64 KiB` code cap, global pool max `4` workers (`acquireWorker()`), per-execute `50` host requests / `4` concurrent / terminal `16 MiB` cumulative response cap (aborts active requests and blocks subsequent calls), and structured output truncation at `24,000` chars (`120,000` hard cap).

5. **Host Transport & SSH Boundary (`src/transport/`)**
   - `X-SLCE-API-TOKEN` and configured secrets are injected solely in the host HTTP client and scrubbed (including object keys and over-depth subtrees) from upstream response payloads, sandbox outputs, logs, and errors via `src/security/redact.ts`.
   - SafeLine management endpoints commonly wrap responses in `{ data, err, msg }` (and paginated lists in `{ data: { data, total }, err, msg }`); non-empty `err` strings with HTTP `200` raise `SafeLineHttpError`, whereas `{ err: null, msg }` succeeds.
   - SSH tunnels use `ssh2.Client.forwardOut()` directly into Node `http`/`https`/`tls.connect` (passing `host` for literal IP SAN verification and `servername` for DNS SNI, preserving TLS cert verification unless per-instance `--insecure` is set), without opening local listening ports or remote shells.
   - When `--ssh-key` is omitted, `SshTunnelManager` probes `SSH_AUTH_SOCK` reachability (`isAgentSocketReachable()`) and constructs an ordered `ssh2` `authHandler` (reachable agent first, then readable `~/.ssh/id_{ed25519,ecdsa,rsa}`) so unrelated agent keys or stale sockets still fall back to default keys.
   - SSH host keys must match an explicit `--ssh-fingerprint` (`SHA256:...`) or check every entry across configured `known_hosts` files (plain, `[host]:port`, hashed `|1|...`, giving `@revoked` priority over earlier trusted entries); unknown hosts are never auto-trusted.
   - HTTP `GET` retries at most once on transient socket/connect failures; write methods (`POST`/`PUT`/`DELETE`/`PATCH`) never auto-replay.
