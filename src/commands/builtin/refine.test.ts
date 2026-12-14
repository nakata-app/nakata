import { describe, expect, test } from "bun:test";
import { compileRefineEvidence } from "./refine.ts";
import type { EpisodeOutcome } from "../../evolution/types.ts";

function episode(overrides: Partial<EpisodeOutcome>): EpisodeOutcome {
	return {
		version: 1,
		episodeId: "ep-test",
		sessionId: "sess",
		repository: { cwdDigest: "d", initialHead: null, attestation: "a" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [],
		workspace: { beforeHash: "b", afterHash: "a" },
		mutations: [],
		checks: [],
		stopReason: "done",
		durationMs: 100,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "INCONCLUSIVE",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
		...overrides,
	};
}

describe("compileRefineEvidence", () => {
	test("takes only the last N episodes", () => {
		const episodes = [
			episode({ episodeId: "ep-1", outcome: "VERIFIED" }),
			episode({ episodeId: "ep-2", outcome: "FAILED" }),
			episode({ episodeId: "ep-3", outcome: "BLOCKED" }),
		];
		const evidence = compileRefineEvidence(episodes, [], [], 2);
		expect(evidence.episodes.map((e) => e.episodeId)).toEqual(["ep-2", "ep-3"]);
	});

	test("summarizes mutations, checks, and error tools", () => {
		const episodes = [
			episode({
				episodeId: "ep-1",
				outcome: "VERIFIED",
				mutations: [
					{ path: "src/a.ts", kind: "modified", afterHash: "h" },
					{ path: "src/b.ts", kind: "added", afterHash: "h" },
				],
				checks: [
					{ name: "unit", status: "passed", required: true, durationMs: 1 },
					{ name: "lint", status: "failed", required: true, durationMs: 1 },
				],
				toolTrace: [
					{ sequence: 1, name: "Edit", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 },
					{ sequence: 2, name: "Bash", inputHash: "i", resultHash: "r", isError: true, durationMs: 1 },
				],
			}),
		];
		const evidence = compileRefineEvidence(episodes, [], [], 10);
		expect(evidence.episodes[0]!.mutations).toEqual(["modified:src/a.ts", "added:src/b.ts"]);
		expect(evidence.episodes[0]!.passedChecks).toEqual(["unit"]);
		expect(evidence.episodes[0]!.failedChecks).toEqual(["lint"]);
		expect(evidence.episodes[0]!.errorTools).toEqual(["Bash"]);
	});

	test("handles an empty store gracefully", () => {
		const evidence = compileRefineEvidence([], [], [], 10);
		expect(evidence.episodes).toEqual([]);
		expect(evidence.lessons).toEqual([]);
		expect(evidence.skills).toEqual([]);
	});
});
