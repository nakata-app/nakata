import { expect, test } from "bun:test";
import { runBenchEpisode } from "./runner.ts";
import type { BenchFixture, BenchTask } from "./types.ts";

const cost = { toolCalls: 1, turns: 1, tokens: 10, contextChars: 50 };
function task(key: string): BenchTask {
	return { key, title: key, description: key, taskClass: "exploration", readOnly: true, deps: [], cost };
}
function fixture(tasks = [task("a")]): BenchFixture {
	return { name: "integrity", taskClass: "exploration", description: "controlled input", tasks,
		rates: { falseClaimRate: 0, crashRate: 0, verifierErrorRate: 0 }, maxRetries: 3 };
}
function stable(result: ReturnType<typeof runBenchEpisode>) {
	return { ...result, mode: "ignored", metrics: { ...result.metrics, wallDurationMs: 0 } };
}

test("learned-policy does not receive fabricated statistical advantages", () => {
	const f = fixture([{ ...task("a"), readOnly: false }, task("b")]);
	f.rates = { falseClaimRate: 0.4, crashRate: 0.2, verifierErrorRate: 0.3 };
	for (let seed = 0; seed < 50; seed++) {
		const control = runBenchEpisode(f, "orchestrated-verifier", seed);
		const learned = runBenchEpisode(f, "learned-policy", seed);
		expect(stable(learned)).toEqual(stable(control));
		expect(learned.measurement).toBe("simulation");
		expect(learned.learningApplied).toBe(false);
	}
});

test("same task-attempt sees the same crash across orchestration modes", () => {
	const f = fixture();
	f.maxRetries = 1;
	f.rates.crashRate = 0.5;
	for (let seed = 0; seed < 50; seed++) {
		const base = runBenchEpisode(f, "baseline", seed);
		const parallel = runBenchEpisode(f, "orchestrated", seed);
		expect(base.tasks).toEqual(parallel.tasks);
	}
});

test("duplicate aliases cannot succeed when canonical execution failed", () => {
	const f = fixture([task("a"), { ...task("a"), key: "alias" }]);
	f.rates.crashRate = 1;
	f.maxRetries = 1;
	const result = runBenchEpisode(f, "orchestrated", 1);
	expect(result.tasks.map(t => t.status)).toEqual(["failed", "failed"]);
	expect(result.metrics.taskSuccess).toBe(0);
});

test("retries count actual extra attempts exactly once", () => {
	const f = fixture();
	f.rates.crashRate = 1;
	const result = runBenchEpisode(f, "orchestrated", 1);
	expect(result.tasks[0]?.attempts).toBe(3);
	expect(result.metrics.retries).toBe(2);
	expect(result.metrics.unnecessaryEdits).toBe(0);
});

test("false completion is not counted as successful task execution", () => {
	const f = fixture();
	f.rates.falseClaimRate = 1;
	const result = runBenchEpisode(f, "baseline", 1);
	expect(result.metrics.incorrectCompletionClaims).toBe(1);
	expect(result.metrics.taskSuccess).toBe(0);
});

test("quoted task titles cannot corrupt synthetic evidence JSON", () => {
	const f = fixture([{ ...task("a"), title: 'inspect "quoted" input' }]);
	expect(runBenchEpisode(f, "orchestrated-verifier", 1).metrics.taskSuccess).toBe(1);
});

test("duplicate identities and invalid rates fail before scoring", () => {
	expect(() => runBenchEpisode(fixture([task("a"), task("a")]), "baseline", 1)).toThrow("duplicate task keys");
	const f = fixture();
	f.rates.crashRate = Number.NaN;
	expect(() => runBenchEpisode(f, "baseline", 1)).toThrow("failure rate");
});
