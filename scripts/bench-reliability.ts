#!/usr/bin/env bun
import { runProviderChaosMatrix } from "../src/bench/provider-chaos.ts";
import {
	runCorruptQueueProbe,
	runGoldenReliabilitySuite,
	runLogicalLoadScenario,
	runQueueCancellationScenario,
	runQueueRecoveryScenario,
} from "../src/bench/reliability.ts";

function valueAfter(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

function intFlag(flag: string, fallback: number): number {
	const raw = valueAfter(flag);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value)) throw new Error(`${flag} requires an integer`);
	return value;
}

const quick = process.argv.includes("--quick");
const taskCount = intFlag("--tasks", quick ? 100 : 500);
const workerCount = intFlag("--workers", quick ? 32 : 64);
const maxActive = intFlag("--max-active", quick ? 16 : 32);

const load = await runLogicalLoadScenario({
	taskCount,
	workerCount,
	maxActive,
	transientEvery: 17,
	crashEvery: 29,
	workDelayMs: 1,
});
const providerFaults = await runProviderChaosMatrix();
const recovery = runQueueRecoveryScenario(quick ? 40 : 120, quick ? 8 : 24);
const cancellation = runQueueCancellationScenario(quick ? 40 : 100, quick ? 6 : 12);
const corruption = runCorruptQueueProbe();
const golden = runGoldenReliabilitySuite([7, 19, 42]);

const providerByName = Object.fromEntries(providerFaults.map(result => [result.name, result]));
const checks = {
	loadCompleted: load.done === taskCount && load.failed === 0,
	loadBounded: load.peakActive > 1 && load.peakActive <= maxActive,
	loadInjectedFaults: load.transientRetries > 0 && load.reclaimedLeases > 0,
	noModelSpend: load.modelCalls === 0 && load.estimatedUsd === 0,
	queueRecovered: recovery.done === recovery.taskCount && recovery.failed === 0 && recovery.requeued === recovery.interrupted,
	queueCancelled: cancellation.cancelled === (quick ? 40 : 100) && cancellation.pending === 0 && cancellation.active === 0,
	corruptionRejected: corruption.rejected,
	retryableFaultsRecover:
		providerByName["429-recovers"]?.recovered === true &&
		providerByName["503-recovers"]?.recovered === true &&
		providerByName["timeout-recovers"]?.recovered === true &&
		providerByName["transport-reset-recovers"]?.recovered === true &&
		providerByName["empty-stream-recovers"]?.recovered === true,
	unsafeReplayBlocked:
		providerByName["partial-stream-never-replays"]?.calls === 1 &&
		providerByName["fatal-400-does-not-retry"]?.calls === 1 &&
		providerByName["pre-aborted-never-calls-provider"]?.calls === 0,
	goldenVerifierNotWorse:
		golden.modes["orchestrated-verifier"].incorrectCompletionClaims <= golden.modes.baseline.incorrectCompletionClaims,
};

const report = {
	measurement: "low-cost-reliability",
	scope: {
		realMechanics: ["SwarmQueue SQLite claim/lease/recovery", "retry provider", "production bench planner/evidence parser"],
		simulated: ["model quality", "model latency", "model token pricing"],
	},
	load,
	providerFaults,
	persistence: { recovery, cancellation, corruption },
	golden,
	checks,
	pass: Object.values(checks).every(Boolean),
};

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.pass) process.exitCode = 1;
