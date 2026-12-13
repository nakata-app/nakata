import { describe, expect, test } from "bun:test";
import {
	createEngineRecoveryState,
	decideProviderFailureRecovery,
	handleLengthContinuation,
	resetRecoveryCountersOnResponse,
} from "./engine-recovery.ts";
import { createTurnGuardState, MAX_ESCALATED_OUTPUT_TOKENS } from "./turn-guard.ts";

describe("engine-recovery", () => {
	test("decideProviderFailureRecovery handles reasoning loop, post-tool reconcile, context overflow, and non-turn-consuming transport stall", () => {
		const state = createEngineRecoveryState();
		state.postToolBoundaryPending = true;

		expect(
			decideProviderFailureRecovery(
				state,
				{ deferred: true, recoverable: true, reason: "reasoning_loop", hadVisibleOutput: false },
				{ model: "gpt-5", deadline: null },
			),
		).toEqual({ action: "retry", reason: "provider_reasoning_loop", consumeTurn: true });

		expect(
			decideProviderFailureRecovery(
				state,
				{ deferred: true, recoverable: true, reason: "transient", hadVisibleOutput: false },
				{ model: "gpt-5", deadline: null },
			),
		).toEqual({ action: "retry", reason: "post_tool_provider_failure", consumeTurn: true });
		expect(state.reconcileOnlyNextAttempt).toBe(true);

		expect(
			decideProviderFailureRecovery(
				state,
				{
					deferred: true,
					recoverable: true,
					reason: "context_overflow",
					errorEvent: { type: "error", error: "prompt too long" },
				},
				{ model: "unknown-model-x", deadline: null },
			),
		).toEqual({ action: "retry", reason: "context_overflow", consumeTurn: true });
		expect(state.contextOverflowScale).toBeCloseTo(0.7, 5);

		expect(
			decideProviderFailureRecovery(
				state,
				{
					deferred: true,
					recoverable: true,
					reason: "stall",
					hadVisibleOutput: false,
					errorEvent: { type: "error", error: "stream stalled after 30s" },
				},
				{ model: "gpt-5", deadline: null },
			),
		).toEqual({ action: "retry", reason: "provider_transport_stall", consumeTurn: false });

		// Aborted caller fails closed.
		const ac = new AbortController();
		ac.abort();
		expect(
			decideProviderFailureRecovery(
				state,
				{ deferred: true, recoverable: true, reason: "reasoning_loop" },
				{ model: "gpt-5", deadline: null, signal: ac.signal },
			),
		).toEqual({ action: "abort" });
	});

	test("resetRecoveryCountersOnResponse preserves reconcileOnlyNextAttempt on blank prose recovery", () => {
		const state = createEngineRecoveryState();
		state.reconcileOnlyNextAttempt = true;
		state.postToolBoundaryPending = true;
		state.transportStallRecoveries = 2;

		resetRecoveryCountersOnResponse(state, { assistantText: "   ", endTurn: true });
		expect(state.reconcileOnlyNextAttempt).toBe(true);
		expect(state.transportStallRecoveries).toBe(0);

		resetRecoveryCountersOnResponse(state, { assistantText: "Final answer.", endTurn: true });
		expect(state.reconcileOnlyNextAttempt).toBe(false);
	});

	test("handleLengthContinuation escalates thinking-only budget, stops on stalled repeat, and enforces steering budget", () => {
		const state = createEngineRecoveryState();
		const guard = createTurnGuardState(4096);
		const steered: string[] = [];
		const emitLifecycle = (stateName: string, opts?: Record<string, unknown>) =>
			({ type: "lifecycle", lifecycle: { state: stateName, ...opts } }) as never;

		// Thinking-only truncation (empty text): grows token budget and requests continuation.
		const first = handleLengthContinuation({
			state,
			guard,
			assistantText: "   ",
			messages: [],
			totalUsage: { input: 0, output: 0, cacheHit: 0, cacheMiss: 0 },
			attemptMetadata: { attemptId: "a1", attemptNumber: 0, provider: "openai" },
			emitLifecycle,
			trySteer: (t) => {
				steered.push(t);
				return true;
			},
		});
		expect(first.outcome).toBe("continue");
		expect(guard.maxTokensForAttempt).toBe(Math.min(8192, MAX_ESCALATED_OUTPUT_TOKENS));
		expect(steered.length).toBe(1);

		// Second continuation with real prose progress triggers wrap-up prompt.
		const second = handleLengthContinuation({
			state,
			guard,
			assistantText: "chunk one of output",
			messages: [],
			totalUsage: { input: 0, output: 0, cacheHit: 0, cacheMiss: 0 },
			attemptMetadata: { attemptId: "a2", attemptNumber: 1, provider: "openai" },
			emitLifecycle,
			trySteer: (t) => {
				steered.push(t);
				return true;
			},
		});
		expect(second.outcome).toBe("continue");
		expect(steered[1]).toContain("Do NOT reproduce or continue");

		// Identical tail stalls with no-progress abort.
		const stalled = handleLengthContinuation({
			state,
			guard,
			assistantText: "chunk one of output",
			messages: [],
			totalUsage: { input: 0, output: 0, cacheHit: 0, cacheMiss: 0 },
			attemptMetadata: { attemptId: "a3", attemptNumber: 2, provider: "openai" },
			emitLifecycle,
			trySteer: () => true,
		});
		expect(stalled.outcome).toBe("abort");
		expect(stalled.events.at(-1)?.type).toBe("error");
	});
});
