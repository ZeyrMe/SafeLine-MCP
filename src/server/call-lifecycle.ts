import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  type CallScope,
  type DeliveryObserver,
  endCall,
  notifyDelivery,
  recordOutput,
  type SessionScope,
  startCall,
  toEventTermination,
} from "../observability/context.js";
import type { CallOutcome, EventTermination } from "../observability/events.js";
import type { ApprovalWork } from "./approval.js";

export interface ObservedCall {
  readonly scope: CallScope;
  readonly tool: string;
  readonly startedAtMs: number;
}

export function beginCall(
  session: SessionScope,
  toolName: string,
  instanceId?: string,
): ObservedCall {
  return { ...startCall(session, toolName, instanceId), startedAtMs: performance.now() };
}

export function finishCall(
  call: ObservedCall,
  outcome: CallOutcome,
  isError: boolean,
  termination?: EventTermination,
): void {
  endCall(call.scope, {
    tool: call.tool,
    outcome,
    isError,
    startedAtMs: call.startedAtMs,
    ...(termination === undefined ? {} : { termination: toEventTermination(termination) }),
  });
}

export function recordTextOutput(call: ObservedCall, text: string, truncated: boolean): void {
  recordOutput(call.scope, {
    truncated,
    dropped: false,
    outputBytes: Buffer.byteLength(text, "utf8"),
    outputChars: text.length,
  });
}

function resultText(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

export function failCall(
  call: ObservedCall,
  outcome: "failure" | "cancelled",
  result: CallToolResult,
): CallToolResult {
  recordTextOutput(call, resultText(result), false);
  finishCall(call, outcome, true);
  return result;
}

export function operationWork(
  call: ObservedCall,
  result: CallToolResult,
  facts: {
    readonly cancelled?: boolean;
    readonly termination?: EventTermination | undefined;
    readonly observeDelivery?: DeliveryObserver | undefined;
  } = {},
): ApprovalWork {
  let completed = false;
  return {
    result,
    deliver() {
      if (completed) return;
      completed = true;
      const failed = result.isError === true;
      notifyDelivery(facts.observeDelivery, failed ? "response_discarded" : "output_submitted");
      const structured = result.structuredContent;
      const truncated =
        typeof structured === "object" &&
        structured !== null &&
        "truncated" in structured &&
        structured["truncated"] === true;
      recordTextOutput(call, resultText(result), truncated);
      finishCall(
        call,
        facts.cancelled ? "cancelled" : failed ? "failure" : "success",
        failed,
        facts.termination,
      );
    },
    abandon() {
      if (completed) return;
      completed = true;
      notifyDelivery(facts.observeDelivery, "response_discarded");
      finishCall(call, "cancelled", true);
    },
  };
}
