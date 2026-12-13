type GarbageCollectingRuntime = {
	gc?: (full: boolean) => void;
};

type PoolResettable = {
	resetPools?: () => void;
};

export type MemoryPressureSnapshot = {
	rssBytes: number;
	heapBytes: number;
	allocatorCommittedBytes: number;
};

export const EMERGENCY_GC_PRESSURE_BYTES = 384 * 1024 * 1024;
export const EMERGENCY_GC_HARD_PRESSURE_BYTES = 1024 * 1024 * 1024;
export const EMERGENCY_GC_CHECK_INTERVAL_MS = 2_000;
export const EMERGENCY_GC_COOLDOWN_MS = 5_000;

export type EmergencyGcMonitorScheduler = {
	setInterval(
		callback: () => void,
		intervalMs: number,
	): ReturnType<typeof setInterval>;
	clearInterval(timer: ReturnType<typeof setInterval>): void;
};

export type MemoryExitScheduler = {
	setTimeout(
		callback: () => void,
		delayMs: number,
	): ReturnType<typeof setTimeout>;
};

export const FORCED_MEMORY_EXIT_GRACE_MS = 250;

const DEFAULT_MONITOR_SCHEDULER: EmergencyGcMonitorScheduler = {
	setInterval: globalThis.setInterval.bind(globalThis),
	clearInterval: globalThis.clearInterval.bind(globalThis),
};

const DEFAULT_EXIT_SCHEDULER: MemoryExitScheduler = {
	setTimeout: globalThis.setTimeout.bind(globalThis),
};

/**
 * Give normal shutdown one short chance, then guarantee the recovery exit.
 * An unref timer does not delay a clean exit, but still fires when leaked handles
 * would otherwise leave the memory-pressured process alive until kernel jetsam.
 */
export function scheduleForcedMemoryExit(
	exit: (code: number) => void,
	code = 86,
	scheduler: MemoryExitScheduler = DEFAULT_EXIT_SCHEDULER,
): void {
	const timer = scheduler.setTimeout(
		() => exit(code),
		FORCED_MEMORY_EXIT_GRACE_MS,
	);
	timer.unref?.();
}

/** Run pressure checks even when React/Ink is not producing frames. */
export function startEmergencyGcMonitor(
	check: () => void,
	intervalMs = EMERGENCY_GC_CHECK_INTERVAL_MS,
	scheduler: EmergencyGcMonitorScheduler = DEFAULT_MONITOR_SCHEDULER,
): () => void {
	const timer = scheduler.setInterval(check, intervalMs);
	timer.unref?.();
	return () => scheduler.clearInterval(timer);
}

/**
 * RSS falls when Darwin compresses pages, while the process still owns them.
 * The allocator/JSC figures keep that hidden pressure observable in-process.
 */
export function memoryPressureBytes(snapshot: MemoryPressureSnapshot): number {
	return Math.max(
		snapshot.rssBytes,
		snapshot.heapBytes,
		snapshot.allocatorCommittedBytes,
	);
}

export function isHardMemoryPressure(
	snapshot: MemoryPressureSnapshot,
): boolean {
	return memoryPressureBytes(snapshot) > EMERGENCY_GC_HARD_PRESSURE_BYTES;
}

/** Keep high-pressure frame rendering from turning into a full-GC feedback loop. */
export function shouldRunEmergencyGc(
	snapshot: MemoryPressureSnapshot,
	nowMs: number,
	lastGcAtMs: number,
): boolean {
	return (
		memoryPressureBytes(snapshot) > EMERGENCY_GC_PRESSURE_BYTES &&
		nowMs - lastGcAtMs >= EMERGENCY_GC_COOLDOWN_MS
	);
}

/**
 * Return completed-turn allocation arenas at a semantic boundary.
 * 1) Drop Ink StylePool/CharPool derived caches (O(n²) transition strings).
 * 2) Full JSC GC so WebKit Malloc can shrink instead of holding high-water.
 * Ink instance is looked up by stdout; no-op when headless / unmounted.
 */
export function releaseTurnMemory(
	runtime: GarbageCollectingRuntime =
		(globalThis as typeof globalThis & { Bun?: GarbageCollectingRuntime }).Bun ??
		{},
	ink: PoolResettable | undefined = undefined,
): void {
	try {
		ink?.resetPools?.();
	} catch {
		/* pool reset must never break turn teardown */
	}
	runtime.gc?.(true);
}

/** Retained export name for API compatibility; Ink has been retired so this triggers turn GC directly. */
export async function releaseTurnMemoryWithInk(): Promise<void> {
	releaseTurnMemory();
}
