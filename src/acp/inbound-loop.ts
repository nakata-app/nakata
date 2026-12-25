import type { JsonRpcMessage } from "./transport.ts";

function promptSessionId(msg: JsonRpcMessage): string {
  const params = msg.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return "";
  const sessionId = (params as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" ? sessionId : "";
}

/**
 * Keep the ACP reader live while a session/prompt is executing. Prompt execution
 * may itself send session/request_permission and await the client's response; if
 * the reader awaited that prompt inline it could never consume the response and
 * would deadlock. Prompts for the same session remain serialized, while responses
 * and control messages (notably session/cancel) continue to flow immediately.
 */
export async function runAcpInboundLoop(
  messages: AsyncIterable<JsonRpcMessage>,
  resolveResponse: (msg: JsonRpcMessage) => boolean,
  dispatch: (msg: JsonRpcMessage) => Promise<void>,
): Promise<void> {
  const promptChains = new Map<string, Promise<void>>();

  for await (const msg of messages) {
    if (resolveResponse(msg)) continue;
    if (msg.method === undefined) continue;

    if (msg.method === "session/prompt") {
      const sessionId = promptSessionId(msg);
      const previous = promptChains.get(sessionId) ?? Promise.resolve();
      let task!: Promise<void>;
      task = previous
        .catch(() => undefined)
        .then(() => dispatch(msg))
        .finally(() => {
          if (promptChains.get(sessionId) === task) promptChains.delete(sessionId);
        });
      promptChains.set(sessionId, task);
      // Mark handled now: the terminal allSettled only attaches after the input
      // stream closes, so a rejection in between would be unhandled.
      void task.catch(() => undefined);
      continue;
    }

    if (msg.method === "session/steer") {
      const sessionId = promptSessionId(msg);
      // Steering is a control message: dispatch immediately so the active turn
      // can yield, then serialize the replacement prompt behind that turn.
      await dispatch(msg);
      const previous = promptChains.get(sessionId) ?? Promise.resolve();
      const replacement: JsonRpcMessage = { ...msg, method: "session/prompt" };
      let task!: Promise<void>;
      task = previous
        .catch(() => undefined)
        .then(() => dispatch(replacement))
        .finally(() => {
          if (promptChains.get(sessionId) === task) promptChains.delete(sessionId);
        });
      promptChains.set(sessionId, task);
      // Mark handled now: the terminal allSettled only attaches after the input
      // stream closes, so a rejection in between would be unhandled.
      void task.catch(() => undefined);
      continue;
    }

    await dispatch(msg);
  }

  await Promise.allSettled([...promptChains.values()]);
}
