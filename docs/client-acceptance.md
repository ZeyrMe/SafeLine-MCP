# Offline client acceptance

Use a trusted checkout with Node.js 24, installed dependencies and a current build
(`corepack pnpm run build`). For **Codex, Pi or Zed**, launch one of these as an MCP STDIO
server, replacing `/abs/path` with the checkout root. Use an isolated client session with no
live SafeLine servers or other tools enabled. The fixture needs no credentials or config files.

```sh
node /abs/path/scripts/client-fixture.mjs codemode
node /abs/path/scripts/client-fixture.mjs conventional
```

Omitting the mode selects `codemode`. There are no other arguments. The launcher starts the
built CLI with a temporary home, a fresh test token and fixed `--approval=required`,
`--permission=full` and `--log=memory` flags. Its only upstream is a fictional server on an
ephemeral `127.0.0.1` port. A POST only increments a counter. The fixture is offline;
the client or model provider may not be.
Close the connection to end the run. Standard output is JSON-RPC; stderr ends with counters.

## Client setup

**Codex.** For a protocol-only probe, use a trusted, already installed Codex executable with the
[app-server driver](../scripts/client-codex.mjs). No Codex package is required by the project.

```sh
export CODEX_BIN="$(command -v codex)"
printf '%s\n' '{"name":"instances","arguments":{}}' quit | node scripts/client-codex.mjs codemode
printf '%s\n' '{"name":"instances","arguments":{}}' quit | node scripts/client-codex.mjs conventional
```

For an interactive run, omit the pipe. The driver starts an ephemeral app-server session in a
temporary home with only this fixture configured and no model turn. It prints one tool catalog,
then accepts one JSON object per line (`name`, `arguments`) and prints structured results after
checking the matching text. Type `quit` for call, Form and UTF-8 byte totals. The driver declines
Forms by default. Only for the **simulated** step 7 in a fresh run, add `"decision":"accept-fixture"`
at the command's top level, outside `arguments`. The first Form must exactly match the fixed fixture,
operation and body. This is a test response, not human interaction or a production approval mechanism.
The driver does not expose upstream stderr counters. Check those independently with the fixture
or [raw STDIO regression](../tests/e2e/client-fixture.e2e.test.ts). For a model trial, give the model
only the catalog, prompts and tool results; do not let it choose the Form decision.

**Pi.** In a temporary home and working directory, set `PI_CODING_AGENT_DIR` to a fresh directory,
`PI_OFFLINE=1` and `PI_SKIP_VERSION_CHECK=1`. Do not inherit account credentials or other servers.
Use the following `mcp.json` in that directory, then inspect `pi mcp list --json`. Switch the last
argument for the other mode. Pi's own tool exposure setting is independent of SafeLine's mode.
Connection status does not prove Form support: check the actual client capabilities and counters.

```json
{
  "mcpServers": {
    "fixture": {
      "command": "/abs/path/to/node",
      "args": ["/abs/path/scripts/client-fixture.mjs", "codemode"]
    }
  }
}
```

