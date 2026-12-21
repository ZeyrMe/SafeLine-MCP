import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { InstanceManager } from "../instances/manager.js";
import { LOCAL_EVENT_LIMITS, type LocalEventReader } from "../observability/event-reader.js";
import { DEFAULT_MAX_EVENTS } from "../observability/memory.js";
import type { RuntimeEvent } from "../observability/events.js";
import type { SessionScope } from "../observability/context.js";
import { redactValue } from "../security/redaction-policy.js";
import { reconstructSnapshot, summarizeOperations, type ChainOperation } from "./reconstruct.js";

export const CHAIN_QUERY_DESCRIPTION =
  "Inspect observed local API operations after multi-step work. List recent logical calls or read one callId; approval, dispatch, response, delivery and missing evidence are separate. Reads only this connection's authorized instance evidence; never sends HTTP, approves or repeats work. Unknown results require investigation, not replay. Defaults: 5 items, bounded pages, 24h list window (max 7 days), best-effort retention; no bodies or cross-session history. For older evidence after history: recent_memory, list with explicit since/until or read a known callId.";
export const CHAIN_QUERY_SCHEMA = {
  type: "object" as const,
  properties: {
    action: { type: "string", enum: ["list", "read"] },
    instance: { type: "string", maxLength: 128 },
    callId: { type: "string", maxLength: 128 },
    since: { type: "string", format: "date-time" },
    until: { type: "string", format: "date-time" },
    outcome: { type: "string", enum: ["observed_success", "failed", "partial", "unknown"] },
    limit: { type: "integer", minimum: 1, maximum: 20 },
    cursor: { type: "string", maxLength: 4096 },
  },
  required: ["action"],
  additionalProperties: false,
  oneOf: [
    { properties: { action: { const: "list" } }, not: { required: ["callId"] } },
    {
      properties: { action: { const: "read" }, limit: { maximum: 10 } },
      required: ["callId"],
      not: { anyOf: [{ required: ["since"] }, { required: ["until"] }, { required: ["outcome"] }] },
    },
  ],
};
export interface ChainQuery {
  readonly action: "list" | "read";
  readonly instance?: string;
  readonly callId?: string;
  readonly since?: string;
  readonly until?: string;
  readonly outcome?: "observed_success" | "failed" | "partial" | "unknown";
  readonly limit: number;
  readonly cursor?: string;
}
class ChainQueryError extends Error {
  constructor() {
    super("Invalid operation chain query");
    this.name = "ChainQueryError";
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}
function iso(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 24 &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
export function parseChainQuery(value: unknown): ChainQuery {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.getOwnPropertySymbols(value).length !== 0
  )
    throw new ChainQueryError();
  const data: Record<string, unknown> = {};
  const allowed = new Set([
    "action",
    "instance",
    "callId",
    "since",
    "until",
    "outcome",
    "limit",
    "cursor",
  ]);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!allowed.has(key) || !("value" in descriptor)) throw new ChainQueryError();
    data[key] = descriptor.value;
  }
  const action = data["action"];
  if (action !== "list" && action !== "read") throw new ChainQueryError();
  const instance = data["instance"],
    callId = data["callId"],
    since = data["since"],
    until = data["until"],
    outcome = data["outcome"],
    cursor = data["cursor"],
    limit = data["limit"] ?? 5;
  if (
    (instance !== undefined &&
      (typeof instance !== "string" || instance.length < 1 || instance.length > 128)) ||
    (callId !== undefined &&
      (typeof callId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(callId))) ||
    (since !== undefined && !iso(since)) ||
    (until !== undefined && !iso(until)) ||
    (cursor !== undefined &&
      (typeof cursor !== "string" || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor))) ||
    (outcome !== undefined &&
      outcome !== "observed_success" &&
      outcome !== "failed" &&
      outcome !== "partial" &&
      outcome !== "unknown") ||
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > (action === "read" ? 10 : 20) ||
    (action === "read"
      ? callId === undefined || since !== undefined || until !== undefined || outcome !== undefined
      : callId !== undefined)
  )
    throw new ChainQueryError();
  return {
    action,
    limit,
    ...(typeof instance === "string" ? { instance } : {}),
    ...(typeof callId === "string" ? { callId } : {}),
    ...(typeof since === "string" ? { since } : {}),
    ...(typeof until === "string" ? { until } : {}),
    ...(outcome === undefined ? {} : { outcome }),
    ...(typeof cursor === "string" ? { cursor } : {}),
  };
}
interface Cursor {
  readonly query: string;
  readonly fingerprint: string;
  readonly cutoff: number;
  readonly offset: number;
  readonly last: string;
  readonly since: string;
  readonly until: string;
  readonly expires: number;
  readonly recent: boolean;
}
function recentFloor(cutoff: number): number {
  return cutoff - DEFAULT_MAX_EVENTS / 2 + 1;
}

