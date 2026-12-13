# Architecture & Trust Boundaries

**SafeLine MCP (Unofficial)** implements the Cloudflare-inspired **Code Mode** pattern (`instances`, `search`, `execute`) on Node.js 24 LTS over STDIO, connecting to one or more SafeLine WAF instances via direct HTTPS, loopback HTTP, or SSH2 `forwardOut` channel tunnels. Code Mode remains the default; `--codemode=false` selects a conventional MCP tools adapter over the same discovery, authorization, validation, transport, and response pipeline.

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
  │  Code Mode: registers exactly 3 tools: instances, search, execute
  │  Conventional: registers instances, artifacts_read + the union of authorized operations
  │  Forwards AbortSignal + enforces readonly/full annotations
  ├──► instances() ──► InstanceManager.getStatuses() (no secrets/URLs)
  ├──► artifact.read / artifacts_read / resources/read ──► ResourceSession (no HTTP)
  ├──► search()    ──► QuickJS WASM Worker (no network, catalog/operation/schema only)
  └──► execute()   ──► QuickJS WASM Worker (safeline.request() + bounded runtime bridge)
                          │
                          ▼
               src/security/request-guard.ts + whitelist.ts
                 │  Canonical path check, traversal/header block,
                 │  256-op static whitelist + readonly/full check,
                 │  Ajv2020 (OAS 2.0/3.0/3.1) parameter/body validation
                 ▼
               src/transport/http-client.ts (+ ssh-tunnel.ts / known-hosts.ts)
                 │  Per-instance keep-alive pooling, pinned origin, rejects 3xx,
                 │  injects X-SLCE-API-TOKEN in host only,
                 │  streaming gzip/identity up to 4 MiB wire & raw caps
                 ▼
               SafeLine WAF Management API
