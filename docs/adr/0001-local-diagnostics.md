# ADR 0001: Bounded local diagnostics and shared redaction

Date: 2026-12-16. Status: accepted and implemented in PR #32 (merged as `7810ca4`).

This records the implementation decision and a retrospective dependency evaluation for
[#9](https://github.com/ZeyrMe/SafeLine-MCP/issues/9) and
[#12](https://github.com/ZeyrMe/SafeLine-MCP/issues/12). The comparison was completed after the
initial implementation; it is not evidence of a selection exercise performed beforehand.

## Decision

Keep one SDK-independent redaction policy, validated host event shapes, a bounded memory buffer,
and a local JSONL sink built on Node's filesystem APIs. Reuse the MCP SDK's existing Logger
warning hook, with fixed diagnostic metadata and stderr text. Keep SDK OpenTelemetry disabled.
No runtime dependency or lockfile change is required relative to `main` at `c8af7e592275`.

The decisive requirements are free-text and known-secret matching across business boundaries,
descriptor-based traversal that never calls accessors or `toJSON`, strict processing budgets,
and file behavior that preserves exclusive process ownership and bounded shutdown. A logging
library would still need application-specific validation, correlation, loss accounting and
storage guards. Retaining custom code also means this project owns its maintenance and security
tests; zero new packages does not make that code risk-free.

## Alternatives and evidence

Package metadata below was read from the public npm registry on 2026-12-16. Versions are the
registry's `latest` at that time, not recommendations to install. Direct dependency counts exclude
peer, optional and transitive dependencies; they measure manifest surface, not installed size.
Release dates are maintenance signals, not proof of quality or abandonment. Candidate packages
were not installed or benchmarked, and no claim of being faster than them is made.

| Candidate                                                                           | Version / release date | License / direct dependencies | Fit and remaining work                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------- | ---------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Pino](https://github.com/pinojs/pino/blob/main/docs/redaction.md)                  | 10.4.0 / 2026-10-02    | MIT / 11                      | Mature structured logger with configured path redaction. Its case-sensitive paths do not replace free-text matching, encoded known secrets or bounded traversal. Event validation and guarded rotation would still be ours.                                   |
| [@pinojs/redact](https://github.com/pinojs/redact)                                  | 0.4.0 / 2025-10-14     | MIT / 0                       | Current Pino dependency; selective cloning avoids mutation. It shares unaffected references and targets configured paths, so it does not replace our full boundary contract.                                                                                  |
| [fast-redact](https://github.com/davidmarkclements/fast-redact)                     | 3.5.0 / 2024-03-19     | MIT / 0                       | Documented fast path redaction, using mutation/restore and compiled configuration. It would need trusted static paths plus our clone, budget and free-text layer.                                                                                             |
| [Winston](https://github.com/winstonjs/winston)                                     | 3.19.0 / 2025-12-07    | MIT / 11                      | Flexible levels and transports; introduces a general logging stack while our inputs are a small closed event union.                                                                                                                                           |
| [winston-daily-rotate-file](https://github.com/winstonjs/winston-daily-rotate-file) | 5.0.0 / 2024-02-09     | MIT / 4                       | Supports size/date rotation and retention with an audit file. Safe directory checks, process ownership, bounded queue/drain and loss reporting still need integration. Filesystem errors require an error listener.                                           |
| [rotating-file-stream](https://github.com/iccicci/rotating-file-stream)             | 4.0.0 / 2026-11-11     | MIT / 0                       | Strongest lightweight rotation candidate; supports size/count limits and private modes on Node >=22. Its stream API still needs our event admission, per-process exclusivity and failure/shutdown semantics. Revisit if maintenance of the custom sink grows. |
| [OpenTelemetry Node SDK](https://github.com/open-telemetry/opentelemetry-js)        | 0.302.0 / 2026-12-02   | Apache-2.0 / 24               | Can run locally with a custom processor/exporter. Adds provider/context lifecycle and many packages; raw attributes and propagated metadata need sanitization before collection. It does not replace business operation/HTTP-attempt outcome facts.           |

Registry evidence is reproducible at `https://registry.npmjs.org/<package>/<version>` (URL-encode
scoped names). Pino's redaction guide still describes `fast-redact`, while its 10.4.0 manifest
depends on `@pinojs/redact`; this evaluation uses the manifest for dependency identity and treats
published benchmark figures as upstream claims, not measurements of this project.

All candidate licenses are compatible in principle with this Apache-2.0 project; adopting one
would still require checking its resolved transitive licenses, advisories, provenance and the
repository's release-age/install-script policies. This evaluation did not run a security audit
of packages that are not installed. Current package and lockfile equality establishes zero new
resolved runtime dependencies, not universal supply-chain safety.

Path redaction offers precise low-overhead matching when keys are known, but misses credentials
inside unknown free-text fields. Broader detectors can erase useful WAF attack examples or
placeholder text. Our tests therefore pair credential canaries with positive WAF fixtures and
bounded malformed inputs. The supported encodings and remaining false-negative cases are listed
in the [architecture](../architecture.md#shared-redaction-and-local-diagnostics-9--12) and bilingual
README. We do not infer personal-information sensitivity from every IP address or domain.

## Native SDK coverage and deliberate gaps

Checked against the installed `@modelcontextprotocol/server` 2.5.0 declarations and bundled source:

- `SdkLogger` exposes optional `debug` and `warn`, separate from MCP protocol logging. Code Mode
  maps native `warn` callbacks to `host.diagnostic: sdk.warning` and fixed stderr text; arguments
  are discarded without serialization. `tests/observability/server-events.test.ts` triggers a real
  SDK registration warning containing a credential canary and checks both destinations.
- SDK debug arguments are discarded. There is no native `error` logger method in this version;
  `sdk.error` is a reserved event category, not an assertion of collected error coverage.
  `serveStdio.onerror` maps separately to fixed `transport.warning` events. The low-level
  conventional server has no configured high-level Logger and uses that same wire error path.
- Native OTel instrumentation already covers MCP request/notification spans, duration histograms,
  protocol/tool names and error status, and can extract/inject propagated trace metadata. Enabling
  a provider would require an explicit policy for attributes, errors, traceparent/tracestate and
  baggage, plus STDIO-safe local export. Console exporters are unsuitable for JSON-RPC stdout.
- Local-only OTel is feasible, but it still requires a custom sanitized event/export path for
  rejected operations, retry attempts, unknown write outcomes and sandbox budgets. We retain
  host-generated IDs instead of trusting client propagation. Current fields express matching
  concepts (method, status, bytes, duration and parent), but use a versioned application schema
  with microsecond durations; they are not advertised as OTel spans or standard trace IDs.
- Both servers explicitly pass `openTelemetry: false`; no provider, auto-instrumentation or
  exporter is installed. Custom lifecycle events do not duplicate an enabled native span stream.
  No diagnostics endpoint or remote submission exists. The network fixture tests exercise only
  the configured fixture SafeLine origin; this is not an operating-system network audit.

## Cost, consequences and reconsideration

The [measured baseline comparison](../testing-and-performance.md#observability-overhead-9--12)
shows that stronger business redaction costs measurable CPU, while bounded local event retention
adds a smaller per-call cost in the event fixture. File admission and final drain are measured
separately; enqueue latency is not durable write latency. Existing performance gates remain in
force. No end-to-end production latency or universal false-positive rate is claimed.

Reconsider a library when profiling identifies a bottleneck it can remove while passing the same
boundary tests, or when additional transports/rotation requirements outweigh the adapter cost.
Reconsider native OTel if users need interoperable local trace export and a complete sanitization
and propagation policy is approved. Adding diagnostic extraction (#16) or feedback (#17) alone
does not authorize remote export or raw payload retention.
