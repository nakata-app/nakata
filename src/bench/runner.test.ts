import { expect, test } from "bun:test";
import { BENCH_FIXTURES } from "./fixtures.ts";
import { compareBenchModes, runBenchEpisode } from "./runner.ts";
import type { BenchFixture } from "./types.ts";

function withoutWallClock(episode: ReturnType<typeof runBenchEpisode>) {
	return { ...episode, metrics: { ...episode.metrics, wallDurationMs: 0 } };
}

function fixtureByName(name: string): BenchFixture {
	const found = BENCH_FIXTURES.find((f) => f.name === name);
	if (!found) throw new Error(`missing bench fixture: ${name}`);
	return found;
}

test("bench episodes are deterministic for the same seed", () => {
	const fixture = fixtureByName("bugfix-null-guard");
	for (const mode of ["baseline", "orchestrated", "orchestrated-verifier", "learned-policy"] as const) {
		expect(withoutWallClock(runBenchEpisode(fixture, mode, 42))).toEqual(withoutWallClock(runBenchEpisode(fixture, mode, 42)));
	}
});

test("bench fan-out respects the production concurrency budget", () => {
	for (const fixture of BENCH_FIXTURES) {
		const baseline = runBenchEpisode(fixture, "baseline", 7);
		expect(baseline.metrics.workerCount).toBe(1);
		expect(baseline.complexity).toBe("simple");
		for (const episode of compareBenchModes(fixture, 7)) {
			expect(episode.metrics.workerCount).toBeGreaterThanOrEqual(1);
			expect(episode.metrics.workerCount).toBeLessThanOrEqual(8);
			expect(episode.metrics.taskSuccess).toBeGreaterThanOrEqual(0);
			expect(episode.metrics.taskSuccess).toBeLessThanOrEqual(1);
		}
	}
});

test("verifier mode accepts fewer false completions than baseline on hostile input", () => {
	const fixture = fixtureByName("adversarial-state");
	let baselineFalse = 0;
	let verifierFalse = 0;
	for (let seed = 1; seed <= 5; seed += 1) {
		baselineFalse += runBenchEpisode(fixture, "baseline", seed).metrics.incorrectCompletionClaims;
		verifierFalse += runBenchEpisode(fixture, "orchestrated-verifier", seed).metrics.incorrectCompletionClaims;
	}
	expect(baselineFalse).toBeGreaterThan(0);
	expect(verifierFalse).toBeLessThanOrEqual(baselineFalse);
});

test("recovery fixture records recovery events instead of silently dropping work", () => {
	const fixture = fixtureByName("recovery-resume");
	let recoveries = 0;
	for (let seed = 1; seed <= 5; seed += 1) {
		recoveries += runBenchEpisode(fixture, "orchestrated", seed).metrics.recoveryEvents;
	}
	expect(recoveries).toBeGreaterThan(0);
});

test("orchestrated mode suppresses exact duplicate work that baseline repeats", () => {
	const read = { toolCalls: 3, turns: 2, tokens: 900, contextChars: 2400 };
	const duplicate: BenchFixture = {
		name: "bench-dedupe-probe",
		taskClass: "exploration",
		description: "Two identical probes must run once under orchestration.",
		tasks: [
			{ key: "a", title: "Same probe", description: "Same probe", taskClass: "exploration", readOnly: true, deps: [], cost: read },
			{ key: "b", title: "Same probe", description: "Same probe", taskClass: "exploration", readOnly: true, deps: [], cost: read },
		],
		rates: { falseClaimRate: 0, crashRate: 0, verifierErrorRate: 0 },
		maxRetries: 1,
	};
	const baseline = runBenchEpisode(duplicate, "baseline", 3);
	expect(baseline.tasks.find((t) => t.key === "a")?.attempts).toBe(1);
	expect(baseline.tasks.find((t) => t.key === "b")?.attempts).toBe(1);
	const orchestrated = runBenchEpisode(duplicate, "orchestrated", 3);
	expect(orchestrated.tasks.find((t) => t.key === "b")?.attempts).toBe(0);
	expect(orchestrated.tasks.filter((t) => t.status === "done")).toHaveLength(2);
});

test("bench rejects malformed fixtures instead of scoring them", () => {
	const empty: BenchFixture = {
		name: "empty", taskClass: "exploration", description: "empty",
		tasks: [], rates: { falseClaimRate: 0, crashRate: 0, verifierErrorRate: 0 }, maxRetries: 1,
	};
	expect(() => runBenchEpisode(empty, "baseline", 1)).toThrow();
	const read = { toolCalls: 1, turns: 1, tokens: 10, contextChars: 100 };
	const dangling: BenchFixture = {
		name: "dangling", taskClass: "exploration", description: "dangling dep",
		tasks: [{ key: "a", title: "A", description: "A", taskClass: "exploration", readOnly: true, deps: ["ghost"], cost: read }],
		rates: { falseClaimRate: 0, crashRate: 0, verifierErrorRate: 0 }, maxRetries: 1,
	};
	expect(() => runBenchEpisode(dangling, "orchestrated", 1)).toThrow();
	expect(() => runBenchEpisode(fixtureByName("bugfix-null-guard"), "baseline", 1.5)).toThrow();
});

test("compareBenchModes separates all four execution policies", () => {
	const episodes = compareBenchModes(fixtureByName("feature-flag"), 11);
	expect(episodes.map((e) => e.mode)).toEqual(["baseline", "orchestrated", "orchestrated-verifier", "learned-policy"]);
	for (const episode of episodes) {
		expect(episode.fixture).toBe("feature-flag");
		expect(episode.seed).toBe(11);
		expect(episode.metrics.wallDurationMs).toBeGreaterThanOrEqual(0);
		expect(episode.tasks.length).toBe(4);
	}
});