```

## Trust Boundaries

### STDIO Serving and Ownership

`src/cli/index.ts` uses `@modelcontextprotocol/server/stdio`'s `serveStdio` with its default
legacy serving policy. An `initialize` opening selects the legacy era; modern clients use
`server/discover` and per-request envelopes. The SDK owns framing, envelope validation and era
pinning. Protocol metadata is lifted into `ctx.mcpReq` and never becomes a SafeLine request.

The process owns one `InstanceManager`, discovery/index initialization, the tool call tracker
and the global worker pool.
Discovery finishes once before serving starts. Each server factory call creates an SDK server,
tool registrations, a private resource session and, in conventional mode, a limiter. A repeated
discover reuses the probe; fallback to initialize discards it and calls the factory again. A
probe's close must not close shared clients.
The process observes the public wire transport's `close()` method, stdin EOF and signals, aborts
initialization and requests, and awaits one cleanup promise for serving, clients and initialization.
During initialization, the CLI stages opaque stdin bytes up to the SDK's default 10 MiB input
limit, then replays them to the SDK without parsing frames. Early EOF cancels discovery; exceeding
the staging cap aborts startup with exit code 1. This bounds input while discovery is blocked,
instead of feeding the SDK's unbounded opening queue behind an asynchronous factory.

Code Mode passes the request signal to `search` and binds each active `execute` request to the
logical job's cancellation controller. Its tools use `z.object`;
unknown input fields still follow Zod's stripping behavior. The SDK-generated input schema dialect
changes from Draft-07 to Draft 2020-12, and v2 omits v1's default `execution.taskSupport: "forbidden"`
metadata; no Tasks extension is installed. Conventional schemas retain `additionalProperties: false`
and the host argument allowlist. Conventional definitions are validated once with the public SDK Tool
schema at registration; this does not validate call arguments or replace the selected instance's guard.
Both existing text and structured tool results are supplied explicitly, preventing SDK text fallback
from duplicating them. Modern wire metadata (`resultType`, server identity and cache fields) belongs
to the SDK and is separate from the business result.

OpenTelemetry is explicitly disabled on both server types. The high-level logger discards debug
and emits a fixed warning on stderr; serving `onerror` also emits fixed diagnostics. Raw diagnostic
arguments are not written. The public wire transport sanitizes JSON-RPC error messages/data using
the existing redaction core while preserving their RPC codes. This covers errors produced by
both the serving entry and SDK Server; it leaves negotiation, validation and normal results to
the SDK and the existing business pipeline. The session observer uses pass-through SDK middleware
for `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/templates/list` and
`resources/read`. It forwards the request and context unchanged and does not inspect arguments,
results, or caller metadata. Telemetry exporters remain disabled.

### Operation Approval (#8)

`src/approval/` owns the SDK-independent policy and immutable prepared request. Both manager
entry points retain their original guard and conventional operation-key check. The approval gate
runs after those checks and before the final abort check and transport call. The manager owns
`auto|required|off`; neither a guest intent nor a protocol adapter can relax required policy or
add a whitelist entry. Tier is the actual validated operation tier, independent of HTTP method.

The frozen snapshot contains the exact prepared method, resolved path, encoded query values,
headers and body. Descriptor-based bounded traversal rejects accessors, proxies, non-JSON values,
cycles and prototype-pollution keys; it preserves array order and null/absence. Private binding
covers the host connection, logical call, operation, actual instance and snapshot. The transport
receives that immutable snapshot after a single synchronous consume. It still owns token injection,
origin pinning, header restrictions and existing GET retry rules. Approval continuation never
becomes a transport retry or an exactly-once guarantee at the remote service.

`src/server/approval.ts` owns one connection's finite logical jobs and per-round 32-byte random
opaque handles. Legacy revisions from `2025-06-18` directly await public SDK `elicitation/create`;
the SDK re-entry shim is disabled. Modern requests return standard `inputRequired`/`elicit`, and
`requestState.verify` checks the connection's live map. Re-entry validates the original effective
tool arguments and synchronously claims the round before resolving its one operation's response.
The original job/worker is retained; the start callback runs once. One Form is presented per round,
with up to four queued operations, including `Promise.all`. Additional/missing/dropped/unknown
response IDs, substitutions, expiry and terminal replay fail closed. Consumed state is deleted;
an unknown handle cannot rebuild authorization. No parameters, scripts, hashes or credentials
are carried in state. Closing a discovery probe closes only that connection's jobs and resources.

Active handler cancellation uses its current request signal. Modern intermediate return detaches
that scope; an idle gap has no active request ID. Approval wait is capped at 30 seconds and logical
execution at 60 seconds, including waiting. EOF/session close aborts retained jobs; the process
tracker drains their cleanup before emitting `process.end`, even between rounds. At the logical
deadline the job is aborted, with up to 250 ms for the original result to settle. A logical
timeout cannot prove non-dispatch: use the operation facts, not a blanket safe-replay hint.
The adapter admits at most 36 jobs (four active plus 32 queued), while the service limits
pending approvals to 4/call, 8/connection, 16/process and 16 cumulative/call. Snapshots are at most
4 MiB each / 16 MiB pending in aggregate. These are logical quotas, not process RSS ceilings.
Existing WorkerPool, QuickJS heap, request, concurrency, host-call and response/output budgets
are unchanged. A request awaiting approval consumes an existing request-budget unit; no refund
or background runtime exists. Capacity rejection preserves unrelated valid pending calls.

Only exact affirmative Form content authorizes. Unsafe, incomplete, redacted or oversized decision
data cannot become a digest-only approval. The existing shared business redactor handles forms;
there is no second detector. Auto may report `approvalUnavailable` only at known-unavailable
preflight; off explicit intent reports `approvalIgnored`. Those fixed notices enter the existing
output budget independently of guest projection. Once asking has started, refusal/error poisons
and aborts that logical call, preventing catch-and-remove-intent retries inside the execution.
A separate new auto call still follows auto policy; auto is not mandatory confirmation.

`approval.start` is a gate evaluation, parented to `operation.start`, with host approval/operation
IDs, policy and Form/unavailable capability. `approval.end` is parented to that start and carries
closed decision, consumed and elapsed-time facts. Accepted/consumed means permission to attempt;
only existing operation/attempt events describe dispatch and outcome. No HTTP attempt is invented
for rejection. Intermediate input-required responses emit no `output.end`; final delivery emits
one, and an abandoned retained job ends its logical call without claiming delivered output.
For #15, use operation ID and parents to relate gate, decision and real attempts; an accepted
approval may still be cancelled before dispatch, or end with unknown/discarded remote results.
Forms, response content, state/nonce, binding fingerprints, paths and bodies never enter events.
Logging remains best-effort and is not the consume authority. Resource readers bypass this API
gate and retain their independent ownership, TTL and quotas.

### Output Resources (#13)

`InstanceManager.resourceStore` owns the process-wide in-memory quota. Each SDK factory invocation
creates its own `ResourceSession`; closing a disposable discovery probe releases only that session.
Every admission and read rechecks the stored instance against the open manager and its loaded
index. Instance configuration is immutable for a manager; changing credentials or permissions
requires a restart, which invalidates all resources. Code Mode binds requests and reads to the
selected instance, so an execution cannot borrow another instance's resource scope.

The processing order is authorized response → business redaction → guest projection (Code Mode)
→ bounded normalization and media checks → reservation and output selection → final serialization
and atomic commit. Guest `safeline.request()` still receives original business types. Only the final
projection may be offloaded. The formatter processes host facts before the potentially large `value`
so an exhausted node budget cannot erase the execution summary. Schema maps in `search` preserve
credential-named definitions and boolean schemas; examples and defaults still undergo redaction.

Media inspection considers complete strings of at least 2,048 UTF-8 bytes. Each output allows up to
256 inspections and 32 references. The 8 MiB scan budget charges estimated decoded bytes and PNG
scanlines **before** inflation, including work on candidates later rejected. A candidate is limited
to 4 MiB encoded, 3 MiB decoded and 1 MiB of reconstructed PNG pixels. Text data URLs pass through
the shared redactor as a whole; JSON also gets structural checks before text scanning. Preserve the
original JSON text when safe, but reserialize after masking or dropping shadowed duplicate keys.
Invalid or over-budget documents are omitted. PNG admission checks chunk structure, CRCs, full
compressed-stream consumption and both compressed and reconstructed pixel representations for
secrets. No renderer or external fetcher is installed. Hidden/encrypted secrets remain outside
the policy's guarantees. See [measurements and tradeoffs](testing-and-performance.md#output-resource-verification).

One payload can use up to 4 MiB. The store charges the payload plus 1,024 bytes per entry,
including pending reservations, against 16 MiB per session and 32 MiB / 256 entries per process.
Unpublished reservations
expire after 60 seconds; published content expires 15 minutes after reservation. Lazy sweeping creates no
per-entry timers. Capacity pressure refuses new entries rather than evicting live published
references. Admission copies bytes; synchronous read snapshots return independent Base64 strings.
No external mutable view is retained or exposed. Accounting is a logical bound, not a claim about
V8 RSS or the process peak: normalized trees, decode buffers, encoding temporaries and in-flight
protocol frames also use bounded working memory.

`resources` is an envelope side table with exact RFC 6901 source paths. It never overwrites an
upstream field. Only references whose complete marker/path survives the body selection are
committed; metadata has an independent bounded allowance and cannot be silently clipped. Large
text/JSON snapshots are considered only when a preview needs clipping. Normalization loss remains
explicit and cannot be undone by a snapshot. Recovery means the stored safe representation, not
original HTTP bytes, secrets or script-discarded values.

`artifact.read` in execute, conventional `artifacts_read`, and native `resources/read` share one
service. Cursors count stored bytes and advance by exactly the decoded bytes delivered. Chunks are
at most 1,024 bytes and independently Base64 encoded, so splitting a Unicode code point is lossless.
Reassembly precedes UTF-8 decoding/JSON parsing. Zero-length reads are accepted only at EOF;
non-finite, unsafe, negative or out-of-range offsets/lengths fail explicitly. Reads do not offload
themselves, dispatch HTTP, or change API-operation counts. Code Mode retains its host-call,
cancellation, wall-time and cumulative-byte budgets; conventional reads retain the call limiter
and argument size cap. After a successful `artifact.read`, the final projection still passes media
checks but cannot publish resources. A projection requiring clipping or media handling returns
`resource_read_output_limit` rather than a partial chunk with an inconsistent cursor.

Native lists/templates deliberately enumerate no private dynamic content. `resource_link` blocks
require a negotiated revision of `2025-06-18` or later; the side table works without them. Standard reads return
whole resources only up to the chunk bound and otherwise require the compatible reader; standard
request parameters are unchanged. Capability/SDK wire tests do not establish real assistant UI,
link following or rendering support. Dynamic resource identity is a random opaque URI checked by
a single strict grammar, independent of URL normalization or filesystem paths. Unknown, expired,
closed and unauthorized references share the same public unavailable result.

The additive `resource.activity` event carries only closed action/outcome/kind enums and byte/count
facts with the existing session/call parent. It never includes content, URI, id, source path or
hash, and it is not an HTTP attempt or business operation. Logging failure cannot affect a read.

### Shared Redaction and Local Diagnostics (#9 / #12)

Dependency selection, native SDK coverage and tradeoffs are recorded in
[ADR 0001](adr/0001-local-diagnostics.md); reproducible costs are in
[observability overhead](testing-and-performance.md#observability-overhead-9--12).

`src/security/redaction-policy.ts` is the single redaction implementation. `redact.ts` keeps the
existing export names as thin adapters, and `src/security/redact.ts`, `results.ts`, the OpenAPI
converter, conventional metadata, the Code Mode output formatter, and the CLI wire-error path all
route through it. The policy distinguishes two contexts that never convert into each other:

- `business` for model-visible results, schemas and errors. It masks registered instance secrets
  and credential-shaped content while preserving legitimate WAF data (attack IPs, domains, rules,
  statistics, and placeholder text such as `token=rule-037`).
- `diagnostic` for anything entering the event recorder. Diagnostic events are built from
  host-controlled facts and validated by a strict per-kind allow-list before they reach any buffer
  or sink; raw values are excluded upstream by construction, and the policy is only a defensive
  second layer.

Known-secret matching covers exact values plus bounded standard variants (Base64, base64url with
and without padding, hex, JSON escaping, single/double URL encoding, and full percent encoding).
Short values are only matched in keyed contexts. Structure traversal is descriptor-based (getters
and `toJSON` are never executed), clone-only, cycle-safe, and bounded by node, depth, text, and
variant budgets. Exceeding a budget fails closed to a fixed marker; no path returns the raw object
on failure. Exhausting a node or text budget stops sibling traversal across the shared walk, and
redacted key collisions use per-object suffix counters. Metadata callers explicitly preserve schema
definition maps, including credential-named properties and boolean schemas, while examples, defaults,
and other value annotations retain ordinary credential-field masking. The authoritative index is
never mutated. Business paths use a text budget aligned with the 4 MiB transport response cap so large
legitimate responses are narrowed by the caller's output truncation instead of collapsing. A
`Proxy` cannot be detected without running its traps; sandbox results are JSON round-tripped before
they reach the host and upstream bodies are `JSON.parse`d, so no proxy can legitimately reach these
paths.

`src/observability/` owns the SDK-independent event contract, recorder, bounded memory buffer, JSONL
sink, and platform log-directory resolution. The recorder and buffers are process-owned; call,
operation and attempt scopes are passed explicitly through host code, and no correlation id is
accepted from a model, script, or client `_meta`. Events are validated against fixed shapes with
closed enums and bounded tokens, then frozen before any sink sees them. Sequence numbers are
assigned before filtering. Gaps may reflect filtering, selection, eviction, truncation or loss; a gap alone identifies neither a lost event nor an affected operation.

`dispatch`, `outcome`, and `termination` reuse the #22/#23 execution facts. `http.attempt.start`
means the host began an attempt (socket allocation is not proven); a `dispatched` attempt end means
response bytes or a request `finish` event were observed and never proves upstream receipt or
execution. One logical operation emits at most one terminal event, and one HTTP attempt emits at
most one end event, including across GET retries, output failures, and protocol cancellation.
`attemptNo` is assigned by the retry loop, so a retried GET records attempts `1` and `2` and the
per-attempt records always agree with `operation.end.httpAttempts`. Every call that returns a
result, including error results, records exactly one `output.end` whose byte count is the text
actually delivered.
Discovery traffic is counted only as `discovery.*`, never as an operation or attempt.
Callers sharing one instance's discovery can cancel independently. The last cancellation or
manager shutdown ends that discovery immediately with one `discovery.end: cancelled`, even if
the client ignores the abort. Late results cannot publish an index, overwrite a retry, or emit
another end event.

`session.negotiated` is parented to `process.start`. Each SDK instance reserves an opaque ID, but
only records the session once the SDK reports a negotiated revision at legacy `oninitialized` or
the first observed non-probe request. Repeated `server/discover` probes alone produce no session;
fallback to legacy therefore records only the selected revision. When adding an SDK request handler
that can open a modern session, include its method in `src/server/session-events.ts`.
Conventional call events use the registered tool definition or the fixed label `unknown`, never
an unregistered name supplied by the client, even if it matches the generated naming pattern.

`process.end` is the last event of a process, so it is recorded before the final drain and cannot
report whether that drain succeeded. Shutdown first closes serving and clients to cancel work,
awaits discovery and tracked tool handlers in both modes, and only then records `process.end`
and closes diagnostics. The tracker is process-owned, so discarding a negotiation probe does not
stop shared work. Sandbox termination classifications travel separately from formatted business
output; a returned error is not a dropped output, and script-created values cannot supply the
host termination metadata used by `call.end`.
Its `sinkState` field therefore only states what was already
true when it was recorded: `off` (optional retention disabled), `memory` (no persistence
configured), `file` (the JSONL sink had lost nothing), or `degraded` (the sink had already dropped
or failed to write events). "Lost" covers every way the sink can lose an event, including a full
write queue, and is decided by the sink itself (`hasLostEvents`) so callers never enumerate its
counters. The outcome of the final flush is reported on stderr, never claimed in the event.

The default `--log=memory` keeps a bounded in-process buffer. `--log=file` adds a per-process JSONL
sink with exclusive segment creation, private file modes, rotation, retention, and a best-effort
directory target; `--log=off` disables optional retention. File writing is asynchronous and
best-effort: sink failures degrade to memory with bounded stderr warnings and never block or replay
business work. No exporter, collector or remote endpoint exists. OpenTelemetry remains disabled.

### Local Event Reader and Operation Chains (#15)

`src/observability/event-reader.ts` is the shared internal read boundary for #15 and #16.
`LocalEventReader.readLocalEvents(EventReadScope, EventSelector, signal?)` returns version 1
`LocalEventSnapshot`: validated events, source (`off`, `memory`, `file`, `mixed`), status,
cutoff, conflicts, bounded issues, coverage and work counters. Scope is host-created process/session;
selectors are callId, since/until and sequence cutoff. The MCP adapters never accept a caller's
process/session/owner or filesystem path. Ordinary diagnostic selection can use this reader directly
without reconstructing chains. Public exports live in `src/observability/index.ts`.

Memory is preferred. Only enabled file logging and an evicted prefix permit current-session disk
supplementation. The writer provides at most two trusted segment identities captured from its open
creation handles, plus directory identity; filenames/header namespace are not event process identity.
The reader never enumerates other files or invokes cleanup. POSIX checks private owner/modes, link
count, lstat type/identity, NOFOLLOW/NONBLOCK open, opened fstat and directory identity. Replacement,
symlink, FIFO/device and permission anomalies fail closed. Windows currently disables disk
supplementation because this code cannot establish equivalent reparse-point authority; memory
continues to work. Local files remain mutable evidence, not tamper-proof audit records.

An offline **trusted internal caller**, not an MCP client, can supply an independently authorized
`EventFileSource`, a recorder with the authorized historical processId and an explicit
`historicalCutoff`. This does not discover or authenticate old files for the caller, nor grant any
current connection access to prior sessions. Unknown schemas are rejected, while additive v1 fields
are optional and old missing facts stay unknown. File content must pass the fixed event validator;
unknown fields/prototype keys, malformed/oversized records, numeric overflow and partial tails
produce bounded diagnostics. No raw line/path/context is exposed to model output.

Reader limits are 2 files, 8 MiB total bytes, 16,384 source events, 4,096 bytes per line and 64 issues.
It streams 16 KiB chunks. Two active I/O reservations and four waiters bound concurrent reads.
A single 500 ms deadline covers queueing and reading. Cancellation removes a waiter immediately.
Active I/O retains its reservation until it settles and handles close. Closed or aborted queries return
unavailable. Processing uses a cooperative 100 ms process-CPU budget (including concurrent process work) and
bounded phases (file processing yields every 32 records); inspection also has a 500 ms wall cutoff. This is not preemption of synchronous
JavaScript or a process RSS ceiling. Coverage reports evictions, sink state, observed sequence
intervals, source truncation and selection independently. EOF never establishes complete history.

`src/chains/reconstruct.ts` is pure: it validates, canonicalizes and deduplicates observations,
then joins call → operation → attempt/approval only by explicit host identity and typed parents
within process/session/instance boundaries. Iterative traversal has depth 8 and the reader's node
bound. Reordering input does not change results. Conflicting IDs/sequence, contradictory ownership,
cycles and orphan parents are quarantined/marked; no source priority or last-write-wins creates
success. Process sequence gives observed record order, not cross-process order or business data
dependence. Identical API parameters are distinct operations; attempt ordinals alone express retries.
Discovery/resource/query events never become business operations or attempts.

Dispatch/outcome/termination reuse existing execution fields. Derived `serviceOutcome` separates
success, failure, business_error and unknown. Approvals retain policy/capability/decision/consume,
without forms/state/nonces. Accepted approval never proves dispatch. Missing terminal, ambiguous
socket or an absent log never establishes not-dispatched; a start alone is unknown, not a claim of
live execution. Calls aggregate observed_success/failed/partial/unknown while preserving each
operation's own facts. Counts are explicitly observed; unseen operations may exist. Completeness
(`observed-complete`, `partial`, `conflicted`) concerns available lifecycle evidence, not durable WAF
state. An observed business error does not prove rollback; success does not independently verify
remote effects. No request/response body or before/after state is retained, so no diff is generated
and no extra fetch is performed.

Minimal additive v1 emitters provide canonical authorized operation key hashes, failure source/stage,
optional host-bound call instance and `operation.delivery`. Delivery observers belong to the exact
host result, are once-only, never serialized to the guest, and cannot alter execution if they throw.
`bridge_submitted` and `output_submitted` report host handoff; `response_discarded` preserves
upstream facts after bridge/budget abandonment. None proves model receipt. A later script/output
failure never rewrites an earlier successful operation. Resource events have no operation provenance
unless their actual explicit relationship supports it; no resource URI/body is retained.

`src/chains/inspector.ts` is connection-owned. `ChainInspector.query(unknown, signal?, defaultInstance?)`
strictly validates list/read queries, repeatedly checks passive current manager authority, and filters
instances/authorized canonical operations **before** counts, summaries, evidence references, times
or pagination. Passive authority covers at most 64 instances / 16,384 index entries; above this
bound queries are unavailable, without discovering or contacting an instance. Missing/denied/closed/
expired/other-session queries share unavailable. Call lifecycle/termination/output metadata appears
only for a provably single-instance host-bound call; other views use `unattributed_scoped`.
No filtered instance name, ID, count, parent edge or file metadata is rendered. `observationBoundary` reports the last selected visible event before the internal reader cutoff (not wall-clock completeness); lists also return the selected time window. Explicit valid call-owned resource activity is counted separately as auxiliary records only when its single-instance ownership is provable, otherwise that count is omitted. Descriptors resolve
only through the current authorized index. Output is minimized and passed through business redaction.

Code `chain.list/read` and conventional `operation_chain` use this inspector and shared formatter.
Code keeps three MCP tools. Conventional adds one reserved fixed tool, using strict list/read input
union and existing execution limiter; generated names reserve it. Default list/read size is 5,
maximum 20 calls / 10 operations, list window 24 hours / maximum 7 days. Details prioritize unknown
and failed operations; per operation output caps attempts 8, approvals 4 and evidence 12 and reports
omitted counts. Results cap at 48 KiB (40,000-byte page target). These pages never create #13 resources;
Code executions querying chains skip final resource admission to avoid assigning a multi-instance
view to a single resource owner. Existing artifact behavior is otherwise unchanged.

Cursors use a per-connection AES-GCM key, expire in 60 seconds, bind query/authority, normalized
visible membership, cutoff, offset and complete ordering key. They have no stored cache. New events
above cutoff do not alter a page; changed evidence below cutoff, retention or permission changes
invalidate it. A truncated scan offers no continuation. Pagination/display limits remain separate
from evidence completeness. Code queries cap at 8 / execution, 2 pending and 256 KiB cumulative
responses within existing host-call/time/response budgets. Querying reads no credentials, sends no
business HTTP, asks no approval and creates no business operation; query calls without operations
are excluded from lists. Repeated reads do not append to the chain being inspected.

### Local diagnostics (#16)

`LocalDiagnostics.extract(instance, selector?, signal?)` returns a version 1 report with source,
current runtime and capability metadata, up to 20 observed facts, missing-evidence markers and
separate troubleshooting hints. Reports have a 12 KiB limit after diagnostic redaction. The selector
accepts `area` (startup, discovery, transport, validation, permissions or execution), an opaque
`callId`, and inclusive `since` and `until` UTC timestamps with milliseconds. Uncertain results take
priority, with newest facts first within each group.
No operation-chain reconstruction, approvals, output resources or persistent logs are required.

Only this reader view admits process startup and host notices, and discovery for one selected
instance. A host STDIO warning does not identify an HTTP or SSH failure. The transport field describes
the configured route. Calls must belong to this connection and instance. The extractor checks parent
IDs, mixed ownership and current operation authority across the retained call before applying time
and area filters. A local pre-dispatch refusal can contribute a generic category. An authorized start
without a terminal observation preserves unknown dispatch and outcome. Check the outcome before retrying.
The report omits operation identifiers, payloads, names, addresses and raw error text.

Discovery failures can be inspected without reconnecting. The reader cannot recover errors before
logging starts, including early CLI validation failures. Logging off, retention loss, incomplete
records and selection limits can leave evidence unavailable or partial. The selected process and
session come from the host. There is no caller-selected file, replay or cross-session lookup.

### Local feedback drafts (#17)

Both adapters use one connection-owned `FeedbackDrafts` service. Conventional `feedback` shares the
local tool limiter. Code Mode exposes `feedback.draft` only inside `execute` and binds it to the
outer instance. Each execution permits four draft calls with two pending, charged against existing
host-call, time and response budgets. Draft use disables final output resource admission for that
execution. Drafting performs no instance initialization, business request, approval or submission.

The strict input accepts a kind and an optional diagnostic selector. Only conventional mode accepts
an instance in the draft input. Omitted diagnostics skip the reader. A missing or ambiguous target
produces a template with unavailable evidence. A requested summary uses at most three distinct
fixed observations, preserving uncertainty first, plus host package, SDK and Node major versions and
tool mode. Call IDs, timestamps, counts, routes, status codes, free text, raw events and operator
identities stay out of the public projection. The full 4 KiB result must pass diagnostic redaction
unchanged. The GitHub URL is constant and contains no query parameters. The outer MCP result and
text added by a model or human remain outside this public projection and need manual review.

### Component boundaries

1. **CLI & Environment Boundary (`src/cli/config.ts`)**
   - Tokens are resolved exclusively from `process.env[tokenEnv]` (default `SAFELINE_TOKEN`).
   - Direct `http://` is permitted only for loopback hosts (`127.0.0.0/8`, `localhost`, `::1`); remote HTTP requires an SSH tunnel.
   - URLs containing queries, fragments, or userinfo (`user:pass@`) are rejected at startup.

