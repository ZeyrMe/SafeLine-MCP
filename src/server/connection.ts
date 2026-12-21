import type {
  CallToolResult,
  InputRequiredResult,
  Server,
  ServerContext,
} from "@modelcontextprotocol/server";
import type { ApprovalChannel } from "../approval/contracts.js";
import { ChainInspector } from "../chains/inspector.js";
import { FeedbackDrafts } from "../feedback/draft.js";
import type { InstanceManager } from "../instances/manager.js";
import type { SessionScope } from "../observability/context.js";
import type { LocalEventReader } from "../observability/event-reader.js";
import { PACKAGE_VERSION } from "../version.js";
import { ApprovalConnection, type ApprovalWork, isAbandonedApproval } from "./approval.js";
import {
  beginCall,
  failCall,
  finishCall,
  type ObservedCall,
  recordTextOutput,
} from "./call-lifecycle.js";
import {
  attachResourceLifecycle,
  createResourceSession,
  installResourceHandlers,
} from "./resources.js";
import { observeSession } from "./session-events.js";
import { ToolCallTracker } from "./tool-call-tracker.js";

export interface ConnectionOptions {
  readonly eventReader?: LocalEventReader;
  readonly version?: string;
  readonly callTracker?: ToolCallTracker;
  /** Event id of this process's `process.start`, used as the session's causal parent. */
  readonly processStartEventId?: string;
}

type ErrorResult = (error: unknown) => CallToolResult;

export function prepareConnection(
  manager: InstanceManager,
  options: ConnectionOptions,
  mode: SessionScope["toolMode"],
) {
  const calls = options.callTracker ?? new ToolCallTracker();
  const approvals = new ApprovalConnection({ callTracker: calls });

  function attach(server: Server) {
    const session = observeSession(server, manager.recorder, mode, options.processStartEventId);
    const chains = new ChainInspector(manager, session, options.eventReader);
    const drafts = new FeedbackDrafts(manager, session, options.eventReader);
    const resourceSession = createResourceSession(manager);
    const previousClose = server.onclose;
    server.onclose = () => {
      try {
        previousClose?.call(server);
      } finally {
        chains.close();
        drafts.close();
        approvals.close();
      }
    };
    attachResourceLifecycle(server, resourceSession);
    installResourceHandlers(server, resourceSession, session, manager.secretRefs);

    function listInstances(ctx: ServerContext, errorResult: ErrorResult): CallToolResult {
      const call = beginCall(session, "instances");
      try {
        approvals.rejectUnexpectedInput(ctx);
      } catch (error) {
        return failCall(call, "failure", errorResult(error));
      }
      const structured = { instances: manager.getStatuses() };
      const text = JSON.stringify(structured);
      recordTextOutput(call, text, false);
      finishCall(call, "success", false);
      return { content: [{ type: "text", text }], structuredContent: structured };
    }

    async function runOperation(
      ctx: ServerContext,
      identity: { readonly name: string; readonly arguments: unknown },
      errorResult: ErrorResult,
      start: (
        call: ObservedCall,
        channel: ApprovalChannel,
        signal: AbortSignal,
      ) => Promise<ApprovalWork>,
    ): Promise<CallToolResult | InputRequiredResult> {
      try {
        return await approvals.run(server, ctx, identity, (channel, signal) => {
          const instanceId = manager.getCallInstanceId(identity.arguments);
          const call = beginCall(session, identity.name, instanceId);
          return start(call, channel, signal);
        });
      } catch (error) {
        const result = errorResult(error);
        if (isAbandonedApproval(error)) return result;
        return failCall(
          beginCall(session, identity.name),
          ctx.mcpReq.signal.aborted ? "cancelled" : "failure",
          result,
        );
      }
    }

    return {
      calls,
      session,
      chains,
      drafts,
      resourceSession,
      listInstances,
      runOperation,
      rejectUnexpectedInput: approvals.rejectUnexpectedInput.bind(approvals),
    };
  }

  return {
    identity: { name: "safeline-mcp", version: options.version ?? PACKAGE_VERSION },
    settings: {
      openTelemetry: false,
      inputRequired: { legacyShim: false },
      requestState: { verify: approvals.verifyState.bind(approvals) },
    } as const,
    attach,
  };
}
