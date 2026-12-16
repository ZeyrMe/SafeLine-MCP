import type { Server } from "@modelcontextprotocol/server";
import { prepareSession, type SessionScope } from "../observability/context.js";
import type { EventRecorder } from "../observability/record.js";

export function observeSession(
  server: Server,
  recorder: EventRecorder,
  toolMode: SessionScope["toolMode"],
  processStartEventId?: string,
): SessionScope {
  const session = prepareSession(recorder, {
    toolMode,
    ...(processStartEventId === undefined ? {} : { processStartEventId }),
  });
  const observe = () => {
    const revision = server.getNegotiatedProtocolVersion();
    if (revision !== undefined) session.negotiate(revision);
  };
  server.oninitialized = observe;
  for (const method of [
    "ping",
    "tools/list",
    "tools/call",
    "resources/list",
    "resources/templates/list",
    "resources/read",
  ]) {
    server.use(method, (request, context, next) => {
      observe();
      return next(request, context);
    });
  }
  return session.scope;
}
