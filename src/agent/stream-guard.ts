import { awaitWithSignal } from "../utils/abortable.ts";
/**
 * Wrap an async-iterable source with an idle stall guard: if the source emits
 * NO next value for `timeoutMs`, `onStall` fires and the iteration ends. The
 * timer is re-armed per item, so a slow-but-alive stream (long model
 * thinking, big tool payloads) is never reaped; only a completely silent
 * provider socket is. Returns no stall marker so callers branch on the
 * onStall side effect (they set their own aborted flag before yielding).
 */
export async function* withStallGuard<T>(
	src: AsyncIterable<T>,
	timeoutMs: number | (() => number),
	onStall: () => void,
	signal?: AbortSignal,
): AsyncIterable<T> {
	const it = src[Symbol.asyncIterator]();
	let finished = false;
	try {
		while (true) {
			const outcome = await new Promise<
				{ kind: "value"; value: IteratorResult<T> } | { kind: "stall" }
			>((resolve, reject) => {
				const currentTimeoutMs = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
				const timer = currentTimeoutMs > 0
					? setTimeout(() => resolve({ kind: "stall" }), currentTimeoutMs)
					: undefined;
				awaitWithSignal(() => it.next(), signal).then(
					(value) => {
						if (timer) clearTimeout(timer);
						resolve({ kind: "value", value });
					},
					(error) => {
						if (timer) clearTimeout(timer);
						reject(error);
					},
				);
			});
			if (outcome.kind === "stall") {
				onStall();
				return;
			}
			if (outcome.value.done) { finished = true; return; }
			yield outcome.value.value;
		}
	} finally {
		// A stalled next() may never resolve. Request cleanup without waiting on
		// that socket; onStall aborts the transport, allowing its finally to run.
		if (!finished && it.return) void it.return().catch(() => {});
	}
}

