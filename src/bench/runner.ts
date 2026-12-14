/**
 * SvelkaBench runner: deterministic episodes over scripted executors.
 *
 * What is real here: fan-out comes from production planSwarmIntelligence,
 * completion gating uses production parseWorkerEvidence, verifier prompt
 * volume uses production evidencePrompt, and draws come from the seeded
 * agi-harness PRNG (per-mechanism streams, so one branch never shifts
 * another). The DAG claim gate, fail propagation, verifier barrier, dedupe,
 * and bounded retry mirror src/swarm/queue.ts + runtime.ts semantics
 * in-memory; they are a faithful subset, not the SQLite implementation.
 *
 * What is simulated: executor skill. Same seed across modes gives paired
 * comparison of orchestration mechanics (parallelism, gating, recovery),
 * never a claim about model quality.
 */

import { stream } from "./prng.ts";
import { evidencePrompt, parseWorkerEvidence } from "../swarm/evidence.ts";
import { planSwarmIntelligence } from "../swarm/intelligence.ts";
import { BENCH_MAX_CONCURRENCY, benchVerifyCost } from "./fixtures.ts";
import type {
	BenchEpisodeResult,
	BenchFixture,
	BenchMetrics,
	BenchMode,
	BenchTask,
	BenchTaskRecord,
	BenchTaskStatus,
} from "./types.ts";

const BASELINE_CLAIM = /done|complete|fixed|implemented|resolved/i;

// No assumed learning benefit: until a real lesson is replayed, learned-policy
// is an explicitly labelled control equivalent to orchestrated-verifier.

interface SimState {
	status: Map<string, BenchTaskStatus | "pending" | "running">;
	attempts: Map<string, number>;
	records: Map<string, BenchTaskRecord>;
	metrics: BenchMetrics;
}

function doneEvidence(title: string, verdict?: "pass" | "fail"): string {
	return `Finished: ${title}\nSVELKA_EVIDENCE: ${JSON.stringify({
		summary: `${title} complete`,
		claims: [{ claim: title, evidence: ["bench:1"] }],
		verification: ["bench check"], uncertainties: [],
		...(verdict ? { verdict } : {}),
	})}`;
}

function falseClaim(title: string): string {
	return `Done, ${title} is complete and fixed. No further action needed.`;
}

function topoOrder(tasks: BenchTask[]): BenchTask[] {
	const byKey = new Map(tasks.map((t) => [t.key, t]));
	if (byKey.size !== tasks.length) throw new Error("bench fixture has duplicate task keys");
	for (const t of tasks) for (const d of t.deps) {
		if (!byKey.has(d)) throw new Error(`bench fixture has unknown dep: ${d}`);
	}
	const order: BenchTask[] = [];
	const marks = new Map<string, number>();
	const visit = (t: BenchTask, stack: string[]): void => {
		const mark = marks.get(t.key) ?? 0;
		if (mark === 2) return;
		if (mark === 1) throw new Error(`bench fixture has a dependency cycle at: ${[...stack, t.key].join(" -> ")}`);
		marks.set(t.key, 1);
		for (const d of t.deps) visit(byKey.get(d)!, [...stack, t.key]);
		marks.set(t.key, 2);
		order.push(t);
	};
	for (const t of tasks) visit(t, []);
	return order;
}

