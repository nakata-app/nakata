// Svelka ScheduleWakeup store, in-process singleton.
//
// The ScheduleWakeup tool writes a pending wakeup here. The TUI's /loop
// implementation polls this store after each turn and respects the delay before
// re-firing the loop prompt. The store is intentionally simple: only one pending
// wakeup exists at a time (last write wins).
//
// TUI wiring (NOT in this file): after a loop turn completes, the TUI calls
// consumeWakeup(). If a wakeup is pending, it waits that many ms before the
// next iteration instead of firing immediately.

export interface WakeupSpec {
	delayMs: number;
	prompt: string;
	reason: string;
	scheduledAt: number;
}

let pending: WakeupSpec | null = null;

/** Schedule a wakeup. Overwrites any previously pending wakeup. */
export function scheduleWakeup(spec: Omit<WakeupSpec, "scheduledAt">): void {
	pending = { ...spec, scheduledAt: Date.now() };
}

/** Consume and return the pending wakeup (clears it). Returns null if none. */
export function consumeWakeup(): WakeupSpec | null {
	const w = pending;
	pending = null;
	return w;
}

/** Peek at the pending wakeup without consuming it. */
export function peekWakeup(): WakeupSpec | null {
	return pending;
}

/** Clear any pending wakeup (e.g. when /loop stop is called). */
export function clearWakeup(): void {
	pending = null;
}
