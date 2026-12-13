// Full-Duplex Async ReAct: start/stop pattern for non-blocking agent execution
// Implements the async ReAct loop from DeepSeek Harness paper:
// - start() begins background agent loop
// - stop() gracefully terminates
// - Events emitted for foreground/background separation

import type { RunAgentOptions, EngineEvent } from "../agent/engine.ts";
import type { ConversationMessage, TokenUsage } from "../types/core.ts";
import { runAgent } from "../agent/engine.ts";

export interface FullDuplexAgent {
	start(): Promise<void>;
	stop(): Promise<void>;
	onEvent: (handler: (event: EngineEvent) => void) => () => void;
	onComplete: (handler: (result: FullDuplexResult) => void) => () => void;
	onError: (handler: (error: Error) => void) => () => void;
	getState(): FullDuplexState;
}

export interface FullDuplexState {
	status: "idle" | "running" | "stopping" | "completed" | "failed" | "cancelled";
	turn: number;
	lastEventAt: number;
	eventsProcessed: number;
	backgroundTaskId?: string;
}

export interface FullDuplexResult {
	success: boolean;
	messages: ConversationMessage[];
	usage: TokenUsage;
	stopReason: string;
	durationMs: number;
	turnsCompleted: number;
}

export interface FullDuplexOptions extends RunAgentOptions {
	/** Callback for each engine event (fire-and-forget for UI streaming) */
	onEvent?: (event: EngineEvent) => void;
	/** Called when agent completes (success or failure) */
	onComplete?: (result: FullDuplexResult) => void;
	/** Called on unexpected error */
	onError?: (error: Error) => void;
	/** Unique ID for this background task (for tracking/correlation) */
	taskId?: string;
	/** Maximum time to wait for a provider that ignores cancellation. */
	stopTimeoutMs?: number;
	/** Initial messages for the agent (required by RunAgentOptions) */
	messages: ConversationMessage[];
}

function createFullDuplexAgent(options: FullDuplexOptions): FullDuplexAgent {
	const state: FullDuplexState = {
		status: "idle",
		turn: 0,
		lastEventAt: 0,
		eventsProcessed: 0,
		...(options.taskId ? { backgroundTaskId: options.taskId } : {}),
	};

	let generator: AsyncGenerator<EngineEvent> | null = null;
	let runPromise: Promise<void> | null = null;
	const abortController = new AbortController();
	let stopRequested = false;
	let completed = false;
	let startTime = 0;
	const eventHandlers: Set<(event: EngineEvent) => void> = new Set();
	const completeHandlers: Set<(result: FullDuplexResult) => void> = new Set();
	const errorHandlers: Set<(error: Error) => void> = new Set();

	function emitComplete(result: FullDuplexResult, terminalStatus: "completed" | "failed" | "cancelled"): void {
		if (completed) return;
		completed = true;
		state.status = terminalStatus;
		for (const handler of completeHandlers) {
			try { handler(result); } catch {}
		}
		try { options.onComplete?.(result); } catch {}
	}

	function cancellationResult(stopReason: string): FullDuplexResult {
		return {
			success: false,
			messages: options.messages,
			usage: { input: 0, output: 0, cacheHit: 0, cacheMiss: 0 },
			stopReason,
			durationMs: startTime ? Date.now() - startTime : 0,
			turnsCompleted: state.turn,
		};
	}

	async function run(): Promise<void> {
		startTime = Date.now();
		state.status = "running";
		const signal = options.signal
			? AbortSignal.any([options.signal, abortController.signal])
			: abortController.signal;
		generator = runAgent({ ...options, signal });
		let finalMessages = options.messages;
		let finalUsage: TokenUsage = { input: 0, output: 0, cacheHit: 0, cacheMiss: 0 };
		let stopReason = "completed";
		let success = true;

		try {
			for await (const event of generator) {
				if (stopRequested) {
					// Allow generator to clean up
					await generator.return(undefined as any);
					break;
				}

				state.lastEventAt = Date.now();
				state.eventsProcessed++;

				if (event.type === "turn_started") state.turn++;
				if (event.type === "done") {
					finalMessages = event.messages ?? finalMessages;
					finalUsage = event.usage ?? finalUsage;
					stopReason = event.stopReason ?? stopReason;
					success = event.outcome !== "FAILED";
				}

				// Emit to all handlers
				for (const handler of eventHandlers) {
					try {
						handler(event);
					} catch {
						// Ignore handler errors
					}
				}

				// UI observers must not be able to fail the underlying agent run.
				try { options.onEvent?.(event); } catch {}
			}
		} catch (error) {
			if (stopRequested || abortController.signal.aborted || options.signal?.aborted) {
				emitComplete(cancellationResult("cancelled"), "cancelled");
				return;
			}
			const err = error instanceof Error ? error : new Error(String(error));
			state.status = "failed";
			for (const handler of errorHandlers) {
				try { handler(err); } catch {}
			}
			try { options.onError?.(err); } catch {}
			emitComplete(cancellationResult("error"), "failed");
			return;
		}

		if (!stopRequested && !completed) {
			if (options.signal?.aborted || abortController.signal.aborted) {
				emitComplete(cancellationResult("aborted"), "cancelled");
				return;
			}
			const finalResult: FullDuplexResult = {
				success,
				messages: finalMessages,
				usage: finalUsage,
				stopReason,
				durationMs: Date.now() - startTime,
				turnsCompleted: state.turn,
			};

			emitComplete(finalResult, success ? "completed" : "failed");
		}
	}

	return {
		async start() {
			if (state.status === "running") return;
			if (state.status === "completed" || state.status === "failed" || state.status === "cancelled") {
				throw new Error(`Cannot start agent in ${state.status} state`);
			}
			stopRequested = false;
			completed = false;
			runPromise = run(); // The loop catches its own failures.
		},

		async stop() {
			if (state.status !== "running") return;
			state.status = "stopping";
			stopRequested = true;
			abortController.abort();
			if (runPromise) {
				const timeoutMs = Math.max(1, options.stopTimeoutMs ?? 10_000);
				const settled = await Promise.race([
					runPromise.then(() => true, () => true),
					Bun.sleep(timeoutMs).then(() => false),
				]);
				if (!settled) {
					emitComplete(cancellationResult("cancelled_timeout"), "cancelled");
					return;
				}
			}
			if (!completed) emitComplete(cancellationResult("cancelled"), "cancelled");
		},

		onEvent(handler) {
			eventHandlers.add(handler);
			return () => eventHandlers.delete(handler);
		},

		onComplete(handler) {
			completeHandlers.add(handler);
			return () => completeHandlers.delete(handler);
		},

		onError(handler) {
			errorHandlers.add(handler);
			return () => errorHandlers.delete(handler);
		},

		getState() {
			return { ...state };
		},
	};
}