2. **Swagger / OpenAPI Untrusted-Input Boundary (`src/openapi/`)**
   - Discovers `/swagger/doc.json`, parses `/swagger/index.html` / `swagger-initializer.js` statically (trying all same-origin JSON candidates in order), or falls back to `/openapi.json` / `/v3/api-docs` (never executes remote scripts or fetches cross-origin URLs).
   - Rejects any external `$ref` (non-`#/`) before `swagger2openapi` runs (`resolve: false`, `resolveInternal: false`).
   - Normalizes `basePath` + `:param` -> `{param}`, preserves boolean schemas (`true`/`false`) and `$ref` sibling conjunctions, supports `2xx`/`2XX`/`default` responses, breaks circular `$ref`s, caps `$ref` depth at `8`, structural nesting at `32`, raw doc scan depth at `128`, per-operation expanded nodes at `4,000` and document nodes at `100,000`, isolates broken operations and duplicate canonical paths into bounded `stderr` warnings, and strips control/bidi characters from descriptions.
   - Preserves supported parameter metadata (`description`, `required`, examples/defaults, deprecation, `style`/`explode`/`allowReserved`, Swagger `collectionFormat`, and JSON parameter content), request media types, and response status/header/schema declarations. Cookie parameters and unsafe/unsupported serializations remain unsupported with explicit warnings or deterministic local failures; no operation enters the whitelist by discovery alone.
   - Holds one authoritative `OpenApiIndex` per instance in memory only (no disk cache across restarts), deriving `catalog()`, `operation()`, `schema()`, `availableOperations`, and `RequestGuard` validation from that single index.

