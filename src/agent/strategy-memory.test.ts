import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome } from "../evolution/store.ts";
import { recommendExecutionStrategy, strategyPrompt, taskFingerprint } from "./strategy-memory.ts";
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
});