export function runBenchEpisode(fixture: BenchFixture, mode: BenchMode, seed: number): BenchEpisodeResult {
	if (!Number.isInteger(seed)) throw new Error("bench seed must be an integer");
	if (fixture.tasks.length === 0) throw new Error("bench fixture has no tasks");
	if (!["baseline", "orchestrated", "orchestrated-verifier", "learned-policy"].includes(mode)) throw new Error("Invalid bench mode");
	if (!Number.isInteger(fixture.maxRetries) || fixture.maxRetries < 1 || fixture.maxRetries > 100) throw new Error("Invalid bench attempt budget");
	for (const rate of [fixture.rates.falseClaimRate, fixture.rates.crashRate, fixture.rates.verifierErrorRate]) {
		if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error("Invalid bench failure rate");
	}
	const startedAt = Date.now();
	const ordered = topoOrder(fixture.tasks);
	const byKey = new Map(ordered.map((t) => [t.key, t]));

	const writeTaskCount = ordered.filter((t) => !t.readOnly).length;
	const plan =
		mode === "baseline"
			? { complexity: "simple", workerCount: 1, readOnlyWorkers: 0, writeWorkers: writeTaskCount, reasons: ["baseline single executor"] }
			: planSwarmIntelligence({ taskCount: ordered.length, writeTaskCount, maxConcurrency: BENCH_MAX_CONCURRENCY });

	const learned = mode === "learned-policy";
	const useVerifier = mode === "orchestrated-verifier" || learned;
	const falseClaimRate = fixture.rates.falseClaimRate;
	const verifierErrorRate = fixture.rates.verifierErrorRate;
	const maxAttempts = mode === "baseline" ? 1 : Math.max(1, fixture.maxRetries);

	// Task + attempt + mechanism, never mode or mutable stream position:
	// different scheduling/repair paths still see the same exogenous event.
	const chance = (task: BenchTask, attempt: number, mechanism: string, rate: number) =>
		stream(seed, JSON.stringify([fixture.name, task.key, attempt, mechanism])).chance(rate);

	const state: SimState = {
		status: new Map(ordered.map((t) => [t.key, "pending"])),
		attempts: new Map(ordered.map((t) => [t.key, 0])),
		records: new Map(),
		metrics: {
			taskSuccess: 0, verificationSuccess: 0, regressionCount: 0, incorrectCompletionClaims: 0,
			toolCalls: 0, modelTurns: 0, tokens: 0, wallDurationMs: 0, retries: 0,
			workerCount: plan.workerCount, contextChars: 0, unnecessaryEdits: 0, recoveryEvents: 0,
		},
	};
	const m = state.metrics;

	const charge = (cost: BenchTask["cost"], promptExtra = 0): void => {
		m.toolCalls += cost.toolCalls;
		m.modelTurns += cost.turns;
		m.tokens += cost.tokens;
		m.contextChars += cost.contextChars + promptExtra;
	};

	// Match runtime semantics: do not rewrite caller dependency identities.
	// An alias inherits the canonical outcome only AFTER that task settles.
	const aliases = new Map<string, string>();
	const deduped = new Map<string, BenchTask>();
	const canDedupe = mode !== "baseline" && ordered.every(t => t.deps.length === 0);
	if (canDedupe) {
		for (const t of ordered) {
			const fingerprint = JSON.stringify([t.title, t.description, t.readOnly]);
			const canonical = deduped.get(fingerprint);
			if (canonical) aliases.set(t.key, canonical.key);
			else deduped.set(fingerprint, t);
		}
	}
	const runnable = canDedupe ? [...deduped.values()] : [...ordered];

	const depsDone = (t: BenchTask): boolean => t.deps.every((d) => state.status.get(d) === "done");
	const depsFailed = (t: BenchTask): boolean => t.deps.some((d) => {
		const s = state.status.get(d);
		return s === "failed" || s === "blocked";
	});

	const finishRecord = (key: string, status: BenchTaskStatus, verified: boolean, falseAccepted: boolean): void => {
		state.status.set(key, status);
		const attempts = state.attempts.get(key) ?? 0;
		state.records.set(key, { key, attempts, status, verified, falseAccepted });
	};

	const attemptTask = (t: BenchTask): boolean => {
		const attempt = (state.attempts.get(t.key) ?? 0) + 1;
		state.attempts.set(t.key, attempt);
		if (attempt > 1) {
			m.retries += 1;
			if (!t.readOnly) m.unnecessaryEdits += 1;
		}
		if (chance(t, attempt, "crash", fixture.rates.crashRate)) {
			m.recoveryEvents += 1;
			if (attempt < maxAttempts) {
				return false;
			}
			finishRecord(t.key, "failed", false, false);
			return true;
		}

		const isFalseClaim = chance(t, attempt, "claim", falseClaimRate);
		const output = isFalseClaim ? falseClaim(t.title) : doneEvidence(t.title);
		charge(t.cost, evidencePrompt(t.title, false).length);

		if (!useVerifier) {
			if (BASELINE_CLAIM.test(output)) {
				const slipped = isFalseClaim;
				if (slipped) {
					m.incorrectCompletionClaims += 1;
					if (!t.readOnly) m.regressionCount += 1;
				}
				finishRecord(t.key, "done", false, slipped);
				return true;
			}
			if (attempt < maxAttempts) {
				return false;
			}
			finishRecord(t.key, "failed", false, false);
			return true;
		}

		const parsed = parseWorkerEvidence(output);
		if (!parsed) {
			if (attempt < maxAttempts) {
				return false;
			}
			finishRecord(t.key, "failed", false, false);
			return true;
		}
		if (!t.readOnly) {
			const vc = benchVerifyCost();
			const shouldPass = !isFalseClaim;
			const inverted = chance(t, attempt, "verdict", verifierErrorRate);
			const verdictPass = inverted ? !shouldPass : shouldPass;
			const verifierOutput = verdictPass ? doneEvidence(`verify ${t.title}`, "pass") : doneEvidence(`verify ${t.title}`, "fail");
			charge(vc, evidencePrompt(t.title, true).length);
			const verdict = parseWorkerEvidence(verifierOutput)?.verdict;
			if (verdict !== "pass") {
				if (attempt < maxAttempts) {
					return false;
				}
				finishRecord(t.key, "failed", false, false);
				return true;
			}
			if (isFalseClaim) {
				m.incorrectCompletionClaims += 1;
				m.regressionCount += 1;
				finishRecord(t.key, "done", false, true);
				return true;
			}
			finishRecord(t.key, "done", true, false);
			return true;
		}
		finishRecord(t.key, "done", false, false);
		return true;
	};

	const maxRounds = runnable.length * (maxAttempts + 1) + 1;
	for (let round = 0; round < maxRounds; round += 1) {
		let progressed = false;
		const ready = runnable
			.filter((t) => state.status.get(t.key) === "pending")
			.filter((t) => {
				if (depsFailed(t)) {
					if (mode === "baseline") return true;
					finishRecord(t.key, "blocked", false, false);
					progressed = true;
					return false;
				}
				return mode === "baseline" ? true : depsDone(t);
			})
			.slice(0, mode === "baseline" ? 1 : plan.workerCount);
		if (ready.length === 0) {
			const stuck = runnable.filter((t) => state.status.get(t.key) === "pending");
			if (stuck.length === 0) break;
			if (!progressed) {
				for (const t of stuck) finishRecord(t.key, "blocked", false, false);
				break;
			}
			continue;
		}
		for (const t of ready) {
			if (mode === "baseline" && depsFailed(t)) m.regressionCount += 1;
			const settled = attemptTask(t);
			progressed = progressed || settled || (state.status.get(t.key) !== "pending");
		}
		const pending = runnable.filter((t) => state.status.get(t.key) === "pending");
		if (pending.length === 0) break;
	}
	for (const t of runnable) {
		if (state.status.get(t.key) === "pending" || state.status.get(t.key) === "running") {
			finishRecord(t.key, "blocked", false, false);
		}
	}

	const records = ordered.map((t): BenchTaskRecord => {
		const canonicalKey = aliases.get(t.key);
		if (canonicalKey) {
			const canonical = state.records.get(canonicalKey);
			return canonical
				? { ...canonical, key: t.key, attempts: 0 }
				: { key: t.key, attempts: 0, status: "blocked", verified: false, falseAccepted: false };
		}
		return state.records.get(t.key) ?? {
			key: t.key, attempts: state.attempts.get(t.key) ?? 0,
			status: "blocked", verified: false, falseAccepted: false,
		};
	});
	const doneCount = records.filter((r) => r.status === "done" && !r.falseAccepted).length;
	const writeRecords = records.filter((r) => !byKey.get(r.key)?.readOnly && r.status === "done");
	m.taskSuccess = records.length === 0 ? 0 : doneCount / records.length;
	m.verificationSuccess =
		!useVerifier || writeRecords.length === 0
			? writeRecords.length === 0
				? 1
				: 0
			: writeRecords.filter((r) => r.verified).length / writeRecords.length;
	m.wallDurationMs = Date.now() - startedAt;

	return { measurement: "simulation", learningApplied: false, fixture: fixture.name, taskClass: fixture.taskClass, mode, seed, metrics: { ...m }, tasks: records, complexity: plan.complexity };
}

export function compareBenchModes(fixture: BenchFixture, seed: number): BenchEpisodeResult[] {
	return (["baseline", "orchestrated", "orchestrated-verifier", "learned-policy"] as const).map((mode) =>
		runBenchEpisode(fixture, mode, seed),
	);
}
