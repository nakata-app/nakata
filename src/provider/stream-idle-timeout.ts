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

function makeAbortError(signal?: AbortSignal): Error {
	// Mirror openai-http.ts: build a fresh AbortError instead of mutating the
	// reason in place — DOMException.name is readonly in Bun, so stamping a
	// DOMException("TimeoutError") reason would throw a TypeError.
	const reason = signal?.reason;
	if (reason instanceof Error && reason.name === "AbortError") return reason;
	const err = new Error(
		reason instanceof Error
			? reason.message
			: typeof reason === "string" && reason
				? reason
				: "Stream aborted",
	);
	err.name = "AbortError";
	return err;
}

function makeIdleTimeoutError(idleTimeoutMs: number): Error {
	const err = new Error(`Provider stream stalled (no chunk received for ${Math.round(idleTimeoutMs / 1000)}s)`);
	err.name = "StreamIdleTimeoutError";
	return err;
}

export interface IdleTimedReader<T> {
	read(): ReturnType<ReadableStreamDefaultReader<T>["read"]>;
	dispose(): void;
}

/**
 * Persistent per-stream idle watchdog: allocates one abort listener and one
 * lazy deadline timer for the entire stream instead of Promise.race + setTimeout
 * per chunk.
 */
export function createIdleTimedReader<T>(
	reader: ReadableStreamDefaultReader<T>,
	idleTimeoutMs: number = resolveStreamIdleTimeoutMs(),
	signal?: AbortSignal,
): IdleTimedReader<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;
	let terminalError: Error | null = null;
	let lastActivityAt = performance.now();
	let rejectPending: ((err: Error) => void) | null = null;

	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (signal && onAbort) {
			signal.removeEventListener("abort", onAbort);
		}
	};

	const onIdleTimeout = (): void => {
		timer = undefined;
		if (disposed) return;
		const elapsed = performance.now() - lastActivityAt;
		if (elapsed < idleTimeoutMs) {
			timer = setTimeout(onIdleTimeout, Math.max(1, idleTimeoutMs - elapsed));
			return;
		}
		const err = makeIdleTimeoutError(idleTimeoutMs);
		terminalError = err;
		dispose();
		void reader.cancel("stream_idle_timeout").catch(() => {});
		if (rejectPending) {
			const r = rejectPending;
			rejectPending = null;
			r(err);
		}
	};

	const onAbort = signal
		? (): void => {
				const err = makeAbortError(signal);
				terminalError = err;
				dispose();
				void reader.cancel("aborted").catch(() => {});
				if (rejectPending) {
					const r = rejectPending;
					rejectPending = null;
					r(err);
				}
			}
		: undefined;

	if (signal && onAbort && !signal.aborted) {
		signal.addEventListener("abort", onAbort, { once: true });
	}

	return {
		read(): ReturnType<ReadableStreamDefaultReader<T>["read"]> {
			type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<T>["read"]>>;
			if (terminalError) return Promise.reject(terminalError);
			if (signal?.aborted) {
				const err = makeAbortError(signal);
				terminalError = err;
				dispose();
				return Promise.reject(err);
			}
			lastActivityAt = performance.now();
			if (timer === undefined && !disposed) {
				timer = setTimeout(onIdleTimeout, idleTimeoutMs);
			}
			const pendingRead = reader.read();
			return new Promise<ReadResult>((resolve, reject) => {
				let settled = false;
				rejectPending = (err: Error) => {
					if (settled) return;
					settled = true;
					rejectPending = null;
					reject(err);
				};
				pendingRead.then(
					(result) => {
						if (settled) return;
						settled = true;
						rejectPending = null;
						lastActivityAt = performance.now();
						resolve(result);
					},
					(err) => {
						if (settled) return;
						settled = true;
						rejectPending = null;
						reject(err);
					},
				);
			});
		},
		dispose,
	};
}

export async function readChunkWithIdleTimeout<T>(
	reader: ReadableStreamDefaultReader<T>,
	idleTimeoutMs: number = resolveStreamIdleTimeoutMs(),
	signal?: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<T>["read"]> {
	if (signal?.aborted) {
		throw makeAbortError(signal);
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const races: ReturnType<ReadableStreamDefaultReader<T>["read"]>[] = [
		reader.read(),
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(makeIdleTimeoutError(idleTimeoutMs));
				void reader.cancel("stream_idle_timeout").catch(() => {});
			}, idleTimeoutMs);
		}),
	];
	if (signal) {
		races.push(
			new Promise<never>((_, reject) => {
				onAbort = () => {
					reject(makeAbortError(signal));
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