function hasRecentPage(
  events: readonly RuntimeEvent[],
  cutoff: number,
  since: string,
  until: string,
  limit: number,
  authorities: ReadonlyMap<string, { readonly operations: ReadonlyMap<string, unknown> }>,
): boolean {
  const starts = new Set<string>();
  const matches = new Set<string>();
  const floor = recentFloor(cutoff);
  for (const event of events) {
    if (event.callId === undefined || event.seq < floor) continue;
    if (event.eventName === "call.start") starts.add(event.callId);
    if (
      event.eventName !== "operation.end" ||
      event.instanceId === undefined ||
      !starts.has(event.callId) ||
      event.timestamp < since ||
      event.timestamp > until ||
      !event.operationKeyHash ||
      !authorities.get(event.instanceId)?.operations.has(event.operationKeyHash)
    )
      continue;
    matches.add(event.callId);
    if (matches.size > limit) return true;
  }
  return false;
}
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function unavailable(): Record<string, unknown> {
  return {
    status: "unavailable",
    message: "Local chain evidence unavailable for this scope or snapshot.",
  };
}
function counts(
  operations: readonly ChainOperation[],
  auxiliaryRecords?: number,
): Record<string, number> {
  return {
    ...(auxiliaryRecords === undefined ? {} : { auxiliaryRecords }),
    operations: operations.length,
    httpAttempts: operations.reduce((n, op) => n + op.attempts.length, 0),
    approvals: operations.reduce((n, op) => n + op.approvals.length, 0),
    dispatched: operations.filter((op) => op.dispatch === "dispatched").length,
    notDispatched: operations.filter((op) => op.dispatch === "not-dispatched").length,
    unknownDispatch: operations.filter((op) => op.dispatch === "unknown").length,
    observedTerminals: operations.filter((op) => op.end !== undefined).length,
  };
}
function operationSortKey(op: ChainOperation): string {
  return JSON.stringify([
    op.serviceOutcome === "success" && op.completeness === "observed-complete" ? 1 : 0,
    op.evidence[0]?.seq ?? 0,
    op.operationId,
  ]);
}
function canonicalOperationHash(op: ChainOperation): string | undefined {
  const startHash = op.start?.operationKeyHash;
  const endHash = op.end?.operationKeyHash;
  return endHash ?? startHash;
}
function isAuthorizedOperation(
  op: ChainOperation,
  authority:
    | {
        readonly operations: ReadonlyMap<
          string,
          { readonly method: string; readonly path: string }
        >;
      }
    | undefined,
): boolean {
  const hash = canonicalOperationHash(op);
  return hash !== undefined && authority?.operations.has(hash) === true;
}
/** Connection-owned capability. All authorization lookups are passive and repeated per query. */
export class ChainInspector {
  readonly #manager: InstanceManager;
  readonly #session: SessionScope;
  readonly #reader: LocalEventReader | undefined;
  readonly #key = randomBytes(32);
  #closed = false;
  constructor(manager: InstanceManager, session: SessionScope, reader?: LocalEventReader) {
    this.#manager = manager;
    this.#session = session;
    this.#reader = reader;
  }
  close(): void {
    this.#closed = true;
    this.#key.fill(0);
  }
  async query(
    input: unknown,
    signal?: AbortSignal,
    boundInstance?: string,
  ): Promise<Record<string, unknown>> {
    const query = parseChainQuery(input);
    if (this.#closed || signal?.aborted || this.#reader === undefined) return unavailable();
    const started = process.cpuUsage();
    const startedWall = performance.now();
    const name = query.instance ?? boundInstance;
    const authorities = this.#manager
      .getChainAuthorities()
      .filter((authority) => name === undefined || authority.name === name);
    if (authorities.length === 0) return unavailable();
    const authorityKey = digest(
      JSON.stringify(
        authorities.map((authority) => [
          authority.name,
          authority.instanceId,
          [...authority.operations.keys()],
        ]),
      ),
    );
    const queryKey = digest(
      JSON.stringify([
        query.action,
        query.callId ?? null,
        name ?? null,
        query.outcome ?? null,
        query.limit,
        query.since ?? null,
        query.until ?? null,
        authorityKey,
      ]),
    );
    let cursor: Cursor | undefined;
    try {
      if (query.cursor !== undefined) cursor = this.#decode(query.cursor);
    } catch {
      return unavailable();
    }
    if (cursor !== undefined && (cursor.query !== queryKey || cursor.expires < Date.now()))
      return unavailable();
    const until = cursor?.until ?? query.until ?? new Date().toISOString();
    const since =
      cursor?.since ?? query.since ?? new Date(Date.parse(until) - 86400000).toISOString();
    if (
      Date.parse(until) < Date.parse(since) ||
      Date.parse(until) - Date.parse(since) > 7 * 86400000
    )
      throw new ChainQueryError();
    const byInstance = new Map(authorities.map((authority) => [authority.instanceId, authority]));
    const snapshot = await this.#reader.readLocalEvents(
      { processId: this.#session.recorder.processId, sessionId: this.#session.sessionId },
      {
        ...(cursor === undefined ? {} : { cutoff: cursor.cutoff }),
        ...(query.callId === undefined ? {} : { contextCallId: query.callId }),
        preferRecent(events, cutoff) {
          if (cursor !== undefined) return cursor.recent;
          if (query.action !== "list" || query.since || query.until || query.outcome) return false;
          return hasRecentPage(events, cutoff, since, until, query.limit, byInstance);
        },
      },
      signal,
    );
    if (this.#closed || signal?.aborted || snapshot.status === "unavailable") return unavailable();
    const recent = snapshot.coverage.recent === true;
    if (cursor && cursor.recent !== recent) return unavailable();
    const rebuilt = reconstructSnapshot(snapshot, (event) =>
      query.action === "read"
        ? event.callId === query.callId
        : event.timestamp >= since && event.timestamp <= until,
    );
    const visible = rebuilt.chains
      .map((chain) => {
        const operations = chain.operations.filter(
          (op) =>
            op.instanceId !== undefined &&
            byInstance.has(op.instanceId) &&
            isAuthorizedOperation(op, byInstance.get(op.instanceId)),
        );
        const bound =
          chain.start?.instanceId !== undefined &&
          byInstance.has(chain.start.instanceId) &&
          chain.operations.every((op) => op.instanceId === chain.start?.instanceId);
        const auxiliaryRecords = bound
          ? chain.evidence.filter(
              (event) =>
                event.eventName === "resource.activity" &&
                event.parentId === chain.start?.eventId &&
                event.instanceId === chain.start?.instanceId &&
                event.seq > (chain.start?.seq ?? Number.MAX_SAFE_INTEGER),
            ).length
          : undefined;
        const observed = summarizeOperations(operations);
        const outcome =
          observed === "observed_success" &&
          (!bound ||
            chain.end?.outcome !== "success" ||
            chain.completeness !== "observed-complete" ||
            snapshot.status === "partial")
            ? "partial"
            : observed;
        const lifecycle: Record<string, unknown> = bound
          ? {
              callOutcome: chain.end?.outcome ?? "unknown",
              completeness: chain.completeness,
              ...(chain.end?.termination === undefined
                ? {}
                : { termination: chain.end.termination }),
              output:
                chain.output === undefined
                  ? { submitted: "unknown" }
                  : {
                      submitted: true,
                      truncated: chain.output.truncated,
                      dropped: chain.output.dropped,
                    },
            }
          : { status: "unattributed_scoped" };
        const callEvidence = bound
          ? chain.evidence.filter(
              (event) =>
                event.eventName === "call.start" ||
                event.eventName === "call.end" ||
                event.eventName === "output.end",
            )
          : [];
        return {
          callId: chain.callId,
          auxiliaryRecords,
          operations,
          outcome,
          lifecycle,
          callEvidence,
          complete: bound && chain.completeness === "observed-complete",
        };
      })
      .filter(
        (chain) =>
          chain.operations.length > 0 &&
          (!recent ||
            chain.operations.some(
              (operation) => (operation.evidence.at(-1)?.seq ?? -1) >= recentFloor(snapshot.cutoff),
            )),
      );
    const selected = visible.filter((chain) =>
      query.action === "read"
        ? chain.callId === query.callId
        : chain.operations.some((op) =>
            op.evidence.some((event) => event.timestamp >= since && event.timestamp <= until),
          ) &&
          (query.outcome === undefined || chain.outcome === query.outcome),
    );
    if (selected.length === 0) return unavailable();
    const fingerprint = () =>
      digest(
        JSON.stringify([
          snapshot.status,
          snapshot.coverage.truncated,
          selected.map((chain) => [
            chain.callId,
            chain.outcome,
            chain.auxiliaryRecords,
            chain.lifecycle,
            chain.callEvidence,
            chain.operations.map((op) => [
              op.operationId,
              op.dispatch,
              op.serviceOutcome,
              op.delivery,
              op.completeness,
              op.issues,
              op.evidence,
            ]),
          ]),
        ]),
      );
    if (cursor !== undefined && cursor.fingerprint !== fingerprint()) return unavailable();
    let items: { key: string; value: Record<string, unknown> }[];
    if (query.action === "list") {
      items = selected
        .map((chain) => {
          const latest = Math.max(...chain.operations.map((op) => op.evidence.at(-1)?.seq ?? 0));
          return {
            order: latest,
            key: JSON.stringify([latest, chain.callId]),
            value: {
              callId: chain.callId,
              mode: this.#session.toolMode,
              outcome: chain.outcome,
              lifecycle: chain.lifecycle,
              completeness: scopedCompleteness(chain.operations),
              observedCounts: counts(chain.operations, chain.auxiliaryRecords),
              observedStart: chain.operations[0]?.evidence[0]?.timestamp,
              observedEnd: chain.operations.at(-1)?.evidence.at(-1)?.timestamp,
            },
          };
        })
        .sort((a, b) => b.order - a.order || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    } else {
      const operations = selected[0]?.operations ?? [];
      items = [...operations]
        .sort(
          (a, b) =>
            (a.serviceOutcome === "success" ? 1 : 0) - (b.serviceOutcome === "success" ? 1 : 0) ||
            (a.evidence[0]?.seq ?? 0) - (b.evidence[0]?.seq ?? 0) ||
            (a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0),
        )
        .map((op) => ({ key: operationSortKey(op), value: renderOperation(op, byInstance) }));
    }
    const offset = cursor?.offset ?? 0;
    if (offset > 0 && items[offset - 1]?.key !== cursor?.last) return unavailable();
    const page: Record<string, unknown>[] = [];
    let bytes = 0;
    for (const item of items.slice(offset, offset + query.limit)) {
      const size = Buffer.byteLength(JSON.stringify(item.value));
      if (bytes + size > 40000) break;
      bytes += size;
      page.push(item.value);
    }
    if (page.length === 0) return unavailable();
    const currentKey = digest(
      JSON.stringify(
        this.#manager
          .getChainAuthorities()
          .filter((authority) => name === undefined || authority.name === name)
          .map((authority) => [
            authority.name,
            authority.instanceId,
            [...authority.operations.keys()],
          ]),
      ),
    );
    if (currentKey !== authorityKey) return unavailable();
    const nextOffset = offset + page.length;
    const hasMore = nextOffset < items.length;
    const last = items[nextOffset - 1]?.key;
    const nextCursor =
      hasMore && !snapshot.coverage.truncated && last !== undefined
        ? this.#encode({
            query: queryKey,
            fingerprint: cursor?.fingerprint ?? fingerprint(),
            cutoff: snapshot.cutoff,
            offset: nextOffset,
            last,
            since,
            until,
            recent,
            expires: cursor?.expires ?? Date.now() + 60000,
          })
        : undefined;
    const output = {
      status:
        snapshot.status === "partial" ||
        selected.some(
          (chain) =>
            !chain.complete ||
            chain.operations.some((op) => op.completeness !== "observed-complete"),
        )
          ? "partial"
          : "available",
      scope: "current_connection_authorized_instances",
      evidence: "best_effort_scoped_observations",
      remoteEffect: "not_independently_verified",
      observationBoundary: {
        meaning: "last_selected_visible_event_before_reader_cutoff",
        timestamp: selected
          .flatMap((chain) => chain.operations.flatMap((op) => op.evidence))
          .reduce<{ seq: number; timestamp: string } | undefined>(
            (last, event) => (last === undefined || event.seq > last.seq ? event : last),
            undefined,
          )?.timestamp,
      },
      ...(query.action === "list" ? { window: { since, until } } : {}),
      ...(recent ? { history: "recent_memory" } : {}),
      action: query.action,
      ...(query.action === "read"
        ? {
            callId: query.callId,
            outcome: selected[0]?.outcome,
            lifecycle: selected[0]?.lifecycle,
            observedCounts: counts(selected[0]?.operations ?? [], selected[0]?.auxiliaryRecords),
          }
        : {}),
      items: page,
      hasMore,
      display: hasMore ? "paged" : "complete",
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(hasMore && nextCursor === undefined ? { continuation: "unavailable" } : {}),
    };
    const safe = redactValue(output, "business", { secrets: this.#manager.secretRefs });
    const cpu = process.cpuUsage(started);
    if (
      !isRecord(safe) ||
      Buffer.byteLength(JSON.stringify(safe)) > 48 * 1024 ||
      cpu.user + cpu.system > LOCAL_EVENT_LIMITS.workMs * 1000 ||
      performance.now() - startedWall > LOCAL_EVENT_LIMITS.wallMs ||
      signal?.aborted ||
      this.#closed
    )
      return unavailable();
    return safe;
  }
  #encode(cursor: Cursor): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(cursor), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
  }
  #decode(token: string): Cursor {
    const bytes = Buffer.from(token, "base64url");
    if (bytes.length < 29 || bytes.length > 3072) throw new ChainQueryError();
    const decipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const value: unknown = JSON.parse(
      Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
    );
    if (!isRecord(value)) throw new ChainQueryError();
    const item = value;
    const query = item["query"],
      fingerprint = item["fingerprint"],
      cutoff = item["cutoff"],
      offset = item["offset"],
      last = item["last"],
      since = item["since"],
      until = item["until"],
      recent = item["recent"],
      expires = item["expires"];
    if (
      typeof query !== "string" ||
      typeof fingerprint !== "string" ||
      typeof last !== "string" ||
      !iso(since) ||
      !iso(until) ||
      typeof recent !== "boolean" ||
      typeof cutoff !== "number" ||
      !Number.isSafeInteger(cutoff) ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      offset > 16384 ||
      typeof expires !== "number" ||
      !Number.isSafeInteger(expires)
    )
      throw new ChainQueryError();
    return { query, fingerprint, cutoff, offset, last, since, until, expires, recent };
  }
}
function scopedCompleteness(operations: readonly ChainOperation[]): string {
  return operations.some((op) => op.completeness === "conflicted")
    ? "conflicted"
    : "partial_scoped";
}
function renderOperation(
  op: ChainOperation,
  authorities: ReadonlyMap<
    string,
    { name: string; operations: ReadonlyMap<string, { method: string; path: string }> }
  >,
): Record<string, unknown> {
  const authority = op.instanceId === undefined ? undefined : authorities.get(op.instanceId);
  const descriptor = authority?.operations.get(canonicalOperationHash(op) ?? "");
  const refs = new Map(op.evidence.map((event, index) => [event.eventId, `e${index + 1}`]));
  const attempts = op.attempts.slice(0, 8).map((attempt) => ({
    ordinal: attempt.ordinal,
    dispatch: attempt.dispatch,
    ...(attempt.status === undefined ? {} : { status: attempt.status }),
    ...(attempt.errorKind === undefined ? {} : { errorKind: attempt.errorKind }),
    completeness: attempt.completeness,
    evidenceRefs: attempt.evidence.map((event) => refs.get(event.eventId)),
  }));
  const approvals = op.approvals.slice(0, 4).map((approval) => ({
    approvalId: approval.approvalId,
    policy: approval.policy,
    capability: approval.capability,
    decision: approval.decision,
    consumed: approval.consumed,
    completeness: approval.completeness,
    evidenceRefs: approval.evidence.map((event) => refs.get(event.eventId)),
  }));
  return {
    operationId: op.operationId,
    instance: authority?.name,
    operation: descriptor ?? { method: op.method, descriptor: "unavailable" },
    observedStart: op.start?.timestamp,
    observedEnd: op.end?.timestamp,
    dispatch: op.dispatch,
    outcome: op.end?.outcome ?? "unknown",
    serviceOutcome: op.serviceOutcome,
    delivery: op.delivery,
    completeness: op.completeness,
    issues: op.issues,
    ...(op.end?.status === undefined ? {} : { status: op.end.status }),
    ...(op.end?.source === undefined ? {} : { source: op.end.source }),
    ...(op.end?.stage === undefined ? {} : { stage: op.end.stage }),
    ...(op.end?.errorKind === undefined ? {} : { errorKind: op.end.errorKind }),
    ...(op.end?.termination === undefined ? {} : { termination: op.end.termination }),
    reportedHttpAttempts: op.end?.httpAttempts,
    observedCounts: { attempts: op.attempts.length, approvals: op.approvals.length },
    attempts,
    approvals,
    omitted: {
      attempts: op.attempts.length - attempts.length,
      approvals: op.approvals.length - approvals.length,
    },
    evidence: op.evidence.slice(0, 12).map((event) => ({
      ref: refs.get(event.eventId),
      kind: event.eventName,
      schemaVersion: event.schemaVersion,
    })),
    omittedEvidence: Math.max(0, op.evidence.length - 12),
  };
}
