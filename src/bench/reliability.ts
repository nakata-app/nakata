import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SwarmQueue } from "../swarm/queue.ts";
import { BENCH_FIXTURES } from "./fixtures.ts";
import { compareBenchModes } from "./runner.ts";
import type { BenchMode } from "./types.ts";

export interface LogicalLoadOptions {
	taskCount?: number;
	workerCount?: number;
	maxActive?: number;
	transientEvery?: number;
	crashEvery?: number;
	workDelayMs?: number;
}

export interface LogicalLoadResult {
	measurement: "deterministic-load";
	taskCount: number;
	workerCount: number;
	maxActive: number;
	done: number;
	failed: number;
	transientRetries: number;
	reclaimedLeases: number;
	peakActive: number;
	durationMs: number;
	p95TaskMs: number;
	throughputPerSecond: number;
	modelCalls: 0;
	estimatedUsd: 0;
}

function integer(name: string, value: number, min: number, max: number): number {
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${name} must be an integer between ${min} and ${max}`);
	}
	return value;
}

function percentile95(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

/**
 * Exercises the real SQLite SwarmQueue with hundreds of logical workers while
 * replacing model calls with deterministic in-process work. Transient failures
 * and expired leases are retried immediately by backdating only the benchmark's
 * own retry clock; production backoff constants remain untouched.
 */
export async function runLogicalLoadScenario(options: LogicalLoadOptions = {}): Promise<LogicalLoadResult> {
	const taskCount = integer("taskCount", options.taskCount ?? 500, 1, 1_000);
	const workerCount = integer("workerCount", options.workerCount ?? 64, 1, 128);
	const maxActive = integer("maxActive", options.maxActive ?? 32, 1, 1_000);
	const transientEvery = integer("transientEvery", options.transientEvery ?? 17, 0, 1_000);
	const crashEvery = integer("crashEvery", options.crashEvery ?? 29, 0, 1_000);
	const workDelayMs = integer("workDelayMs", options.workDelayMs ?? 1, 0, 1_000);
	const root = mkdtempSync(join(tmpdir(), "svelka-reliability-load-"));
	const queue = new SwarmQueue(join(root, "queue.db"));
	const attempts = new Map<number, number>();
	const firstStarted = new Map<number, number>();
	const latencies: number[] = [];
	let active = 0;
	let peakActive = 0;
	let transientRetries = 0;
	let reclaimedLeases = 0;
	const startedAt = performance.now();

	try {
		for (let i = 0; i < taskCount; i++) queue.add(`logical-${i + 1}`, "", 0, 3);

		const worker = async (index: number): Promise<void> => {
			const workerId = `bench-${index}`;
			for (;;) {
				const task = queue.claim(workerId, maxActive);
				if (!task) {
					const stats = queue.stats();
					if (stats.pending === 0 && stats.running === 0) return;
					await Bun.sleep(0);
					continue;
				}
				const attempt = (attempts.get(task.id) ?? 0) + 1;
				attempts.set(task.id, attempt);
				if (!firstStarted.has(task.id)) firstStarted.set(task.id, performance.now());
				active++;
				peakActive = Math.max(peakActive, active);
				if (workDelayMs > 0) await Bun.sleep(workDelayMs);
				active--;

				if (attempt === 1 && crashEvery > 0 && task.id % crashEvery === 0) {
					queue.backdateClaim(task.id, Date.now() - 121_000);
					const swept = queue.sweep();
					reclaimedLeases += swept.reclaimed;
					queue.backdateBackoff(task.id, Date.now() - 1);
					continue;
				}
				if (attempt === 1 && transientEvery > 0 && task.id % transientEvery === 0) {
					queue.fail(workerId, task.id, "deterministic transient fault");
					queue.backdateBackoff(task.id, Date.now() - 1);
					transientRetries++;
					continue;
				}

				if (!queue.complete(workerId, task.id, "deterministic success")) {
					throw new Error(`lost task ownership for ${task.id}`);
				}
				latencies.push(performance.now() - (firstStarted.get(task.id) ?? performance.now()));
			}
		};

		await Promise.all(Array.from({ length: workerCount }, (_, index) => worker(index + 1)));
		const stats = queue.stats();
		const durationMs = performance.now() - startedAt;
		return {
			measurement: "deterministic-load",
			taskCount,
			workerCount,
			maxActive,
			done: stats.done,
			failed: stats.failed,
			transientRetries,
			reclaimedLeases,
			peakActive,
			durationMs,
			p95TaskMs: percentile95(latencies),
			throughputPerSecond: durationMs > 0 ? (stats.done / durationMs) * 1_000 : stats.done,
			modelCalls: 0,
			estimatedUsd: 0,
		};
	} finally {
		queue.close();
		rmSync(root, { recursive: true, force: true });
	}
}

export interface QueueRecoveryResult {
	taskCount: number;
	interrupted: number;
	requeued: number;
	done: number;
	failed: number;
}

export function runQueueRecoveryScenario(taskCount = 120, interrupted = 24): QueueRecoveryResult {
	integer("taskCount", taskCount, 1, 1_000);
	integer("interrupted", interrupted, 1, taskCount);
	const root = mkdtempSync(join(tmpdir(), "svelka-reliability-recovery-"));
	const db = join(root, "queue.db");
	const queue = new SwarmQueue(db);
	const claimed: number[] = [];
	try {
		for (let i = 0; i < taskCount; i++) queue.add(`recover-${i + 1}`);
		for (let i = 0; i < interrupted; i++) {
			const task = queue.claim(`dead-${i + 1}`);
			if (!task) throw new Error("failed to create interrupted fixture");
			claimed.push(task.id);
		}
	} finally {
		queue.close();
	}

	const reopened = new SwarmQueue(db);
	try {
		const requeued = reopened.requeueRunning(claimed);
		for (;;) {
			const task = reopened.claim("recovery-worker");
			if (!task) break;
			reopened.complete("recovery-worker", task.id, "recovered");
		}
		const stats = reopened.stats();
		return { taskCount, interrupted, requeued, done: stats.done, failed: stats.failed };
	} finally {
		reopened.close();
		rmSync(root, { recursive: true, force: true });
	}
}

export function runQueueCancellationScenario(taskCount = 100, running = 12): { cancelled: number; pending: number; active: number } {
	integer("taskCount", taskCount, 1, 1_000);
	integer("running", running, 0, taskCount);
	const root = mkdtempSync(join(tmpdir(), "svelka-reliability-cancel-"));
	const queue = new SwarmQueue(join(root, "queue.db"));
	try {
		for (let i = 0; i < taskCount; i++) queue.add(`cancel-${i + 1}`);
		for (let i = 0; i < running; i++) queue.claim(`worker-${i + 1}`);
		queue.cancel();
		const records = queue.taskRecords();
		const stats = queue.stats();
		return {
			cancelled: records.filter((record) => record.status === "cancelled").length,
			pending: stats.pending,
			active: stats.running,
		};
	} finally {
		queue.close();
		rmSync(root, { recursive: true, force: true });
	}
}

export function runCorruptQueueProbe(): { rejected: boolean; error: string } {
	const root = mkdtempSync(join(tmpdir(), "svelka-reliability-corrupt-"));
	const db = join(root, "queue.db");
	writeFileSync(db, "not-a-sqlite-database\n");
	try {
		let queue: SwarmQueue | undefined;
		try {
			queue = new SwarmQueue(db);
			return { rejected: false, error: "" };
		} catch (error) {
			return { rejected: true, error: error instanceof Error ? error.message : String(error) };
		} finally {
			queue?.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

export interface GoldenModeMetrics {
	cases: number;
	meanTaskSuccess: number;
	incorrectCompletionClaims: number;
	recoveryEvents: number;
	modelTurns: number;
	simulatedTokens: number;
}

export interface GoldenReliabilityResult {
	measurement: "simulation";
	seeds: number[];
	fixtures: number;
	modes: Record<BenchMode, GoldenModeMetrics>;
}

export function runGoldenReliabilitySuite(seeds: readonly number[] = [7, 19, 42]): GoldenReliabilityResult {
	if (seeds.length === 0 || seeds.some(seed => !Number.isInteger(seed))) throw new Error("golden seeds must be non-empty integers");
	const totals = Object.fromEntries(
		(["baseline", "orchestrated", "orchestrated-verifier", "learned-policy"] as const).map(mode => [
			mode,
			{ cases: 0, taskSuccess: 0, incorrectCompletionClaims: 0, recoveryEvents: 0, modelTurns: 0, simulatedTokens: 0 },
		]),
	) as Record<BenchMode, { cases: number; taskSuccess: number; incorrectCompletionClaims: number; recoveryEvents: number; modelTurns: number; simulatedTokens: number }>;

	for (const fixture of BENCH_FIXTURES) {
		for (const seed of seeds) {
			for (const episode of compareBenchModes(fixture, seed)) {
				const total = totals[episode.mode];
				total.cases++;
				total.taskSuccess += episode.metrics.taskSuccess;
				total.incorrectCompletionClaims += episode.metrics.incorrectCompletionClaims;
				total.recoveryEvents += episode.metrics.recoveryEvents;
				total.modelTurns += episode.metrics.modelTurns;
				total.simulatedTokens += episode.metrics.tokens;
			}
		}
	}

	const modes = Object.fromEntries(
		Object.entries(totals).map(([mode, total]) => [
			mode,
			{
				cases: total.cases,
				meanTaskSuccess: total.cases ? total.taskSuccess / total.cases : 0,
				incorrectCompletionClaims: total.incorrectCompletionClaims,
				recoveryEvents: total.recoveryEvents,
				modelTurns: total.modelTurns,
				simulatedTokens: total.simulatedTokens,
			},
		]),
	) as Record<BenchMode, GoldenModeMetrics>;
	return { measurement: "simulation", seeds: [...seeds], fixtures: BENCH_FIXTURES.length, modes };
}
