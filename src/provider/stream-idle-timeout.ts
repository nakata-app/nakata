/**
 * Bounded per-chunk idle timeout for SSE / HTTP ReadableStream readers.
 * Prevents silent TCP/HTTP2 stalls from hanging a provider turn indefinitely
 * while leaving generous headroom (default 120s) for slow reasoning models.
 */

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

export function resolveStreamIdleTimeoutMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = (env.NAKATA_STREAM_IDLE_TIMEOUT_MS ?? env.SVELKA_STREAM_IDLE_TIMEOUT_MS ?? "").trim();
	if (raw) {
		const n = Number(raw);
		if (Number.isFinite(n) && n >= 50) return Math.floor(n);
	}
	return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

export async function readChunkWithIdleTimeout<T>(
	reader: ReadableStreamDefaultReader<T>,
	idleTimeoutMs: number = resolveStreamIdleTimeoutMs(),
	signal?: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<T>["read"]> {
	if (signal?.aborted) {
		const reason = signal.reason;
		throw reason instanceof Error ? reason : Object.assign(new Error("Stream aborted"), { name: "AbortError" });
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const races: ReturnType<ReadableStreamDefaultReader<T>["read"]>[] = [
		reader.read(),
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				const err = new Error(`Provider stream stalled (no chunk received for ${Math.round(idleTimeoutMs / 1000)}s)`);
				err.name = "StreamIdleTimeoutError";
				reject(err);
				void reader.cancel("stream_idle_timeout").catch(() => {});
			}, idleTimeoutMs);
		}),
	];
	if (signal) {
		races.push(
			new Promise<never>((_, reject) => {
				onAbort = () => {
					const reason = signal.reason;
					reject(reason instanceof Error ? reason : Object.assign(new Error("Stream aborted"), { name: "AbortError" }));
					void reader.cancel("aborted").catch(() => {});
				};
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		);
	}
	try {
		return await Promise.race(races);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}
