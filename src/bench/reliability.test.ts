import { expect, test } from "bun:test";
import { resolveCanaryPolicy } from "./canary-policy.ts";
import { runProviderChaosMatrix } from "./provider-chaos.ts";
import {
	runCorruptQueueProbe,
	runGoldenReliabilitySuite,
	runLogicalLoadScenario,
	runQueueCancellationScenario,
	runQueueRecoveryScenario,
} from "./reliability.ts";

test("500-task deterministic load exercises retries and lease recovery without model calls", async () => {
	const result = await runLogicalLoadScenario({
		taskCount: 500,
		workerCount: 64,
		maxActive: 32,
		transientEvery: 17,
		crashEvery: 29,
		workDelayMs: 1,
	});
	expect(result.done).toBe(500);
	expect(result.failed).toBe(0);
	expect(result.peakActive).toBeGreaterThan(1);
	expect(result.peakActive).toBeLessThanOrEqual(32);
	expect(result.transientRetries).toBeGreaterThan(0);
	expect(result.reclaimedLeases).toBeGreaterThan(0);
	expect(result.modelCalls).toBe(0);
	expect(result.estimatedUsd).toBe(0);
	expect(result.p95TaskMs).toBeGreaterThan(0);
	expect(result.throughputPerSecond).toBeGreaterThan(0);
}, 15_000);

test("queue restart requeues interrupted work and drains every task", () => {
	const result = runQueueRecoveryScenario(120, 24);
	expect(result).toEqual({ taskCount: 120, interrupted: 24, requeued: 24, done: 120, failed: 0 });
});

test("queue cancellation settles pending and running work without leaving active slots", () => {
	const result = runQueueCancellationScenario(100, 12);
	expect(result).toEqual({ cancelled: 100, pending: 0, active: 0 });
});

test("corrupt SQLite state fails closed", () => {
	const result = runCorruptQueueProbe();
	expect(result.rejected).toBe(true);
	expect(result.error.length).toBeGreaterThan(0);
});

test("provider fault matrix distinguishes safe retry from unsafe replay", async () => {
	const results = Object.fromEntries((await runProviderChaosMatrix()).map(result => [result.name, result]));
	expect(results["429-recovers"]).toMatchObject({ calls: 2, recovered: true, done: true });
	expect(results["503-recovers"]).toMatchObject({ calls: 2, recovered: true, done: true });
	expect(results["timeout-recovers"]).toMatchObject({ calls: 2, recovered: true, done: true });
	expect(results["transport-reset-recovers"]).toMatchObject({ calls: 2, recovered: true, done: true });
	expect(results["empty-stream-recovers"]).toMatchObject({ calls: 2, recovered: true, done: true });
	expect(results["partial-stream-never-replays"]).toMatchObject({
		calls: 1,
		recovered: false,
		done: false,
		text: "partial-before-close",
	});
	expect(results["fatal-400-does-not-retry"]?.calls).toBe(1);
	expect(results["fatal-400-does-not-retry"]?.error).toContain("bad request");
	expect(results["pre-aborted-never-calls-provider"]?.calls).toBe(0);
	expect(results["pre-aborted-never-calls-provider"]?.error).toContain("aborted");
});

test("golden reliability suite is deterministic and verifier does not increase false accepts", () => {
	const first = runGoldenReliabilitySuite([7, 19, 42]);
	const second = runGoldenReliabilitySuite([7, 19, 42]);
	expect(second).toEqual(first);
	expect(first.fixtures).toBeGreaterThanOrEqual(8);
	expect(first.modes.baseline.cases).toBe(first.fixtures * 3);
	expect(first.modes["orchestrated-verifier"].incorrectCompletionClaims)
		.toBeLessThanOrEqual(first.modes.baseline.incorrectCompletionClaims);
	expect(first.modes.orchestrated.recoveryEvents).toBeGreaterThan(0);
	expect(first.modes["orchestrated-verifier"].simulatedTokens).toBeGreaterThan(0);
});

test("live provider canary stays opt-in and cannot exceed its hard budget", () => {
	expect(resolveCanaryPolicy({})).toEqual({ enabled: false, calls: 2, maxOutputTokens: 32 });
	expect(resolveCanaryPolicy({
		SVELKA_LIVE_CANARY: "1",
		SVELKA_CANARY_CALLS: "1",
		SVELKA_CANARY_MAX_OUTPUT_TOKENS: "8",
		SVELKA_CANARY_MODEL: "deepseek-v4-flash",
	})).toEqual({
		enabled: true,
		calls: 1,
		maxOutputTokens: 8,
		model: "deepseek-v4-flash",
	});
	expect(() => resolveCanaryPolicy({ SVELKA_CANARY_CALLS: "4" })).toThrow("between 1 and 3");
	expect(() => resolveCanaryPolicy({ SVELKA_CANARY_MAX_OUTPUT_TOKENS: "65" })).toThrow("between 8 and 64");
});
