export function shouldSubmit(event) {
  return event.key === "Enter" && !event.shiftKey && !event.isComposing;
}

// Event-streaming runner. Subscribes to svelka://run-event BEFORE invoking so
// the first streamed event can never race past the UI. When the caller passes
// a requestId, events are filtered strictly by that id (Rust stamps it onto
// every emitted event), so concurrent runs cannot cross wires. Without one,
// the first event received pins this run's id (legacy single-run behavior).
export function createSessionRunner(invoke, listenEvents) {
  let sessionId = null;
  let activeRunId = null;
  let unsubscribe = null;
  let running = false;

  const runner = {
    get isRunning() {
      return running;
    },

    async run({ prompt, cwd, permissionMode, model, effort, agentPersona, agentTools, sessionId: explicit, requestId, onEvent }) {
      if (running) throw new Error("A run is already active");
      running = true;
      // An explicit sessionId resumes that persisted session; otherwise keep
      // whatever this runner already holds (new thread or previous resume).
      if (explicit !== undefined) sessionId = explicit;
      // A caller-supplied correlation id makes routing exact: cancel works
      // before the first event and foreign streams are rejected up front.
      let runId = typeof requestId === "string" && requestId ? requestId : null;
      if (runId !== null) activeRunId = runId;
      let done = false;
      let timeout = null;
      // Tear down the subscription exactly once: on the terminal result event
      // (normal path) or after a short grace following invoke resolution. The
      // invoke can resolve before the last streamed event (the result line)
      // reaches the renderer, so an immediate unsubscribe in `finally` would
      // drop it.
      const teardown = () => {
        if (done) return;
        done = true;
        if (timeout) clearTimeout(timeout);
        unsubscribe?.();
        unsubscribe = null;
      };
      // A previous run's trailing result line may still be in flight (its
      // invoke already resolved; only async delivery remains). Dispose that
      // subscription before subscribing for this run so a stale event can
      // never pin this run's id or leak into its feed. This must not touch
      // this run's teardown state (done stays false).
      unsubscribe?.();
      unsubscribe = null;
      if (listenEvents) {
        unsubscribe = listenEvents("svelka://run-event", (raw) => {
          // Tauri's listen handler receives an {event, id, payload} envelope;
          // the harness mock passes the emitted value directly. Accept both.
          const payload = raw?.payload ?? raw;
          if (runId === null) runId = payload.runId;
          else if (payload.runId !== runId) return;
          activeRunId = runId;
          // Second argument carries the correlation id so the app can route
          // the event to the owning thread without trusting event contents.
          onEvent?.(payload.event, { runId });
          if (payload.event?.type === "result") teardown();
        });
      }
      try {
        // Wait until the event subscription is actually registered before
        // invoking, so a fast-failing run cannot emit its events into the void.
        // No-op when the listener is synchronous (harness mock) or absent.
        await unsubscribe?.ready;
        const result = await invoke("run_svelka", {
          prompt,
          cwd,
          permissionMode,
          sessionId,
          model,
          ...(effort ? { effort } : {}),
          ...(agentPersona ? { agentPersona } : {}),
          ...(agentTools ? { agentTools } : {}),
          ...(runId !== null ? { requestId: runId } : {}),
        });
        if (result.sessionId) sessionId = result.sessionId;
        else if (sessionId && result.isError && /no session/i.test(result.result || "")) sessionId = null;
        return result;
      } finally {
        running = false;
        activeRunId = null;
        // The CLI process has exited; every event was already emitted before
        // the invoke resolved. Keep the subscription for a short grace so the
        // trailing result line can be delivered, then tear down. The timer
        // must NOT start at subscribe time: real runs routinely take longer
        // than 2s to produce their first event (e.g. a provider error at
        // ~3s), and an early teardown silently drops the whole stream.
        if (timeout) clearTimeout(timeout);
        timeout = setTimeout(teardown, 2000);
      }
    },

    async stop() {
      const id = activeRunId;
      if (id) await invoke("cancel_run", { runId: id });
    },

    reset() {
      sessionId = null;
    },

    /** Pin the runner to a persisted session so the next run resumes it. */
    resume(id) {
      sessionId = id;
    },
  };

  // Expose the current session id as a readable property so the UI can show
  // which persisted session the next run will continue.
  Object.defineProperty(runner, "sessionId", {
    get: () => sessionId,
    enumerable: true,
  });

  return runner;
}