3. **Static Whitelist & Request Guard (`src/security/`)**
   - 256 SafeLine operations are explicitly classified as `readonly`, `full`, or `denied` in `src/security/whitelist.ts`: the 236 `v9.4.7` operations plus 20 historical operations audited for cross-version compatibility (see [API Audit](api-audit.md)).
   - The count is a cross-version audit total. An instance exposes only the intersection of its own live Swagger document and the whitelist, so each instance surfaces only the operations its own version declares; no version number, path alias, or method translation is used at runtime.
   - Unknown paths/methods are denied by default; auth, token, user, TOTP, license, private-key certificate, SSRF, and raw binary download endpoints are denied in all modes.
   - `validateAndPrepareRequest()` rejects full URLs, query/fragment injection in `path`, backslashes, `%2f`, `%5c`, `%00`, `%25` double encoding, raw and decoded dot-segments unconditionally, control characters, and forbidden headers (`X-SLCE-API-TOKEN`, `Authorization`, `Cookie`, `Host`, `X-HTTP-Method-Override`, etc.) before `Ajv2020` validates typed path/query/body schemas (supporting OpenAPI 2.0/3.0/3.1 dialects: boolean schemas, Draft-04 boolean exclusive bounds, Draft-07 tuple/dependencies translation, OAS 3.1 `prefixItems`, `$defs`, `dependentSchemas`, `dependentRequired`, `unevaluatedProperties`, `nullable`, union `type` arrays, formats, and canonical enum deduplication).
   - `src/security/parameter-serialization.ts` is the shared query/path/header validator and wire encoder. Query values are percent-encoded once by the guard and appended verbatim by the transport; ambiguous numeric strings and arbitrary objects are not coerced. Supported styles and local null/empty-array semantics are documented in the bilingual README.