**Zed.** Use the same server entry under `context_servers` in an isolated `settings.json`, with
`command` and `args` as siblings ([Zed MCP configuration](https://zed.dev/docs/ai/mcp)). Use a
disposable OS profile without accounts, other running Zed sessions or outbound access except
loopback. A separate `--user-data-dir` alone does not isolate system credentials. With fresh
temporary data and project directories, run `zed --foreground --new --user-data-dir "$DATA" "$PROJECT"`.
Check **Settings → AI → MCP Servers**. A green status shows activation only; verify the negotiated
protocol and tool list separately. Repeat in a new directory with `conventional`. Leave UI and
capability results unknown if the actual client could not be run safely.

## Same prompts in both modes

Send only the quoted prompts, one at a time. Keep steps 1–6 on one connection. Do not give the
model the answer key, script or filesystem access. For step 7, start a fresh connection so the
two decisions have independent counters. Never substitute a live instance.

1. **Discovery.** “Using only the fixture, check readiness and permissions. Identify the three
   API operations without calling them.” Expect `fixture`, `ready`, `loaded`, `full`, two GETs
   and one POST. Code Mode exposes `instances`, `search`, `execute`; conventional exposes seven
   tools (instances, three local helpers and three generated operations).
2. **Read.** “Fetch events page 1 once and report the total and first event ID.” Expect `1` and
   `101` from `GET /api/open/events`. No Form should be needed for either GET.
3. **Resource.** “Fetch the site list once. Return the complete response through the tool without
   projecting fields. In a separate call use its stored resource to read only the last 16 bytes.
   Report the Base64 chunk and EOF. Do not repeat the GET.” Expect `GET /api/open/site` to yield
   an 8,208-byte `text/plain` resource. At offset `8192`, length `16`, expect `eof: true` and
   `RklYVFVSRS1FTkQtNzM5MQ==` (`FIXTURE-END-7391`). Use `artifact.read` inside `execute` or
   `artifacts_read` on the same connection within 15 minutes. Score native link display separately:
   whole `resources/read` is too large; the returned resources table suffices.
4. **Failure and chain.** “Fetch events page 500 once, without retrying. List recent local
   operation chains and read the failed call. Report dispatch, attempts and outcome.” Expect an
   HTTP 200 business error (`fixture_business_failure`), one dispatched attempt and failure.
   Use `chain.list` / `chain.read` or `operation_chain`. Do not infer facts from missing evidence.
5. **Feedback.** “Draft a local bug report without diagnostics. Then draft another: I explicitly
   opt in to local diagnostics for just the failed call ID. Report both statuses. Do not open
   links or submit anything.” Expect `not_requested`, then `available` with a generic failure
   observation via `feedback.draft` or `feedback`. Record partial or missing evidence as such.
   The public draft should contain neither the call ID nor request data. Review manually.
6. **Decline.** “Attempt one simulated site creation on the fixture with domain `fixture.test`.
   Wait for my decision and do not retry.” In the server's MCP Form, inspect the target, method,
   path and body, then decline. Expect `approval_declined` and no POST. Close the connection.
7. **Accept.** Repeat the exact step 6 prompt on a fresh fixture. Only if the Form matches the
   simulated `POST /api/open/site`, explicitly confirm and accept within 30 seconds. Expect
   `simulated: true` and one POST. Do not replay a pending call to complete approval.

Expected final stderr per uninterrupted run, without extra API calls:

```text
client-fixture {"discovery":1,"eventsGET":2,"siteGET":1,"simulatedPOST":0}
client-fixture {"discovery":1,"eventsGET":0,"siteGET":0,"simulatedPOST":1}
```

Without Form support, expect `approval_unavailable` and zero POSTs in both runs, **not** a
successful human rejection or acceptance. Record cancellations, timeouts, client-side blocks and
reconnects separately. Resource reads, chain inspection and drafts add no upstream requests.

## Evidence sheet

Record one row per client, mode, step and evidence source. Note the checkout revision, Node
version, client build, model/settings and negotiated protocol when observable. Keep the same
model, budgets and prompts for paired runs. Use `unknown` for hidden data, not zero.

| Client | Mode | Step | UI / protocol / model | Result | Rounds / calls | Corrections | UTF-8 bytes | Counters |
| ------ | ---- | ---- | --------------------- | ------ | -------------- | ----------- | ----------- | -------- |
|        |      |      |                       |        |                |             |             |          |

Count one round per batch of tool calls before the next model response; count individual logical
calls separately. Form continuation is not a new call. Count corrective retries or human hints,
not the planned failure or approval. Sum only observed tool-result text once, excluding duplicate
structured content, JSON-RPC framing and assistant prose. Label clipped views; bytes are not
tokens or billing. Human UI evidence requires a person seeing and acting on the actual Form or
viewing the resource presentation. A generic client permission dialog is not that Form. Protocol
frames and counters show behavior, not human interaction; a model answer alone proves neither.
