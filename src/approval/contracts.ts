import type { ApiExecutionError } from "../execution/results.js";
import type { OperationScope } from "../observability/context.js";
import type { ValidatedRequest } from "../security/request-guard.js";
import type { SecretRef } from "../security/redaction-policy.js";

export type ApprovalMode = "auto" | "required" | "off";

/** Host facts; these fields are never accepted as an approval decision. */
export interface ApprovalNotices {
  readonly approvalUnavailable?: true;
  readonly approvalIgnored?: true;
}

export interface ApprovalForm {
  readonly mode: "form";
  readonly message: string;
  readonly requestedSchema: {
    readonly type: "object";
    readonly properties: {
      readonly confirm: { readonly type: "boolean"; readonly title: string };
    };
    readonly required: readonly ["confirm"];
  };
}

/** Created by the connection adapter, shared only with host code for one logical call. */
export interface ApprovalChannel {
  readonly sessionId: string;
  readonly callId: string;
  readonly available: boolean;
  readonly failure: ApiExecutionError | undefined;
  request(approvalId: string, form: ApprovalForm, signal: AbortSignal): Promise<unknown>;
  abort(error: ApiExecutionError): void;
  notice(kind: "unavailable" | "off"): void;
  notices(): ApprovalNotices;
}

/** Only these immutable prepared fields can reach the transport after approval. */
export type ApprovedRequest = Pick<
  ValidatedRequest,
  "method" | "resolvedPath" | "query" | "headers" | "body"
>;

export interface ApprovalInput {
  readonly instanceName: string;
  readonly instanceId: string;
  readonly prepared: ValidatedRequest;
  readonly requested: boolean;
  readonly channel?: ApprovalChannel;
  readonly signal: AbortSignal;
  readonly operation?: OperationScope;
  readonly secrets?: readonly SecretRef[];
}

export interface ApprovalLimits {
  readonly waitTimeoutMs: number;
  readonly maxPending: number;
  readonly maxPendingPerSession: number;
  readonly maxPendingPerCall: number;
  readonly maxApprovalsPerCall: number;
  readonly maxSnapshotBytes: number;
  readonly maxPendingBytes: number;
  readonly maxMessageChars: number;
}

export type ApprovalDecision =
  | "accepted"
  | "declined"
  | "cancelled"
  | "expired"
  | "invalid_response"
  | "client_error"
  | "unavailable"
  | "capacity"
  | "display_unavailable";