// Factory function for creating Full-Duplex agents
export function createAsyncAgent(options: FullDuplexOptions): FullDuplexAgent {
	return createFullDuplexAgent(options);
}

// Helper to run multiple agents concurrently (for parallel background tasks)
export async function runAsyncAgents(
	agents: FullDuplexAgent[],
	options: { maxConcurrent?: number; onAllComplete?: (results: FullDuplexResult[]) => void } = {},
): Promise<FullDuplexResult[]> {
	if (agents.length === 0) {
		options.onAllComplete?.([]);
		return [];
	}
	const requested = options.maxConcurrent ?? agents.length;
	const maxConcurrent = Math.max(1, Math.min(agents.length, Math.floor(requested) || 1));
	const results = new Array<FullDuplexResult>(agents.length);
	let nextIndex = 0;

	const runNext = (agent: FullDuplexAgent): Promise<FullDuplexResult> => new Promise((resolve, reject) => {
		let settled = false;
		const cleanupComplete = agent.onComplete((result) => {
			if (settled) return;
			settled = true;
			cleanupError();
			cleanupComplete();
			resolve(result);
		});
		const cleanupError = agent.onError((error) => {
			if (settled) return;
			settled = true;
			cleanupComplete();
			cleanupError();
			reject(error);
		});
		void agent.start().catch((error) => {
			if (settled) return;
			settled = true;
			cleanupComplete();
			cleanupError();
			reject(error);
		});
	});

	const pool = Array.from({ length: maxConcurrent }, async () => {
		while (true) {
			const index = nextIndex++;
			if (index >= agents.length) return;
			results[index] = await runNext(agents[index]);
		}
	});
	try {
		await Promise.all(pool);
	} catch (error) {
		// A failed batch must not leave sibling agents running in the background.
		await Promise.allSettled(agents.map((agent) => agent.stop()));
		throw error;
	}
	options.onAllComplete?.(results);
	return results;
}