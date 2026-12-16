import { z } from "zod";
import type { InstanceManager } from "../instances/manager.js";
import type { SessionScope } from "../observability/context.js";
import {
  DIAGNOSTIC_AREAS,
  type DiagnosticReport,
  diagnosticSelector,
  isDataObject,
  LocalDiagnostics,
} from "../observability/diagnostics.js";
import type { LocalEventReader } from "../observability/event-reader.js";
import { redactValueDetailed } from "../security/redaction-policy.js";
import { PACKAGE_VERSION, SDK_VERSION } from "../version.js";

const ISSUE_URL = "https://github.com/ZeyrMe/SafeLine-MCP/issues/new";
const KINDS = ["bug", "compatibility", "enhancement"] as const;
const MAX_BYTES = 4096;
const inputSchema = z.strictObject({
  kind: z.enum(KINDS),
  instance: z.string().min(1).max(128).optional(),
  diagnostics: diagnosticSelector.optional(),
});

export const FEEDBACK_DESCRIPTION =
  "Draft a local GitHub issue for a bug, compatibility problem or enhancement. Omit diagnostics to skip evidence. For diagnostics select one instance and a narrow area, callId or time range. Show the user a concise Markdown title and body to review and submit manually. No upload or GitHub credentials.";

const instant = {
  type: "string",
  format: "date-time",
  description: "UTC timestamp with milliseconds, e.g. 2026-01-01T00:00:00.000Z",
};
export const FEEDBACK_SCHEMA = {
  type: "object" as const,
  properties: {
    kind: { type: "string", enum: [...KINDS] },
    instance: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "Select the instance for diagnostics in a multi-instance session.",
    },
    diagnostics: {
      type: "object",
      description: "Opt in to a minimal summary of matching local evidence from this connection.",
      properties: {
        area: { type: "string", enum: [...DIAGNOSTIC_AREAS] },
        callId: { type: "string", minLength: 1, maxLength: 128 },
        since: instant,
        until: instant,
      },
      additionalProperties: false,
    },
  },
  required: ["kind"],
  additionalProperties: false,
};

const TEMPLATES = {
  bug: {
    title: "[Bug] <What failed and when>",
    body: "## Steps to reproduce\n1. <Minimal setup with fictional data>\n2. <Action that triggers the problem>\n\n## Expected behavior\n<Expected result>\n\n## Actual behavior\n<Observed result and frequency>",
  },
  compatibility: {
    title: "[Compatibility] <Affected component and behavior>",
    body: "## Affected versions\n<Public client, protocol and SafeLine versions, if known>\n\n## Minimal reproduction\n<Steps using fictional data>\n\n## Compatibility difference\n<Expected behavior, observed behavior and last working version, if known>",
  },
  enhancement: {
    title: "[Enhancement] <Requested capability>",
    body: "## Use case\n<Goal and current limitation>\n\n## Proposed behavior\n<What should change and a small example>\n\n## Alternatives\n<Workarounds tried and their limitations>",
  },
};

const GUIDANCE =
  "Use only relevant, user-confirmed facts to fill the placeholders. Ask for missing details or mark them unknown. Show a concise Markdown title and body for review. Remove identifiers, secrets and private context, including encoded values. Never paste the tool envelope, logs, scripts or payloads. Redaction can miss sensitive details. The user decides whether to open the link and submit manually. Use the private reporting process in SECURITY.md for security concerns.";

type Fact = DiagnosticReport["evidence"][number];
const AREA_LABELS: Record<Fact["area"], string> = {
  startup: "Server startup or host runtime",
  discovery: "API schema discovery",
  transport: "Request or response handling",
  validation: "Request validation",
  permissions: "Operation authorization",
  execution: "Script or operation execution",
};

