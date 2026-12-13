// Cross-layer signal: lets the TUI ask a LIVE Bash tool call to detach itself
// to the background registry (bg-process.ts) without killing it. Separate
// from the per-turn cancel AbortController (which means "kill"): this one
// means "let it keep running, just stop blocking the turn on it".
//
// registry.ts registers one controller per live call id when it builds that
// call's ToolContext; entry.ts looks the id up (from the live tool overlay,
// same id as the engine's toolCall.id) and fires it on a keypress.

const controllers = new Map<string, AbortController>();

/** Called by registry.ts before a tool executes. Returns the signal to hand
 *  the tool via ToolContext.backgroundSignal. */
export function registerBackgroundable(callId: string): AbortSignal {
	const ac = new AbortController();
	controllers.set(callId, ac);
	return ac.signal;
}

/** Called by registry.ts once the call settles, so the map never grows past
 *  the number of calls genuinely in flight. */
export function unregisterBackgroundable(callId: string): void {
	controllers.delete(callId);
}

/** Called by the TUI on the detach keypress. Returns false when the call id
 *  is unknown (already finished, or not backgroundable), true once the
 *  detach signal has been fired. */
export function requestBackground(callId: string): boolean {
	const ac = controllers.get(callId);
	if (!ac || ac.signal.aborted) return false;
	ac.abort();
	return true;
}
