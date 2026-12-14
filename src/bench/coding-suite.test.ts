import { expect, test } from "bun:test";
import { importCliHarnessSummary } from "./aggregate.ts";
import {
	CODING_SUITE,
	suiteHash,
	toCliHarnessSummary,
	type CodingTaskResult,
} from "./coding-suite.ts";

test("suiteHash is stable and changes when task files change", () => {
	const initialHash = suiteHash(CODING_SUITE);
	expect(typeof initialHash).toBe("string");
	expect(initialHash.length).toBe(64);
	expect(suiteHash(CODING_SUITE)).toBe(initialHash);

	const mutated = CODING_SUITE.map((task) =>
		task.id === "lru_cache"
			? { ...task, goal: `${task.goal} (mutated)` }
			: task,
	);
	expect(suiteHash(mutated)).not.toBe(initialHash);
});

test("each task specifies its targeted test file in the verify command", () => {
	for (const task of CODING_SUITE) {
		expect(task.verify[0]).toBe("bun");
		expect(task.verify[1]).toBe("test");
		const testFile = task.verify.at(-1);
		expect(typeof testFile).toBe("string");
		expect(testFile?.endsWith(".test.ts")).toBe(true);
		expect(Object.keys(task.files)).toContain(testFile!);
	}
});

test("toCliHarnessSummary formats correctly for bench aggregation", () => {
	const mockResults: CodingTaskResult[] = [
		{
			taskId: "lru_cache",
			model: "test-model",
			agentExitCode: 0,
			verifyExitCode: 0,
			costUsd: 0.001,
			tokens: 1500,
			durationMs: 3200,
		},
		{
			taskId: "toposort",
			model: "test-model",
			agentExitCode: 0,
			verifyExitCode: 1,
			costUsd: 0.002,
			tokens: 2500,
			durationMs: 5000,
		},
	];
	const hash = suiteHash(CODING_SUITE);
	const summary = toCliHarnessSummary(mockResults, hash);

	expect(summary.suite).toBe("coding-suite");
	expect(summary.suiteHash).toBe(hash);
	expect(summary.results.length).toBe(2);

	const [passResult, failResult] = summary.results;
	expect(passResult.ok).toBe(true);
	expect(passResult.qualityOk).toBe(true);
	expect(failResult.ok).toBe(true);
	expect(failResult.qualityOk).toBe(false);
});

test("importCliHarnessSummary excludes dry-run rows and enforces verifyOk + ok", () => {
	expect(
		importCliHarnessSummary({
			createdAt: "2026-11-07T00:00:00Z",
			dryRun: true,
			results: [
				{
					cli: "svelka",
					caseId: "c1",
					ok: true,
					qualityOk: null,
					verifyOk: null,
					durationMs: 0,
					model: null,
				},
			],
		}),
	).toEqual([]);

	const rows = importCliHarnessSummary({
		createdAt: "2026-11-07T00:00:00Z",
		results: [
			// Legacy dry-run signature: durationMs 0, model null, ok true, no tokens, empty preview
			{
				cli: "opencode",
				caseId: "dry-legacy",
				ok: true,
				qualityOk: null,
				verifyOk: null,
				durationMs: 0,
				model: null,
				inputTokens: null,
				outputTokens: null,
				answerPreview: "",
			},
			// Real run where qualityOk is true but verifyOk is false -> must be pass: false
			{
				cli: "opencode",
				caseId: "verify-failed",
				ok: false,
				qualityOk: true,
				verifyOk: false,
				durationMs: 12000,
				model: "opencode/big-pickle",
				inputTokens: 1000,
				outputTokens: 200,
				answerPreview: "OK",
			},
			// Real run where both qualityOk and verifyOk pass
			{
				cli: "svelka",
				caseId: "real-pass",
				ok: true,
				qualityOk: true,
				verifyOk: true,
				durationMs: 8500,
				model: "nvidia/nemotron-3.5-lightning-30b-a3b",
				inputTokens: 900,
				outputTokens: 150,
				answerPreview: "OK",
			},
		],
	});
	expect(rows.length).toBe(2);
	expect(rows.find((r) => r.task === "dry-legacy")).toBeUndefined();
	expect(rows.find((r) => r.task === "verify-failed")?.pass).toBe(false);
	expect(rows.find((r) => r.task === "real-pass")?.pass).toBe(true);
});
