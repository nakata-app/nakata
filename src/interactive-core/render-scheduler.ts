export interface RenderClock {
	now(): number;
	queueMicrotask(task: () => void): void;
	setTimeout(task: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface RenderScheduler {
	requestRender(version: number, input?: boolean): void;
	dispose(): void;
}

export function createRenderScheduler(options: {
	clock: RenderClock;
	frameIntervalMs: number;
	inputFrameIntervalMs?: number;
	render: (version: number) => void;
	onError: (error: unknown) => void;
}): RenderScheduler {
	let disposed = false;
	let scheduled = false;
	let rendering = false;
	let pendingVersion = -1;
	let renderedVersion = -1;
	let lastRenderAt: number | null = null;
	let timerHandle: unknown | null = null;
	let dueAt = 0;

	function schedule(intervalMs = options.frameIntervalMs) {
		if (disposed) return;
		const now = options.clock.now();
		const elapsed = lastRenderAt === null ? Number.POSITIVE_INFINITY : now - lastRenderAt;
		const delayMs = Math.max(0, intervalMs - elapsed);
		if (scheduled) {
			if (timerHandle === null || dueAt <= now + delayMs) return;
			options.clock.clearTimeout(timerHandle);
			timerHandle = null;
		}
		scheduled = true;
		if (delayMs === 0) {
			options.clock.queueMicrotask(flush);
			return;
		}
		dueAt = now + delayMs;
		timerHandle = options.clock.setTimeout(() => {
			timerHandle = null;
			flush();
		}, delayMs);
	}

	function flush() {
		scheduled = false;
		if (disposed || rendering || pendingVersion <= renderedVersion) return;
		const version = pendingVersion;
		rendering = true;
		lastRenderAt = options.clock.now();
		try {
			options.render(version);
			renderedVersion = version;
		} catch (error) {
			renderedVersion = version;
			options.onError(error);
		} finally {
			rendering = false;
		}
		if (pendingVersion > renderedVersion) schedule();
	}

	return {
		requestRender(version, input = false) {
			if (disposed || version <= renderedVersion) return;
			pendingVersion = Math.max(pendingVersion, version);
			schedule(input ? (options.inputFrameIntervalMs ?? options.frameIntervalMs) : options.frameIntervalMs);
		},
		dispose() {
			disposed = true;
			pendingVersion = -1;
			if (timerHandle !== null) {
				options.clock.clearTimeout(timerHandle);
				timerHandle = null;
			}
		},
	};
}
