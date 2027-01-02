import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome, readEpisodeOutcomes } from "../evolution/store.ts";
import {
	recommendExecutionStrategy,
	selectStrategyEvidence,
	strategyPrompt,
	taskFingerprint,
} from "./strategy-memory.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";

function episode(home: string, task: string, strategy: "explore-first" | "verify-first" | "minimal-change", outcome: EpisodeOutcome["outcome"] = "VERIFIED") {
	appendEpisodeOutcome({ home, episode: {
		version: 1, episodeId: crypto.randomUUID(), sessionId: "test", repository: { cwdDigest: "c", initialHead: null, attestation: "a" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" }, toolTrace: [], workspace: { beforeHash: "b", afterHash: "a" }, mutations: [], checks: [], stopReason: "stop", durationMs: 1, tokens: { input: 1, output: 1 }, costUsd: 0, outcome, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), taskFingerprint: taskFingerprint(task), strategy,
	} });
}

describe("strategy memory", () => {
	test("recommends the majority strategy only from verified matching runs", () => {
		const home = mkdtempSync(join(tmpdir(), "strategy-memory-"));
		try {
			episode(home, "Fix authentication timeout", "verify-first");
			episode(home, "Fix authentication timeout", "verify-first");
			episode(home, "Fix authentication timeout", "explore-first");
			episode(home, "Fix unrelated parser", "minimal-change");
			episode(home, "Fix authentication timeout", "explore-first", "FAILED");
			const result = recommendExecutionStrategy({ home, task: "Fix authentication timeout" });
			expect(result?.strategy).toBe("verify-first");
			expect(result?.sampleSize).toBe(3);
		} finally { rmSync(home, { recursive: true, force: true }); }
	});

	test("does not invent a recommendation without matching verified evidence", () => {
		const home = mkdtempSync(join(tmpdir(), "strategy-memory-"));
		try {
			episode(home, "Fix authentication timeout", "verify-first", "FAILED");
			expect(recommendExecutionStrategy({ home, task: "Fix authentication timeout" })).toBeNull();
		} finally { rmSync(home, { recursive: true, force: true }); }
	});

	test("prompt marks strategy as advisory", () => {
		const prompt = strategyPrompt({ strategy: "explore-first", confidence: .75, sampleSize: 4, reason: "" });
		expect(prompt).toContain("advisory evidence");
		expect(prompt).toContain("Current repository state");
	});

	test("very long slashless task token does not backtrack (bounded time)", () => {
		const home = mkdtempSync(join(tmpdir(), "strategy-memory-"));
		try {
			episode(home, "Fix authentication timeout", "verify-first");
			const huge = `CURRENT_TASK ${"u".repeat(400_000)} src/agent/strategy-memory.ts`;
			const started = performance.now();
			const decision = recommendExecutionStrategy({ home, task: huge });
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(decision).toBeNull();
		} finally { rmSync(home, { recursive: true, force: true }); }
	});

	test("path artifacts from a huge message still transfer to a similar historical episode", () => {
		const home = mkdtempSync(join(tmpdir(), "strategy-memory-"));
		try {
			appendEpisodeOutcome({ home, episode: {
				version: 1, episodeId: crypto.randomUUID(), sessionId: "test", repository: { cwdDigest: "c", initialHead: null, attestation: "a" },
				hashes: { model: "m", prompt: "p", toolSchema: "t" }, toolTrace: [], workspace: { beforeHash: "b", afterHash: "a" },
				mutations: [{ path: "src/agent/strategy-memory.ts", kind: "modified" }], checks: [], stopReason: "stop", durationMs: 1,
				tokens: { input: 1, output: 1 }, costUsd: 0, outcome: "VERIFIED", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
				taskFingerprint: taskFingerprint("unrelated historical task"), strategy: "verify-first",
			} });
			const huge = `look at src/agent/strategy-memory.ts ${"x".repeat(400_000)}`;
			const started = performance.now();
			const decision = recommendExecutionStrategy({ home, task: huge });
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(decision?.strategy).toBe("verify-first");
			expect(decision?.reason).toContain("similarity-transferred");
		} finally { rmSync(home, { recursive: true, force: true }); }
	});

	test("repeated semantic transfer scans reuse cached episode artifacts with identical results", () => {
		const home = mkdtempSync(join(tmpdir(), "strategy-memory-"));
		try {
			const mutations = Array.from({ length: 2_000 }, (_, i) => ({
				path: `src/mod${i % 20}/file${i}.ts`,
				kind: "modified" as const,
			}));
			appendEpisodeOutcome({ home, episode: {
				version: 1, episodeId: crypto.randomUUID(), sessionId: "test", repository: { cwdDigest: "c", initialHead: null, attestation: "a" },
				hashes: { model: "m", prompt: "p", toolSchema: "t" }, toolTrace: [], workspace: { beforeHash: "b", afterHash: "a" },
				mutations, checks: [], stopReason: "stop", durationMs: 1,
				tokens: { input: 1, output: 1 }, costUsd: 0, outcome: "VERIFIED", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
				taskFingerprint: taskFingerprint("unrelated historical task"), strategy: "verify-first",
			} });
			const task = "inspect src/mod7/file7.ts and fix the timeout regression";
			const first = recommendExecutionStrategy({ home, task });
			expect(first?.strategy).toBe("verify-first");
			expect(first?.reason).toContain("similarity-transferred");
			// The store returns fresh EpisodeOutcome arrays per read (same objects),
			// and a turn scans the same verified set three times. A repeat scan over
			// the same objects must stay identical and avoid re-tokenizing episodes.
			const episodes = readEpisodeOutcomes({ home });
			selectStrategyEvidence(task, episodes);
			const t0 = performance.now();
			const warm = selectStrategyEvidence(task, episodes);
			const warmMs = performance.now() - t0;
			const reference = selectStrategyEvidence(task, readEpisodeOutcomes({ home }));
			expect(warm?.transferred).toBe(true);
			expect(warm?.similarity).toBe(reference?.similarity);
			expect(warm?.verified.length).toBe(reference?.verified.length);
			expect(warm?.matched.length).toBe(reference?.matched.length);
			expect(warmMs).toBeLessThan(500);
		} finally { rmSync(home, { recursive: true, force: true }); }
	});
});
