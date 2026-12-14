export interface ProgressEventBatcher<T> {
	push(item: T, immediate?: boolean): void;
	flush(): void;
	dispose(flushPending?: boolean): void;
}

/**
 * Leading-window batcher for high-rate worker progress.
 * Unlike debounce, a continuous stream cannot postpone the flush forever.
 */
export function createProgressEventBatcher<T>(
	intervalMs: number,
	onFlush: (items: T[]) => void,
): ProgressEventBatcher<T> {
	const queue: T[] = [];
	let timer: ReturnType<typeof setTimeout> | null = null;
	let immediateFlushQueued = false;
	let disposed = false;

	const flush = (): void => {
		if (disposed) return;
		if (timer) clearTimeout(timer);
		timer = null;
		immediateFlushQueued = false;
		if (queue.length === 0) return;
		onFlush(queue.splice(0, queue.length));
	};

	return {
		push(item, immediate = false) {
			if (disposed) return;
			queue.push(item);
			if (immediate) {
				// Terminal events must become visible promptly, but a fan-out can
				// finish dozens of workers in one tick. One microtask preserves the
				// prompt completion while coalescing that burst into a single paint.
				if (!immediateFlushQueued) {
					immediateFlushQueued = true;
					queueMicrotask(() => {
						if (!immediateFlushQueued || disposed) return;
						flush();
					});
				}
				return;
			}
			if (!timer) timer = setTimeout(flush, intervalMs);
		},
		flush,
		dispose(flushPending = true) {
			if (disposed) return;
			if (flushPending) flush();
			else {
				if (timer) clearTimeout(timer);
				timer = null;
				queue.length = 0;
			}
			// Invalidate an already-queued immediate microtask and make every future
			// push a no-op. dispose() is a lifecycle boundary, not merely a flush.
			immediateFlushQueued = false;
			disposed = true;
		},
	};
}
