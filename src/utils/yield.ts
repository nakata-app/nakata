// Cooperative event-loop handoff so long sync work (Glob/Grep walks) does not
// freeze the Ink TUI spinner and key handling. Prefer setImmediate (next
// check of the I/O/timers queue); fall back to setTimeout(0) on runtimes
// without setImmediate.

/** Hand control back so Ink can render / read input mid-walk. */
export function yieldToEventLoop(): Promise<void> {
	return new Promise<void>((resolve) => {
		if (typeof setImmediate === "function") {
			setImmediate(resolve);
		} else {
			setTimeout(resolve, 0);
		}
	});
}
