export async function withAdaptiveInferenceSignal<T>(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  if (controller.signal.aborted) {
    const reason = controller.signal.reason;
    throw reason instanceof Error ? reason : new Error("adaptive learner aborted");
  }
  const timeout = Math.max(250, Math.min(30_000, timeoutMs ?? 5_000));
  const timer = setTimeout(() => controller.abort(new Error("adaptive learner timeout")), timeout);
  let rejectOnAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => {
      const reason = controller.signal.reason;
      reject(reason instanceof Error ? reason : new Error("adaptive learner aborted"));
    };
    if (controller.signal.aborted) rejectOnAbort();
    else controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
  });
  try {
    return await Promise.race([task(controller.signal), aborted]);
  } finally {
    clearTimeout(timer);
    if (rejectOnAbort) controller.signal.removeEventListener("abort", rejectOnAbort);
    parentSignal?.removeEventListener("abort", abortFromParent);
  }
}
