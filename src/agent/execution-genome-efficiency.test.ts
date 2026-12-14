import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome } from "../evolution/store.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	boundedMutations,
	genomeFromEpisode,
	selectBestVerifiedEpisode,
	synthesizeGenomeGuidance,
} from "./execution-genome.ts";
import { taskFingerprint } from "./strategy-memory.ts";

interface EpisodeFixture {
	id: string;
	task: string;
	tools: readonly string[];
	errors?: readonly number[];
	tokens?: number;
	durationMs?: number;
	strategy?: EpisodeOutcome["strategy"];
	path?: string;
	outcome?: EpisodeOutcome["outcome"];
}

function episode(options: EpisodeFixture): EpisodeOutcome {
	const errors = new Set(options.errors ?? []);
	const total = options.tokens ?? 2_200;
	return {
		version: 1,
		episodeId: options.id,
		sessionId: "gen030",
		repository: { cwdDigest: "c", initialHead: null, attestation: "a" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: options.tools.map((name, index) => ({
			sequence: index + 1,
			name,
			inputHash: "i",
			resultHash: "r",
			isError: errors.has(index),
			durationMs: 10,
		})),
		workspace: { beforeHash: "before", afterHash: "after" },
		mutations: [{ path: options.path ?? "src/agent/execution-genome.ts", kind: "modified" }],
		checks: [{ name: "regression", status: "passed", required: true, durationMs: 5, category: "TEST" }],
		stopReason: "complete",
		taskFingerprint: taskFingerprint(options.task),
		strategy: options.strategy,
		durationMs: options.durationMs ?? 1_000,
		tokens: { input: total - 100, output: 100 },
		costUsd: 0,
		outcome: options.outcome ?? "VERIFIED",
		startedAt: "2026-11-21T00:00:00Z",
		finishedAt: "2026-11-21T00:00:01Z",
	};
}

describe("GEN-030 execution genome efficiency and transfer", () => {
	test("selects the cleanest run instead of the most recent 20x costlier thrash", () => {
		const task = "Optimize src/agent/execution-genome.ts execution";
		const clean = episode({
			id: "clean", task, tools: ["Bash", "Read", "Edit"],
			tokens: 2_200, durationMs: 800, strategy: "verify-first",
		});
		const moderate = episode({
			id: "moderate", task,
			tools: ["Read", "Grep", "Bash", "Edit", "Bash", "Edit", "Bash"],
			errors: [1], tokens: 9_000, durationMs: 4_000, strategy: "explore-first",
		});
		const bloated = episode({
			id: "bloated", task,
			tools: ["Glob", "Grep", "Read", "Edit", "Bash", "Read", "Grep", "Edit",
				"Bash", "Read", "Grep", "Edit", "Bash", "Edit", "Test", "Bash"],
			errors: [1, 4, 7, 10], tokens: 44_000, durationMs: 25_000, strategy: "explore-first",
		});
		expect(genomeFromEpisode(bloated).recoveryCount).toBe(4);
		let wins = 0;
		for (const runs of [
			[clean, moderate, bloated],
			[moderate, bloated, clean],
			[bloated, clean, moderate],
		]) {
			expect(selectBestVerifiedEpisode(runs)?.episodeId).toBe("clean");
			wins++;
		}
		expect(selectBestVerifiedEpisode([{ ...clean, outcome: "FAILED" }])).toBeNull();
		const home = mkdtempSync(join(tmpdir(), "gen030-efficiency-"));
		try {
			for (const item of [clean, moderate, bloated]) appendEpisodeOutcome({ home, episode: item });
			const guidance = synthesizeGenomeGuidance({ home, task });
			expect(guidance).toContain("strategy=verify-first");
			expect(guidance).toContain("recovery=0");
			expect(guidance).toContain("verified history only");
			expect(guidance).not.toContain("strategy=explore-first");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
		expect(wins).toBe(3);
		console.log(`GEN-030 execution genome: cleanest-run wins=${wins}/3 (100%); tokens=2200 vs 44000 (20x cheaper); recovery=0 vs 4`);
	});

	test("infers all three unlabeled strategies and correctly classifies Glob, LS and passed Bash", () => {
		const task = "Improve source gateway";
		const explore = episode({ id: "explore", task, tools: ["Glob", "Grep", "Read", "Read", "Edit"] });
		explore.toolTrace.reverse(); // The genome must sort before truncating or analyzing.
		const exploration = genomeFromEpisode(explore);
		expect(exploration.strategy).toBe("explore-first");
		expect(exploration.toolSequence).toEqual(["Glob", "Grep", "Read", "Read", "Edit"]);
		expect(exploration.toolKinds).toEqual(["explore", "mutate"]);
		expect(genomeFromEpisode(episode({ id: "ls", task, tools: ["LS", "Glob", "Edit"] })).toolKinds)
			.toEqual(["explore", "mutate"]);

		const verification = genomeFromEpisode(episode({ id: "verify", task, tools: ["Bash", "Read", "Edit"] }));
		expect(verification.strategy).toBe("verify-first");
		expect(verification.toolKinds).toEqual(["verify", "explore", "mutate"]);

		const minimal = genomeFromEpisode(episode({ id: "minimal", task, tools: ["Read", "Edit"] }));
		expect(minimal.strategy).toBe("minimal-change");
		expect(minimal.toolKinds).toEqual(["explore", "mutate"]);

		const withoutPassedCheck = episode({ id: "no-passed-check", task, tools: ["Bash", "Edit"] });
		withoutPassedCheck.checks[0]!.status = "inconclusive";
		expect(genomeFromEpisode(withoutPassedCheck).toolKinds).not.toContain("verify");
		console.log("GEN-030 execution genome: unlabeled strategy inference=3/3; Glob/LS explore=2/2; passed-Bash verify=1/1");
	});

	test("transfers paraphrased artifact-specific verified evidence without unrelated leakage", () => {
		const home = mkdtempSync(join(tmpdir(), "gen030-transfer-"));
		try {
			const authTask = "check auth gateway regression";
			appendEpisodeOutcome({ home, episode: episode({
				id: "auth", task: authTask, tools: ["Bash", "Read", "Edit"],
				strategy: "verify-first", path: "src/auth/gateway.ts",
			}) });
			appendEpisodeOutcome({ home, episode: episode({
				id: "billing", task: "repair billing invoice validation", tools: ["Glob", "Grep", "Edit"],
				strategy: "explore-first", path: "src/billing/invoice.ts",
			}) });
			appendEpisodeOutcome({ home, episode: episode({
				id: "failed-auth", task: authTask, tools: ["Read", "Edit"],
				strategy: "minimal-change", path: "src/auth/gateway.ts", outcome: "FAILED",
			}) });

			const paraphrases = [
				"Repair the regression inside src/auth/gateway.ts",
				"Investigate src/auth/gateway.ts access handling",
				"Check the validation flow in src/billing/invoice.ts",
			];
			let transferred = 0;
			for (const task of paraphrases) {
				const guidance = synthesizeGenomeGuidance({ home, task });
				expect(guidance).not.toBeNull();
				expect(guidance).toContain("verified history only");
				expect(guidance).toContain("Never auto-apply a mutation");
				expect(guidance).toContain("similarity-transferred");
				if (guidance) transferred++;
			}
			const exact = synthesizeGenomeGuidance({ home, task: authTask });
			expect(exact).toContain("for this task fingerprint");
			expect(exact).toContain("strategy=verify-first");
			expect(exact).not.toContain("similarity-transferred");

			const unrelated = [
				"Review src/notifications/email.ts batching",
				"Implement src/search/index.ts cache compression",
				"Change src/storage/blob.ts serialization",
			];
			let leaked = 0;
			for (const task of unrelated) {
				const guidance = synthesizeGenomeGuidance({ home, task });
				expect(guidance).toBeNull();
				if (guidance !== null) leaked++;
			}
			expect(transferred).toBe(3);
			expect(leaked).toBe(0);
			console.log(`GEN-030 execution genome: paraphrase transfer=${transferred}/3 (100%); unrelated leakage=${leaked}/3 (0%); exact priority=pass`);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("recommends parallel investigation only for 3+ explorations and prioritizes recovery fixes", () => {
		const task = "Improve agent efficiency";
		const edits = boundedMutations(genomeFromEpisode(episode({
			id: "edits", task, tools: ["Edit", "Test", "Edit", "Test"], strategy: "verify-first",
		})));
		expect(edits).not.toContainEqual({ kind: "swap-tools", value: "parallel-investigate" });

		const investigations = boundedMutations(genomeFromEpisode(episode({
			id: "investigations", task, tools: ["Read", "Grep", "Glob", "LS"],
		})));
		expect(investigations).toContainEqual({ kind: "swap-tools", value: "parallel-investigate" });

		const recoveryGenome = genomeFromEpisode(episode({
			id: "recovery", task, tools: ["Read", "Grep", "Glob", "Edit", "Bash", "Edit"],
			errors: [0, 2], strategy: "explore-first",
		}));
		expect(recoveryGenome.recoveryCount).toBe(2);
		const recoveryMutations = boundedMutations(recoveryGenome);
		expect(recoveryMutations).toContainEqual({ kind: "change-verification", value: "check-before-mutate" });
		for (const mutations of [edits, investigations, recoveryMutations]) {
			expect(mutations.length).toBeLessThanOrEqual(3);
			expect(new Set(mutations.map(({ kind, value }) => `${kind}=${value}`)).size)
				.toBe(mutations.length);
		}
		console.log("GEN-030 execution genome: bogus parallel hints=0/1; valid parallel hints=1/1; high-recovery fix=1/1; max mutations=3");
	});
});
