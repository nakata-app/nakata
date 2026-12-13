import { describe, expect, test } from "bun:test";
import { boundedMutations, genomeFromEpisode, genomeSummary, recombineGenomes, synthesizeGenomeGuidance } from "./execution-genome.ts";
import { appendEpisodeOutcome } from "../evolution/store.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskFingerprint } from "./strategy-memory.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";

function episode(strategy: EpisodeOutcome["strategy"] = "explore-first"): EpisodeOutcome {
	return {
		version: 1, episodeId: "e", sessionId: "s",
		repository: { cwdDigest: "c", initialHead: null, attestation: "a" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [
			{ sequence: 1, name: "read_file", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 },
			{ sequence: 2, name: "edit_file", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 },
		],
		workspace: { beforeHash: "b", afterHash: "a" }, mutations: [{ path: "x", kind: "modified" }],
		checks: [{ name: "test", status: "passed", required: true, durationMs: 1, category: "TEST" }],
		stopReason: "done", taskFingerprint: "same", strategy, durationMs: 1, tokens: { input: 1, output: 1 }, costUsd: 0,
		outcome: "VERIFIED", startedAt: "now", finishedAt: "now",
	};
}

describe("execution genome", () => {
	test("extracts bounded execution structure", () => {
		const genome = genomeFromEpisode(episode());
		expect(genome.toolKinds).toEqual(["explore", "mutate"]);
		expect(genome.verificationCategories).toEqual(["TEST"]);
		expect(genomeSummary(genome)).toContain("strategy=explore-first");
	});
	test("recombines only compatible task genomes", () => {
		const a = genomeFromEpisode(episode());
		const b = { ...genomeFromEpisode(episode("verify-first")), taskFingerprint: "same" };
		expect(recombineGenomes(a, b).toolKinds).toContain("mutate");
		expect(() => recombineGenomes(a, { ...b, taskFingerprint: "other" })).toThrow();
	});
	test("mutation candidates remain bounded", () => {
		const mutations = boundedMutations(genomeFromEpisode(episode()));
		expect(mutations.length).toBeLessThanOrEqual(3);
	});
	test("runtime guidance uses only verified matching episodes", () => {
		const home = mkdtempSync(join(tmpdir(), "execution-genome-"));
		try {
			const item = { ...episode(), taskFingerprint: taskFingerprint("task") };
			appendEpisodeOutcome({ home, episode: item });
			expect(synthesizeGenomeGuidance({ home, task: "unrelated task" })).toBeNull();
			const guidance = synthesizeGenomeGuidance({ home, task: "task" });
			expect(guidance).toContain("verified history only");
			expect(guidance).toContain("Never auto-apply a mutation");
		} finally { rmSync(home, { recursive: true, force: true }); }
	});

});