4. **QuickJS WASM Sandbox (`src/codemode/`)**
   - Model-supplied JS runs inside `@earendil-works/pi-codemode` (`quickjs-wasi` inside a Node `worker_threads` Worker), never via host `eval`, `new Function`, or `node:vm`.
   - Each call spawns a fresh stateless sandbox (`store` is never persisted) and closes it in `finally`.
   - A Worker reservation can be claimed only once. Cancellation or release before launch prevents a delayed WASM load from starting a Worker with a reassigned slot. After launch the slot stays occupied until the Worker exits.
   - Code Mode host errors use pi-codemode's public `start()` / `deliver()` `properties` to expose sanitized `Error.detail` to caught guest requests. Host responses are applied in call order using sequence/`onIdle()` bookkeeping, while HTTP requests execute concurrently; slower leading calls can delay later result delivery without changing observed request outcomes. Uncaught failures are attributed only when the current host Error's name/message and sequence match; script-created values cannot manufacture trusted execution details.
   - Execute-only `runtime.sleep()` uses cancellable host Node timers and `runtime.budget()` returns a read-only snapshot. Monotonic host time controls deadlines and wait accounting; the deterministic guest clock advances only through ordered result delivery. Parallel waits reserve their requested duration against the shared wait budget, then charge observed monotonic elapsed time. Completion, timeout, cancellation, or termination aborts pending waits and requests, removes bridge listeners, and releases queue/Worker resources without enabling guest timers or background execution.
   - `catalog()`, `operation()`, and `schema()` recursively redact configured secrets and credential patterns before discovery metadata reaches the guest. Catalog filtering uses the same redacted catalog entries, so match counts cannot confirm a redacted value. Execution continues to use the authoritative index.
   - Enforced limits: `timeoutMs = 60_000`, `memoryLimitBytes = 64 MiB`, `64 KiB` code cap, global pool max `4` workers with bounded async FIFO queueing (`WorkerPool.reserve()`, `maxQueueLength = 32`, `waitTimeoutMs = 30_000`) and actual-exit tracking via `onWorkerStarted()`, per-execute `50` API calls / `4` active HTTP requests with bounded FIFO admission / `100` waits / `15s` wait sub-budget / `256` total and `64` pending host calls / terminal `16 MiB` cumulative decompressed response cap (charged during streaming across both successful and failing responses), and O(N) generic structured truncation at `24,000` chars / `65,536` UTF-8 bytes (`120,000` chars / `262,144` bytes hard cap even when `truncate: false`) with RFC 6901 JSON Pointer `truncationInfo.cuts`.
   - `executionSummary` is collected only from host admission, dispatch, transport outcome, and completion facts. Its categories satisfy `requested = succeeded + failed + unknown + unsettled`; `notDispatched = requested - dispatched - unknownDispatch`, and HTTP retries affect only `httpAttempts`. `unknownDispatch` preserves transport uncertainty without claiming either dispatch or confirmed local non-dispatch. The summary freezes at the completion boundary before non-cooperative late host promises can settle. Normal unawaited calls remain `unsettled`; at termination dispatched unfinished calls are `unknown`, and queued calls are not dispatched. Guest logs never supply these facts.

