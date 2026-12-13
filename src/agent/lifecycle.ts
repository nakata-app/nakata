/**
 * Canonical runtime lifecycle protocol for one logical agent execution.
 *
 * This is an event envelope, not a second event bus. The engine owns emission;
 * adapters consume the typed events through the existing EngineEvent stream.
 */

export type LifecycleState =
	| "provider_wait"
	| "streaming"
	| "tool_running"
	| "recovering"
	| "continuing"
	| "finalizing"
	| "completed"
	| "failed"
	| "cancelled";

export type LifecycleStatus =
	| "normal"
	| "silent"
	| "stalled"
	| "retrying"
	| "fallback";

export type LifecycleTerminalState = "completed" | "failed" | "cancelled";

export interface ProviderAttemptMetadata {
	/** Stable for one provider invocation, new for retry/fallback. */
	attemptId: string;
	attemptNumber: number;
	provider?: string;
	providerIndex?: number;
	/** Optional logical turn identity when the caller has one. */
	turnId?: string;
	/** Previous attempt when this attempt is recovery-driven. */
	previousAttemptId?: string;
}

export interface ProviderAttemptEvent {
	kind:
		| "attempt_started"
		| "first_event"
		| "soft_stall"
		| "retry"
		| "fallback"
		| "attempt_abandoned"
		| "attempt_succeeded"
		| "attempt_failed";
	attemptId: string;
	attemptNumber: number;
	provider?: string;
	providerIndex?: number;
	reason?: string;
	previousAttemptId?: string;
}

export interface LifecycleEvent {
	/** Durable execution identity when the run is Act-backed. */
	executionId?: string;
	/** Monotonic within one logical execution. */
	sequence: number;
	at: number;
	state: LifecycleState;
	terminal: boolean;
	status?: LifecycleStatus;
	reason?: string;
	attempt: ProviderAttemptMetadata;
}

export function isTerminalLifecycleState(
	state: LifecycleState,
): state is LifecycleTerminalState {
	return state === "completed" || state === "failed" || state === "cancelled";
}

/**
 * Validate ordering at the event boundary. Same-attempt informational events
 * may repeat, but sequence must always advance and terminal state is final.
 */
export function assertLifecycleTransition(
	previous: LifecycleEvent | undefined,
	next: LifecycleEvent,
): void {
	if (next.sequence < 0 || !Number.isInteger(next.sequence)) {
		throw new Error("lifecycle sequence must be a non-negative integer");
	}
	if (next.terminal !== isTerminalLifecycleState(next.state)) {
		throw new Error(`lifecycle terminal mismatch for state ${next.state}`);
	}
	if (!next.attempt.attemptId) {
		throw new Error("lifecycle attemptId is required");
	}
	if (next.attempt.attemptNumber < 0 || !Number.isInteger(next.attempt.attemptNumber)) {
		throw new Error("lifecycle attemptNumber must be a non-negative integer");
	}
	if (!previous) return;
	if (next.sequence <= previous.sequence) {
		throw new Error("lifecycle sequence must advance monotonically");
	}
	if (previous.terminal) {
		throw new Error("lifecycle event cannot follow a terminal event");
	}
	if (
		next.attempt.attemptNumber < previous.attempt.attemptNumber ||
		(next.attempt.attemptNumber === previous.attempt.attemptNumber &&
			next.attempt.attemptId !== previous.attempt.attemptId)
	) {
		throw new Error("lifecycle attempt moved backwards or changed without advancing");
	}
}

/** A small in-memory emitter used by runAgent and unit tests. */
export class LifecycleTracker {
	private previous: LifecycleEvent | undefined;

	constructor(private readonly emit: (event: LifecycleEvent) => void) {}

	publish(event: LifecycleEvent): void {
		assertLifecycleTransition(this.previous, event);
		this.previous = event;
		this.emit(event);
	}

	last(): LifecycleEvent | undefined {
		return this.previous;
	}
}