function observation(fact: Fact): string {
  const label = AREA_LABELS[fact.area];
  if (fact.dispatch === "unknown" || fact.outcome === "unknown")
    return `${label} had an uncertain result. Verify the outcome before retrying.`;
  if (fact.outcome === "cancelled") return `${label} was cancelled.`;
  if (fact.outcome === "failure") {
    const detail =
      fact.dispatch === "not-dispatched" ? " No request was dispatched for this operation." : "";
    return `${label} failed.${detail}`;
  }
  if (fact.diagnostic || fact.warnings) return `${label} recorded a diagnostic notice.`;
  if (fact.outcome === "success") return `${label} succeeded.`;
  return `${label} was observed.`;
}

function summarize(report?: DiagnosticReport) {
  if (!report?.runtime || !report.evidence.length || report.status === "unavailable") {
    return {
      status: "unavailable",
      summary:
        report?.source === "off"
          ? "Logging was disabled. No local evidence is included."
          : "No matching local evidence was available. Check the instance, selection and log retention.",
    };
  }
  const mode = report.runtime.toolMode === "codemode" ? "Code Mode" : "conventional tools";
  const context = `SafeLine MCP ${PACKAGE_VERSION}, MCP SDK ${SDK_VERSION}, Node.js ${process.versions.node.split(".")[0]}, ${mode}.`;
  const facts = report.evidence.filter(
    (fact) => fact.outcome === "unknown" || fact.dispatch === "unknown",
  );
  const problems = report.evidence.filter(
    (fact) =>
      fact.outcome === "failure" ||
      fact.outcome === "cancelled" ||
      fact.diagnostic ||
      fact.warnings,
  );
  const selected = [...new Set([...facts, ...problems, ...report.evidence].map(observation))].slice(
    0,
    3,
  );
  const caveat =
    report.status === "partial"
      ? "Evidence is incomplete. The cause is unconfirmed."
      : "These observations do not establish a cause.";
  return { status: report.status, summary: [context, ...selected, caveat].join(" ") };
}

export class FeedbackDrafts {
  readonly #manager: InstanceManager;
  readonly #diagnostics: LocalDiagnostics;
  #closed = false;

  constructor(manager: InstanceManager, session: SessionScope, reader?: LocalEventReader) {
    this.#manager = manager;
    this.#diagnostics = new LocalDiagnostics(manager, session, reader);
  }

  close(): void {
    this.#closed = true;
    this.#diagnostics.close();
  }

  async draft(
    input: unknown,
    signal: AbortSignal,
    boundInstance?: string,
  ): Promise<Record<string, unknown>> {
    if (
      !isDataObject(input) ||
      (boundInstance !== undefined && Object.hasOwn(input, "instance")) ||
      (Object.hasOwn(input, "diagnostics") && !isDataObject(input["diagnostics"]))
    )
      throw new Error("Invalid feedback input");
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw new Error("Invalid feedback input");
    if (this.#closed || signal.aborted) throw new Error("Feedback cancelled");
    const { kind, instance, diagnostics: selector } = parsed.data;
    const target =
      boundInstance ??
      instance?.trim() ??
      (this.#manager.instanceNames.length === 1 ? this.#manager.instanceNames[0] : undefined);
    const diagnostics =
      selector === undefined
        ? { status: "not_requested", summary: "" }
        : summarize(target ? await this.#diagnostics.extract(target, selector, signal) : undefined);
    if (this.#closed || signal.aborted) throw new Error("Feedback cancelled");
    const template = TEMPLATES[kind];
    const footer = diagnostics.summary ? `\n\n## Local observations\n${diagnostics.summary}` : "";
    const value = {
      kind,
      draft: { title: template.title, body: template.body + footer },
      diagnostics: { status: diagnostics.status },
      guidance: GUIDANCE,
      issueUrl: ISSUE_URL,
    };
    const checked = redactValueDetailed(value, "diagnostic", { secrets: this.#manager.secretRefs });
    const serialized = JSON.stringify(value);
    if (
      checked.truncated ||
      JSON.stringify(checked.value) !== serialized ||
      Buffer.byteLength(serialized) > MAX_BYTES
    )
      throw new Error("Feedback unavailable");
    return value;
  }
}