5. **Host Transport & SSH Boundary (`src/transport/`)**
   - `X-SLCE-API-TOKEN` and `Accept-Encoding: gzip, x-gzip, identity` are controlled solely in the host HTTP client; configured secrets and credential patterns (`Bearer`, JWTs, `password=`, `api_key=`, `token=`, `secret=`) are scrubbed from upstream response payloads, sandbox outputs, `truncationInfo`, logs, warnings, and errors via `src/security/redact.ts`.
   - Per-instance keep-alive `HttpAgent`, `HttpsAgent`, `TunneledHttpAgent`, and `TunneledHttpsAgent` reuse connections across direct HTTP/HTTPS and SSH-tunneled HTTP/HTTPS without cross-instance sharing, and `close()` aborts queued requests and retry backoffs before destroying pooled sockets and SSH channels.
   - Streaming `gzip`/`x-gzip`/`identity` decompression enforces `4 MiB` per-response caps on both compressed `wireBytes` and decompressed `rawBytes` mid-stream, rejecting unknown or corrupted encodings non-retryably.
   - SafeLine management endpoints commonly wrap responses in `{ data, err, msg }` (and paginated lists in `{ data: { data, total }, err, msg }`); non-empty `err` strings with HTTP `200` raise `SafeLineHttpError`, whereas `{ err: null, msg }` succeeds.
   - Both plain object and non-empty string `err` values are recognized as confirmed SafeLine business failures; `err: 0`, `false`, `null`, and `""` are successful data. Other business object shapes remain data rather than inferred errors.
   - Non-2xx responses are read within the same compressed/decompressed streaming limits before raising `SafeLineHttpError`. Its SDK-independent `detail` carries safe execution facts (`source`, `stage`, `dispatch`, `outcome`, `status`, selected `upstream` diagnostics, and `retry`). Only bounded JSON/plain-text fields, delta-seconds `Retry-After`, `X-Request-Id`, and `CF-Ray` may be selected; raw bodies, HTML, stacks, URL/query credentials, and arbitrary headers are never forwarded.
   - `dispatch` describes observable transport lifecycle rather than request counts. A dispatched write with a non-2xx response or interrupted response has `outcome: "unknown"` and unsafe/unknown replay guidance; no rollback, successful write, or safe replay is inferred. `requestCount` counts calls to the host request API, while `httpAttempts` records actual HTTP attempts. Neither counts resource reads.
   - SSH tunnels use `ssh2.Client.forwardOut()` directly into Node `http`/`https`/`tls.connect` (passing `host` for literal IP SAN verification and `servername` for DNS SNI, preserving TLS cert verification unless per-instance `--insecure` is set), without opening local listening ports or remote shells.
   - When `--ssh-key` is omitted, `SshTunnelManager` probes `SSH_AUTH_SOCK` reachability (`isAgentSocketReachable()`) and constructs an ordered `ssh2` `authHandler` (reachable agent first, then readable `~/.ssh/id_{ed25519,ecdsa,rsa}`) so unrelated agent keys or stale sockets still fall back to default keys.
   - SSH host keys must match an explicit `--ssh-fingerprint` (`SHA256:...`) or check every entry across configured `known_hosts` files (plain, `[host]:port`, hashed `|1|...`, giving `@revoked` priority over earlier trusted entries); unknown hosts are never auto-trusted.
   - HTTP `GET` retries at most once on transient socket/connect failures; write methods (`POST`/`PUT`/`DELETE`/`PATCH`) never auto-replay.

