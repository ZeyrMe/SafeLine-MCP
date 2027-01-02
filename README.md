# SafeLine MCP (Unofficial)

[![npm version](https://img.shields.io/npm/v/%40zeyrme%2Fsafeline-mcp?color=cb3837)](https://www.npmjs.com/package/@zeyrme/safeline-mcp)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24_LTS-339933?logo=node.js&logoColor=white)](.node-version)
[![CI](https://github.com/ZeyrMe/SafeLine-MCP/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeyrMe/SafeLine-MCP/actions/workflows/ci.yml)
[![MCP: 3 Tools (Code Mode)](https://img.shields.io/badge/MCP-3_Tools_(Code_Mode)-6e56cf)](docs/architecture.md)
[![Default: readonly](https://img.shields.io/badge/Default-readonly_(256_ops_audited)-0e8a16)](docs/api-audit.md)

[简体中文 (README.zh-CN.md)](README.zh-CN.md) · [Architecture](docs/architecture.md) · [API Audit (256 ops)](docs/api-audit.md) · [Benchmarks](docs/testing-and-performance.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

> **Unofficial Notice**: Independent, third-party Model Context Protocol (MCP) server for SafeLine WAF (雷池). **Not** affiliated with, endorsed by, or maintained by Chaitin Tech (长亭科技). Do not use official Chaitin/SafeLine trademarks or logos.

**SafeLine MCP** connects AI coding assistants over **MCP STDIO** to one or more SafeLine WAF instances via direct HTTPS, loopback HTTP, or automatic in-process SSH tunnels. It uses **Code Mode** by default with only **three tools (`instances`, `search`, `execute`)** powered by an isolated **QuickJS WebAssembly** sandbox (`@earendil-works/pi-codemode`). Pass `--codemode=false` to expose authorized operations as conventional MCP tools instead.

Both tool modes use the official MCP SDK STDIO serving entry to automatically serve legacy
`initialize` clients (`2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`) and modern
`2026-07-28` clients using discovery and per-request envelopes. Existing command and CLI
configuration stays the same. Protocol tests cover raw clients and the SDK client; they do not
establish compatibility with every assistant application. OpenTelemetry is disabled, and SDK
diagnostics use controlled stderr output. [Local diagnostics](#local-diagnostics) default to a
bounded memory buffer. Only `--log=file` writes diagnostic files.

This README describes the source in this checkout. For `npx` installations, check the installed
version against the [changelog](CHANGELOG.md). Features under [Unreleased](CHANGELOG.md#unreleased)
require a build containing those changes.

## Why Code Mode?

Code Mode keeps `tools/list` at three tools regardless of the number of authorized operations. Use API filters first, then select or aggregate fields inside the stateless QuickJS WASM worker. If you need the full result later, both tool modes can retain large values as [session resources](#bounded-output-resources). In a [local benchmark](docs/testing-and-performance.md#output-resource-verification), replacing inline PNGs with references kept all 18 sites in a 3,998-byte preview instead of 4 sites in 23,998 bytes. This saves context, not upstream bandwidth.

```text
MCP Client (STDIO JSON-RPC)
  └─▶ instances / search / execute
        ├─ QuickJS WASM Worker (no network, no Node APIs, stateless)
        └─ Host RequestGuard + Secret Redaction + 256-Op Whitelist
             └─ Host HTTP(S) / ssh2.forwardOut + X-SLCE-API-TOKEN ─▶ SafeLine WAF
```

## Key Capabilities

- **Code Mode by Default**: `instances`, `search`, and `execute` over STDIO (`stdout` strictly JSON-RPC).
- **Optional conventional tools**. `--codemode=false` registers one native JSON Schema tool per authorized operation across instances, along with `instances`, `artifacts_read`, `operation_chain` and `feedback`.
- **Read-Only by Default**: Every instance defaults to `readonly`; mutating operations require explicit `--permission full`.
- **256-Operation Audited Whitelist**: `93 readonly`, `83 full`, `80 denied` ([docs/api-audit.md](docs/api-audit.md)). Auth, tokens, users, TOTP, licenses, private-key certificates, SSRF, and raw binary downloads are blocked in all modes.
- **Cross-Version Compatibility**: `256` is the cumulative audit total across SafeLine versions (`236` from `v9.4.7` plus `20` historical operations). An instance only exposes the intersection of its own live Swagger document and the whitelist, so a `v9.4.7` instance still exposes at most `162` operations. No version detection, path aliases, or method translation is involved.
- **Multi-Instance & In-Process SSH Tunneling**: Mix direct and SSH-tunneled instances via `--instance`, using `ssh2.forwardOut` without local port listeners, external `ssh` binaries, or remote shells.
- **Defense-in-Depth Isolation**: QuickJS WASM resource caps, host-only `X-SLCE-API-TOKEN` injection, redirect rejection, AJV schema validation, `known_hosts` / SHA-256 host pinning, and automatic secret/log redaction.

---

## Quick Start

Export a SafeLine API token (use a **readonly** token to start):

```bash
export SAFELINE_TOKEN="<your-safeline-api-token>"
```

### Claude Code CLI

```bash
claude mcp add safeline \
  -e SAFELINE_TOKEN="<your-safeline-api-token>" \
  -- npx -y @zeyrme/safeline-mcp --url https://waf.example.com:9443
```

### Clients using `mcpServers` JSON

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": ["-y", "@zeyrme/safeline-mcp", "--url", "https://waf.example.com:9443"],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

### Zed (`context_servers` in `settings.json`) & PI (`~/.pi/agent/mcp.json`)

<details>
<summary>Show Zed &amp; PI configurations</summary>

**Zed (`settings.json`)**

```json
{
  "context_servers": {
    "safeline": {
      "command": "npx",
      "args": ["-y", "@zeyrme/safeline-mcp", "--url", "https://waf.example.com:9443"],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

**PI (`~/.pi/agent/mcp.json`)**

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@zeyrme/safeline-mcp",
        "--url",
        "https://waf.example.com:9443",
        "--permission",
        "readonly"
      ],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

</details>

### Multi-Instance with SSH Bastion & Mixed Permissions

<details>
<summary>Show multi-instance + SSH tunnel configuration</summary>

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@zeyrme/safeline-mcp",
        "--instance",
        "{\"name\":\"hk\",\"url\":\"https://127.0.0.1:9443\",\"ssh\":\"root@bastion.example.com:2201\",\"tokenEnv\":\"WAF_HK_TOKEN\",\"insecure\":true}",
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

</details>

### Run Directly from Local Source (Pre-Publish / Development)

<details>
<summary>Build once and point your MCP client to <code>dist/cli/index.js</code></summary>

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run build
```

```json
{
  "mcpServers": {
    "safeline": {
      "command": "node",
      "args": [
        "/abs/path/to/SafeLine-MCP/dist/cli/index.js",
        "--url",
        "https://waf.example.com:9443"
      ],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

</details>

---

## Example Prompts & Code Mode in Action

Once connected, you can ask your assistant:

- _"Check which SafeLine instances are ready and inspect their permission level."_ → calls `instances()`
- _"List protected sites with request/deny counts, without returning icon blobs."_ → checks `sites.list` support and projects fields in `execute()`
- _"Find the 20 latest attack events and group them by rule or source IP."_ → paginates `/api/open/events` in `execute()`
- _"Try creating a site on the readonly instance."_ → the local guard rejects the operation with `error.kind` set to `permission_denied` before dispatch.

Pass the JavaScript body directly to `execute`. This example checks the selected instance and reads the site list once when it can run without parameters. It counts the rows received separately from the reported total and omits large icons.

```js
const cap = (await safeline.capabilities())["sites.list"];
if (!cap.available || cap.required.length) return cap;
const result = await safeline.sites.list();
if (result.kind !== "collection") return { kind: result.kind };
return {
  total: result.total,
  received: result.items.length,
  sites: result.items.map((s) => ({
    id: s.id,
    title: s.title,
    domains: s.server_names,
    enabled: s.is_enabled,
    requests: s.req_value,
    blocked: s.denied_value,
  })),
};
```

---

## Tools

| Tool        | Inputs                           | Behavior                                                                                                                                                         |
| ----------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instances` | _(none)_                         | Both modes return `{ instances: [{ name, status, permission, docsStatus, availableOperations, error? }] }` in `structuredContent`.                               |
| `search`    | `{ instance?, code, truncate? }` | Use `safeline.find()` and `safeline.example()` for discovery or `catalog()`, `operation()` and `schema()` on the same namespace for the authorized API contract. |
| `execute`   | `{ instance?, code, truncate? }` | Use named reads such as `safeline.sites.list()`, `safeline.query()` for readonly GETs or `safeline.request()` for raw API calls.                                 |

Both tools run an async function body in QuickJS. Write `return await safeline.capabilities();` directly. A bare `async () => { ... }` defines a function without calling it. If a script appears to do this and produces no output or API requests, `hints` may include `UNINVOKED_FUNCTION` and a corrected example.

With multiple instances, pass `instance` on `search` and `execute`. Inside `execute` you can also
[read stored output](#bounded-output-resources), [inspect a chain](#operation-chain-inspection-15)
or [draft an issue](#draft-a-github-issue-locally-17). These helpers make no SafeLine API requests.

Within `execute`, `await runtime.sleep(ms)` provides a cancellable host-controlled wait for bounded sampling, and `await runtime.budget()` returns a read-only snapshot of remaining execution time, API requests, response bytes, waits, request slots, and host calls. Sleeps accept integer `0`–`30000` ms, with at most `100` waits and `15000` ms of wait budget per execution. The existing `50` API requests, `60s` timeout, and `16 MiB` cumulative response limits remain unchanged. Up to four requests hold HTTP slots; additional admitted requests use a bounded per-execution FIFO queue. Host calls are capped at `256` total and `64` pending. No Node timers, background work, cross-call scheduling, automatic pacing, or write replay are exposed.

Conventional mode provides `instances`, `artifacts_read`, `operation_chain`, `feedback` and one tool per successfully discovered, authorized operation across instances. Operation arguments are `{ instance?, path?, query?, headers?, body?, requestApproval?, truncate? }`. The `path`, `query` and `headers` objects use declared parameter names as keys.

---

### Discover and read across SafeLine versions

In `search`, `find` ranks the visible catalog using local English and Chinese terms. It accepts the same filters as `catalog` and returns up to 10 matches by default. `example` builds a request from that instance's parameters. Check `missing` for required inputs and `validated` for the local request check. Generating an example sends no business request.

```js
const matches = await safeline.find({ query: "attack events", method: "GET" });
const first = matches.operations[0];
return first ? await safeline.example(first.method, first.path) : null;
```

In `search` or `execute`, `await safeline.capabilities()` reports availability, required parameters and pagination for each named read on the selected instance. In `execute`, call `safeline.sites.list(query)`, `safeline.sites.get({ id: 7 })`, `safeline.events.list(query)`, `safeline.rules.list(query)`, `safeline.system.arch()`, `safeline.statistics.attackBasic(query)` or `safeline.statistics.attackAdvanced(query)`. Basic and advanced statistics address separate endpoints. Supply the query fields required by your instance.

These helpers and `safeline.query({ method: "GET", path: "/api/open/site" })` expose recognized collections as `items` with optional `total`, `metadata` and `envelope`. Other shapes retain their redacted `value`. Use `safeline.request()` for the original `{ data }` result or when a helper is unavailable.

Only `kind: "collection"` identifies a list. For a raw HTTP body `{ data: { nodes, total } }`, the list is at `res.data.data.nodes`. A missing field or `kind: "unrecognized"` leaves the count unknown. Check the selected operation's filters and time units before reporting zero events. An integer `start` or `end` alone cannot distinguish seconds from milliseconds. If the unit is unclear, report the time window as unverified.

```js
const events = (await safeline.capabilities())["events.list"];
if (!events.pagination) return events;
const result = await safeline.paginate({ method: "GET", path: events.path, maxPages: 5 });
return { received: result.items.length, complete: result.complete, reason: result.stopReason };
```

Automatic paging requires a verified one-based event list with `page`, `page_size`, `data.nodes` and `data.total`. The default page size is 20 or a smaller declared maximum. Set `pageSize` and `maxPages` (1–50, default 5) separately from `query`. Each page uses the shared execution budget. For incremental aggregation, use `for await (const part of safeline.pages(options))`. Inspect the terminal `complete` and `stopReason`. The first request can throw. Later errors, repeated pages, unexpected data and limits can produce partial results. Completion tracks the reported total while live events can change during a read.

## Conventional Tool Mode

Use conventional tools when an MCP client or model cannot reliably write Code Mode JavaScript:

```bash
npx -y @zeyrme/safeline-mcp --url https://waf.example.com:9443 --codemode=false
```

`--codemode=true` and no flag both keep the default Code Mode interface. Invalid values fail at startup; the mode is fixed for the process and is never selected from the model or client name.

Conventional mode:

- Exposes only operations discovered from each instance's OpenAPI document and allowed by the existing audited whitelist and per-instance `readonly` / `full` permission.
- Registers the union of operations once. If instances share `GET /api/open/site`, there is one tool, not one tool per instance.
- Requires an explicit `instance` for every operation tool when multiple instances are configured, even if only one instance supports that operation. Calls never fall back to, or retry across, another instance.
- Merges schemas permissively for discovery: properties are unioned, shared required fields are the intersection, and compatible enums/types/ranges are widened. The selected instance's original schema remains authoritative for final validation.
- Adds only necessary availability and parameter differences, chosen by shorter UTF-8 description. Initialization failures remain unknown rather than being reported as unsupported.
- Reuses the same request guard, path encoding, whitelist, transport, timeout, cancellation, redaction, and output truncation as Code Mode. Conventional calls are bounded to four concurrent executions with a bounded queue.

Shared schemas can accept arguments that only some instances support, so a call can still fail with an actionable instance-specific validation error. Correct the argument using the error and retry explicitly. Conventional mode may also consume more context than Code Mode because each operation's metadata appears in `tools/list`.

### Request & Result Semantics

- Pass `query` and `headers` as typed values in both modes. For instance, **only if declared** as an integer array and a JSON object respectively, use `query: { ids: [1, 2] }, headers: { "X-Options": { enabled: true } }`. The host validates and encodes them once. Do not pre-encode, `JSON.stringify` the object or supply credentials or override headers.
- Code Mode preserves `safeline.request()` success as `{ data: <upstream body> }`; conventional tools preserve it as `value`. Empty arrays, `null`, zero, `false`, `201`, `204`, and `206` remain successful results rather than inferred business failures.
- `requestCount` counts admitted raw requests and helper reads in Code Mode, including each page. A successful conventional API operation reports `1`. Local tools such as `feedback` omit the field. `httpAttempts` counts actual HTTP attempts, including retries. Local validation and permission rejections dispatch no business request. Only eligible GET requests can retry automatically, on the same instance with the same permissions.
- Failures expose bounded `source`, `stage`, `dispatch` (`not-dispatched`, `dispatched`, or `unknown`), `outcome`, and `retry` facts, plus HTTP status and selected upstream diagnostics when observed. `outcome: "unknown"` does not prove a write failed or was rolled back; `retry.replay: "unsafe"` means do not blindly repeat it. Retry guidance never performs another request by itself.
- A caught Code Mode request error exposes sanitized `error.detail`. Uncaught host errors retain the same facts at the MCP boundary; errors deliberately created or modified by a script remain untrusted script errors. Raw error bodies, HTML, stack traces, caller URLs, credentials, and unlisted response headers are not forwarded.
- Every Code Mode execution includes a frozen `executionSummary`: `requested = succeeded + failed + unknown + unsettled`, and `notDispatched = requested - dispatched - unknownDispatch`. Wait counts/accounting and an optional `termination` describe budget, timeout, cancellation, and host failures. These facts do not infer unexecuted future loop iterations, confirmed business side effects, or safe replay. `runtime.budget()` is an observation, not a reservation or a guarantee of upstream success. For a `429`, inspect its `retry.afterSeconds` and explicitly choose a bounded wait or stop; no request is automatically resubmitted.
- Supported query serialization: OpenAPI form with repeated or CSV values, space/pipe/tab delimiters, deepObject, and JSON parameter content; Swagger 2.0 `multi`, `csv`, `ssv`, `tsv`, and `pipes`. Path parameters support scalar/array `simple`, `label`, and `matrix`; declared `simple` headers support scalar/array/object forms, and headers with JSON `content` are sent as JSON. `allowReserved` passes ordinary reserved query characters; values containing `&`, `=`, `?`, or `#` remain encoded so they cannot create query or fragment structure.
- Cookie parameters, unsupported Swagger collection locations, parameter content with unsupported media types, and unsafe or ambiguous nested serializations are rejected with a deterministic local error rather than silently stringified. Unknown query/header keys, including keys on operations with no declarations, are rejected in both modes. `null` must satisfy the declared schema and uses an empty query value; empty arrays are omitted after validation.

Compatibility note: callers that previously relied on arbitrary unknown query keys, scalar-or-array coercion for a scalar declaration, `"001"`/`"1e3"`/`"0x10"` numeric conversion, or `String(value)` object/array coercion must supply the declared shape instead. Existing successful response wrapping and tool names are unchanged. A `Promise.all()` batch that previously failed on its fifth concurrent API call now queues it; concurrent calls are still not a transaction or ordered-write guarantee.

---

## Operation Approval

`--approval=auto|required|off` controls server-initiated MCP **Form Elicitation** in both tool
modes. It adds a gate after the selected instance, whitelist, permission, operation binding and
parameters have been validated. It grants no additional API permissions.

| Policy           | Behavior                                                                                                                                                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto` (default) | Existing calls retain their permission policy. Set `requestApproval: true` for a particular operation when the task warrants confirmation. If Form is known unavailable before asking, execution can continue with `approvalUnavailable: true`; this is not user approval. |
| `required`       | Every authorized `full`-tier operation needs its own valid affirmative response before first dispatch. Missing capability, rejection, cancellation, timeout or malformed input blocks the operation. Readonly operations remain unprompted.                                |
| `off`            | Sends no approval Form. Explicit intent has no effect and returns `approvalIgnored: true`. Client-native tool confirmations remain under client control.                                                                                                                   |

After inspecting the actual operation schema, Code Mode can request confirmation with:

```js
const response = await safeline.request({
  method: 'POST', path: '/api/open/site',
  body: { /* fields required by this instance's schema */ },
  requestApproval: true,
});
return response.data;
```

Check the result for `approvalUnavailable` or `approvalIgnored` even when the operation fails.
Neither notice confirms that a user approved the request.

Conventional tools use top-level `requestApproval: true`, alongside `instance`, `path`, `query`,
`headers` and `body`. The host field never enters the upstream request and does not collide with
an upstream field nested inside those groups. The model supplies only an intent: a chat message,
a boolean in the business body, an annotation, or `action: accept` without the exact affirmative
Form content cannot authorize execution. On refusal or an approval failure, stop and explain it;
do not remove the intent, change the arguments or quietly retry. Once asking has begun, auto
never falls back to an unconfirmed dispatch. A client that advertises Form but answers
`-32601` has failed this approval, rather than becoming an unavailable preflight client.

| Negotiated revision        | Form path in either tool mode                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2024-11-05`, `2025-03-26` | Unavailable: these revisions predate standard Elicitation. Auto explicit intent reports the limitation; required full operations fail closed.                                          |
| `2025-06-18`, `2025-11-25` | Standard legacy `elicitation/create`, directly awaited. Empty `elicitation: {}` is compatible form-only; explicit `form: {}` also works. URL-only or absent capability is unavailable. |
| `2026-07-28`               | Standard `input_required` / keyed `inputResponses` and opaque `requestState`. Capability comes from each request's envelope.                                                           |

Modern continuation retains the original bounded job and QuickJS worker: completed operations
and the script are not replayed. Sequential operations and `Promise.all` are supported with one
Form per round; extra, missing, unknown or repeated response keys fail closed. Each state is
connection-bound and single-use. Idle time between modern rounds has no active request ID to
cancel: the approval deadline, logical deadline and connection/EOF cleanup release the job.
Cancellation of an active request uses that request's signal. No durable or cross-process
continuation exists; a restart or lost state requires a new logical call.

A Form identifies the actual instance, operation and effective parameters. Unsafe, redacted,
incomplete or oversized decision data is refused rather than replaced with a blind approval.
Each approval waits at most 30 seconds. The 60-second execution limit includes every round and
does not reset on continuation. Limits are 16 approvals per call, 4 pending per call, 8 per connection and 16 per process,
with 4 MiB per immutable snapshot and 16 MiB of pending snapshots. Existing worker, HTTP, memory,
request and output budgets remain in force. Resource reads do not request approval.

Approval means permission to attempt that one operation, not remote success or rollback.
Timeout or cancellation after dispatch can leave the existing `dispatched_unknown` / `response_discarded`
uncertainty; never blindly replay a write. Local approval events contain fixed lifecycle facts,
not forms, arguments or state. No additional remote service is contacted. Use `required` when
confirmation is mandatory. Without Form support, `required` blocks
full-tier operations with `approval_unavailable`, not a human refusal. An automated Form response
does not establish human consent. [Test your client offline](docs/client-acceptance.md) before
relying on the UI.

## Bounded Output Resources

Large permitted results can include an envelope `resources` table. It is separate from upstream
fields (including a field named `artifacts`). Only entries in this host-generated table are resource
references. A media value replaced with `[Resource]` is located by its RFC 6901 `path`; a snapshot
at `/value` lets you recover the safe text or JSON behind a truncated preview. Small results keep
the existing shape. `truncate: false` still has the 120,000-character / 262,144-byte hard ceiling.

Use the returned URI on the **same connection and instance**. In Code Mode, call `execute` with:

```js
return await artifact.read({ uri: "<uri from resources>", offset: 0, length: 1024 });
```

Conventional mode provides `artifacts_read({ instance?, uri, offset?, length? })`. Each response
has `encoding: "base64"`, `data`, `offset`, `nextOffset`, `total`, and `eof`. Decode each block
independently and concatenate the bytes; decode UTF-8 or parse JSON only after reassembly. Offsets
count stored bytes, including when a block divides a Unicode character. Advance using the delivered
`nextOffset`. Reads are capped at 1,024 bytes and never repeat the upstream request. In Code Mode,
reads consume host-call and cumulative response budgets, rather than API-request counts. After a
successful read, that execution cannot publish new resources. If a batch would be truncated or
includes media requiring separate handling, `resource_read_output_limit` asks you to return a
smaller result without media. Read only the bytes you need: retrieving every chunk can cost more
context than the original data.

`truncated` records local loss or a partial preview. `recovery: "complete"` means the complete safe
representation is available across the returned preview and resources; `partial` and `unavailable`
explicitly mark remaining loss. Recovery returns the permitted normalized representation;
it cannot restore redacted secrets, unsupported values, or fields already discarded by the script.
The original HTTP binary bytes are unavailable when transport already decoded a response as text.

Resources stay in memory for at most 15 minutes and expire on connection/instance/process closure.
The store refuses new admissions when full: 4 MiB per resource, 16 MiB per connection, 32 MiB and
256 entries per process, with metadata and reservations charged. No files, remote resource server,
URL fetching, or live-entry capacity eviction are used. Expiry starts at reservation. Unknown,
expired, and unauthorized references all return the same unavailable result. A failed resource
read never replays an API operation.

Media detection examines complete strings of at least 2,048 UTF-8 bytes. Supported text data URLs
are decoded and redacted as whole content. `application/json` data URLs also undergo structural
redaction: the stored JSON may be reserialized, and invalid or over-budget documents are omitted.
HTML/XML/SVG remain inert plain text. PNG support
is deliberately narrow: bounded non-interlaced images, checked chunks/CRC and decompression, no
ancillary/trailing data, and complete compressed/pixel secret checks. Unsupported or unsafe media
is explicitly omitted. Signatures do not certify rendering safety, and unknown encrypted or hidden
secrets are outside detection coverage. Native image content is not emitted.

MCP Resources uses the same store and authorization. Private dynamic resources are not listed.
Negotiated revisions from `2025-06-18` onward also receive `resource_link` blocks.
Native `resources/read` serves only a complete resource of at most 1,024 bytes; larger values return
an explicit instruction to use the chunk reader. There is no custom range parameter on the standard
method. A model can use the resources table and chunk reader even if the client never renders
`resource_link`. [Test retrieval and UI presentation separately](docs/client-acceptance.md).

---

## Configuration & CLI Options

### CLI flags

`--codemode`, `--approval`, `--log`, `--log-level` and `--log-dir` apply to the whole process,
including when using `--instance`. The other flags in this table configure a single instance.

| Flag                       | Default          | Description                                                                                                                                                             |
| -------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--approval <mode>`        | `auto`           | Server Form approval: `auto`, `required`, or `off`; independent of instance permission and tool mode.                                                                   |
| `--codemode <boolean>`     | `true`           | `true` keeps `instances` / `search` / `execute`; `false` registers conventional per-operation tools.                                                                    |
| `--url <url>`              | Required         | Absolute `http://` or `https://` URL (no query, fragment, or userinfo). Direct `http://` without `--ssh` is restricted to loopback (`127.0.0.0/8`, `localhost`, `::1`). |
| `--name <name>`            | `default`        | Instance identifier (`[a-zA-Z0-9._-]{1,64}`).                                                                                                                           |
| `--token-env <envVar>`     | `SAFELINE_TOKEN` | Environment variable name holding `X-SLCE-API-TOKEN`.                                                                                                                   |
| `--permission <level>`     | `readonly`       | `readonly` or `full`.                                                                                                                                                   |
| `--ssh <user@host[:port]>` | -                | SSH tunnel (`port` defaults to `22`; IPv6 requires brackets, e.g. `admin@[::1]:2222`). Target `--url` connects from the SSH host.                                       |
| `--ssh-key <path>`         | -                | Explicit SSH private key path (supports `~`). If omitted, tries reachable `SSH_AUTH_SOCK`, then falls back across `~/.ssh/id_{ed25519,ecdsa,rsa}`.                      |
| `--ssh-fingerprint <fp>`   | -                | OpenSSH `SHA256:...` host key fingerprint. When omitted, verifies against system `known_hosts` and rejects unknown hosts.                                               |
| `--insecure`               | `false`          | Skip TLS verification **only for this instance's HTTPS requests** (logs a `stderr` warning; does not affect SSH host verification).                                     |
| `--swagger-url <url>`      | Auto-discover    | Use only this same-origin Swagger/OpenAPI JSON path or URL. Failure leaves discovery unavailable for that instance.                                                     |
| `--log <mode>`             | `memory`         | Local diagnostics: `memory` (default), `file` (memory + local JSONL), or `off`. Does not change security redaction.                                                     |
| `--log-level <level>`      | `info`           | `debug`, `info`, `warn` or `error`. Filters only `host.diagnostic` events when logging is enabled.                                                                      |
| `--log-dir <path>`         | Platform default | Log directory for `--log=file`. Requires `--log=file`; unsafe locations are rejected without a cwd or temp-dir fallback.                                                |

### Multi-Instance Mode (`--instance`)

Pass one `--instance <json>` per target. Each object requires `name` and `url`. Optional fields are
`tokenEnv`, `permission`, `ssh`, `sshKey`, `sshFingerprint`, `insecure` and `swaggerUrl`. Set
`"permission":"full"` only on the intended target. Mixing these objects with single-instance
flags, unknown keys, duplicate names or missing tokens causes startup to fail.

### Operation Chain Inspection (#15)

Use local chain inspection after multi-step work to check observed operations, approvals, HTTP
attempts and missing evidence. Code Mode keeps its three MCP tools; inside `execute`, use:

```javascript
return await chain.list({ limit: 5 });
```

Choose a `callId` from `structuredContent.value.items` if the list has entries. In a new `execute`
call on the same connection, replace the placeholder with that ID.

```javascript
return await chain.read({ callId: "<callId from list>", limit: 5 });
```

Conventional mode exposes one fixed `operation_chain` tool with the equivalent input
`{ action: "list", instance?, since?, until?, outcome?, limit?, cursor? }` or
`{ action: "read", callId, instance?, limit?, cursor? }`. Code Mode's `chain.list` / `chain.read`
accept the same fields except `action`. Code defaults to the execution's selected instance;
explicit `instance` selects another currently authorized instance. Conventional queries without
an instance include all currently authorized instances of this connection. IDs locate evidence;
they grant no access to other connections, earlier runs, removed instances or revoked operations.

Lists default to 5 calls in the last 24 hours (maximum 20 calls and a 7-day window). Details default
to 5 operations (maximum 10), prioritize failure/unknown evidence, and bound attempts, approvals
and evidence references per operation. `omitted` reports those limits. To continue, repeat the same
query with the returned `nextCursor` in the `cursor` field. Cursors expire after 60 seconds, pin observed membership and cutoff,
and become unavailable if retained evidence or authority changes. `hasMore`, `display` and
`continuation` describe pagination separately from missing evidence. Results are capped at
48 KiB. Each execution allows 8 chain queries, 2 pending and 256 KiB cumulative query responses,
within its existing host-call, cancellation, time and response budgets. Chain results use bounded
pages, without resource offload; a Code execution that queries chains also skips final resource admission.

After eviction, an unfiltered list may return `status: "partial"` and `history: "recent_memory"`.
This pages through calls with visible operation evidence in the latest 1,024 sequence positions,
not the entire time window. `hasMore: false` ends that view only. For older evidence, start a new
list with an explicit `since` or `until` (UTC, e.g. `2026-01-01T00:00:00.000Z`), or read a known
`callId`. Retention, permissions and read budgets still apply.

`observedCounts` separates operations, HTTP attempts, approvals and dispatch states. An accepted
approval proves permission only. `dispatch: "unknown"` or a missing terminal never proves no
request was sent. Successful responses are observations, not independent verification of remote
state. `bridge_submitted` / `output_submitted` prove host handoff, not model receipt;
`response_discarded` can coexist with upstream success. Successful operations survive later script
failure; the scoped call may be `partial`. Parallel operations have explicit ownership and observed
order, without inferred data dependencies. Call-level output/termination is shown only when its
single-instance ownership is provable; otherwise `unattributed_scoped` withholds that metadata.

Evidence is best effort: `available`, `partial` and `unavailable` describe the selected snapshot,
not a durable audit guarantee. Missing records may hide additional operations. Memory does not
survive restart; `--log=off` makes inspection unavailable. File mode can supplement evicted current
session evidence from the writer's trusted segments on POSIX; Windows currently retains the memory
view without disk supplementation. It never scans arbitrary logs or grants cross-session history.
Inspection sends no business HTTP, requests no approval, and never retries, resumes or rolls back
work. Bodies and before/after configurations are not captured; no diff or extra GET is performed.

### Draft a GitHub issue locally (#17)

Ask the assistant to prepare a bug report, compatibility report or feature request. In Code Mode,
run this in a separate `execute` call with the target `instance` on the outer tool call.

```javascript
return await feedback.draft({ kind: "bug", diagnostics: { area: "discovery" } });
```

In conventional mode, call `feedback` with `{"kind":"enhancement"}` or
`{"kind":"compatibility","instance":"test","diagnostics":{"area":"validation"}}`.
Only conventional `feedback` accepts `instance` in its input. Select one target to include
evidence. Omit `diagnostics` to skip reading evidence. Even `diagnostics: {}` opts in.

The optional selector accepts `area` (`startup`, `discovery`, `transport`, `validation`,
`permissions` or `execution`), a `callId` from this connection, and inclusive `since` / `until`
timestamps such as `2026-01-01T00:00:00.000Z`. Narrow the selection to the problem at hand.
Both examples return `draft.title`, `draft.body`, `guidance`, `diagnostics.status` and a
[plain issue link](https://github.com/ZeyrMe/SafeLine-MCP/issues/new) under `structuredContent.value`.
`not_requested` means the reader was skipped. `available` and `partial` describe the observed
evidence. `unavailable` still returns a template, including when logging is off. The server never
uploads the draft or needs GitHub credentials. Each draft is limited to 4 KiB. One `execute` allows
four draft calls with two pending at once. Using the helper disables resource storage for that execution.

**Review before sharing.** Fill in the placeholders with confirmed facts. Share only the reviewed
title and Markdown body. The surrounding tool result may include an instance name or script output.
Remove identifying details, private infrastructure, payloads and credentials, including encoded data.
Even a short version or failure summary can disclose context. For sensitive security reports follow
[SECURITY.md](SECURITY.md). You decide whether to open the link and submit the issue yourself.

### Local Diagnostics

SafeLine MCP retains limited runtime evidence for troubleshooting. Use [chain inspection](#operation-chain-inspection-15)
for observed operations. A [feedback draft](#draft-a-github-issue-locally-17) can include a short
summary on request. The full diagnostic report stays internal. Missing events leave outcomes uncertain.

- **Default (`--log=memory`)**: the last `2,048` events (up to `2 MiB`) stay in process memory.
  Nothing is written to disk, no directory is created, and no network endpoint exists.
- **`--log=file`**: the same events are also appended as JSONL to
  `$XDG_STATE_HOME/safeline-mcp` on Linux when the variable is an absolute path (otherwise
  `~/.local/state/safeline-mcp`), `~/Library/Logs/SafeLine-MCP` (macOS), or
  `%LOCALAPPDATA%/SafeLine-MCP/Logs` (Windows), or to `--log-dir`. Files are private to the
  user (`0600`, directory `0700` on POSIX), rotated at `4 MiB` with up to `2` segments per
  process, pruned after `7` days, and capped by a best-effort `64 MiB` directory target (the
  per-process cap is hard; concurrent processes can transiently exceed the directory target).
  The server tries to create missing directories. If creation, validation or writing fails,
  it continues with in-memory diagnostics and a bounded `stderr` warning. A full write queue drops
  log records, not API calls. Losses are grouped by reason in best-effort `sink.gap` records;
  subsequent writes may resume, but the process still reports `degraded`.
- **`--log=off`**: no optional event retention. Security redaction, permission checks, and
  critical `stderr` diagnostics are unaffected.

Discovery probes alone do not count as sessions. A client that probes and then initializes
with the legacy protocol produces one session event. Conventional calls to unregistered tools
are logged as `unknown`, not under the name sent by the client.

Events contain only host-controlled metadata: process/session/call/operation/attempt IDs,
HTTP status, byte counts, durations, bounded error categories, dispatch/resolution facts, and
truncation flags. Request paths, query strings, headers, bodies, scripts, sandbox console
output, stack traces, instance addresses, and credentials are never recorded. Events are
correlated with explicit host-generated IDs and per-process sequence numbers; sequence gaps
can come from filtering, selection, eviction, truncation or loss; they do not identify a lost operation. `dispatch: "dispatched"` means response bytes or a request `finish` event
were observed and never proves upstream receipt or execution. Local `write` success never means
the client or model read a result. Each tool call that returns a result, including an
error result, records exactly one `output.end`; the attempts of a retried GET are
numbered `1`, `2`, and so on. The final `process.end` event reports the persistence
state observed at shutdown (`off`, `memory`, `file`, or `degraded`); whether the last
flush succeeded is printed to `stderr`, because the event is written before that flush.
On stdin EOF or a shutdown signal, discovery and in-flight tool calls are cancelled and awaited
before `process.end` and the final flush. Returned sandbox errors are not counted as dropped
output; call events retain host-observed termination classifications, not script-supplied values.
The CLI also warns on `stderr` if the final drain fails or times out.

Redaction is applied before model-visible data crosses a trust boundary (QuickJS host bridge,
tool results, protocol errors) and again defensively at each output boundary. It masks known
instance tokens (including common Base64, hex, JSON-escaped, and URL-encoded variants) and
credential-shaped content such as `Authorization`, `Cookie`, `Bearer`, JWT, PEM private keys,
and password/token key-value pairs. Legitimate WAF data — attack source IPs, domains, rules,
statistics, and placeholder text such as `token=rule-037` — is preserved. Unknown
opaque secrets, values split across fields, arbitrary multi-layer encodings, and encrypted
values are not detected; diagnostics avoid recording raw values in the first place.

---

## SSH, Certificates & Troubleshooting

- **Self-Signed SafeLine Certificates**: SafeLine management ports commonly serve self-signed TLS certs. Prefer trusting your CA via Node 24's `--use-system-ca` or `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`, or pass `--insecure` strictly on that instance.
- **SSH Agent & Default Keys**: When `SSH_AUTH_SOCK` is present (e.g., macOS `launchd`) with unrelated keys or a stale socket, `safeline-mcp` probes socket reachability and automatically falls through from the agent to readable `~/.ssh/id_{ed25519,ecdsa,rsa}` keys via `ssh2`'s `authHandler`. Passphrase prompts are intentionally disabled.
- **Host Verification (`known_hosts`)**: Supports standard `host`, `[host]:port`, comma patterns, hashed `|1|...` hosts, and `@revoked` overrides in `~/.ssh/known_hosts` and `/etc/ssh/ssh_known_hosts`. Unknown hosts are never auto-trusted.
- **HTTP 200 `{ err }` Responses**: SafeLine reports API errors inside HTTP `200` JSON when `err` is non-empty; `{ err: null, msg: "..." }` is treated as success.

---

## Documentation & Development

Develop with current Node.js 24 LTS and the pinned native TypeScript compiler. Runtime support
starts at Node.js 24.0.0; Node declarations stay on 24.x. See the
[toolchain, CI, and dependency policy](docs/testing-and-performance.md#toolchain--runtime-policy).

| Document                                                           | Purpose                                                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md)                       | Trust boundaries, SSH tunneling, SafeLine envelope quirks, and Code Mode isolation |
| [docs/api-audit.md](docs/api-audit.md)                             | Complete 256-operation SafeLine WAF security classification (incl. 20 historical)  |
| [docs/testing-and-performance.md](docs/testing-and-performance.md) | Verification gates, supply-chain audits, and local benchmarks                      |
| [SECURITY.md](SECURITY.md)                                         | Vulnerability disclosure policy and security model summary                         |
| [CONTRIBUTING.md](CONTRIBUTING.md)                                 | Setup, conventions, and coverage requirements                                      |
| [CHANGELOG.md](CHANGELOG.md)                                       | Release history                                                                    |

Follow the [development setup](CONTRIBUTING.md#development-setup) and [pre-PR checks](CONTRIBUTING.md#quality--security-gates) to verify a checkout.

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for third-party attributions.