6. **Conventional Tool Adapter (`src/conventional/`, `src/server/conventional-server.ts`)**
   - Runs only after `InstanceManager.initializeAll()` so it sees the same authoritative `OpenApiIndex` and permission-visible operation set used by Code Mode.
   - The SDK-independent aggregation layer keys tools by normalized `HTTP method + path`, registers the union once, generates stable names with a short operation-key hash, and merges practical permissive schemas while retaining each instance's original schema for execution validation. Published schemas recursively normalize nested OpenAPI `nullable` and boolean exclusive bounds into valid JSON Schema 2020-12.
   - Availability descriptions compare positive and negative wording by UTF-8 byte length and ignore instances whose documents did not load, so unknown state is not reported as unsupported. Parameter notes are restricted to instances that support the operation.
   - The MCP SDK layer is a thin low-level `Server` adapter that emits native JSON Schema tool definitions, requires explicit `instance` selection for multi-instance deployments, and maps arguments back to the existing `InstanceManager.executeOperation()` path.
   - Conventional execution reuses `validateAndPrepareRequest()` (including declared-header validation), path binding/encoding, whitelist and permission checks, host transport, timeout/cancellation, redaction, and structured output limits. It verifies the guard still resolved the operation key bound at registration before transport, so a path value cannot substitute a different literal route. It has no JavaScript worker; bounded concurrency (4 active, 32 queued) and a 4 MiB tool-argument cap replace the sandbox-specific limits.
   - Shared parameter examples/defaults and non-default serialization hints are bounded, and the conventional adapter recursively applies configured secret redaction to the complete published definition before `tools/list` registration.
