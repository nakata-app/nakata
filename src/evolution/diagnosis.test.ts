import { expect, test } from "bun:test";
import { diagnoseEpisode, diagnosticProbability } from "./diagnosis.ts";
import type { EpisodeOutcome } from "./types.ts";

function episode(overrides: Partial<EpisodeOutcome> = {}): EpisodeOutcome {
	return {
		version: 1,
		episodeId: "ep-1",
		sessionId: "session",
		repository: { cwdDigest: "cwd", initialHead: null, attestation: "none" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [],
		workspace: { beforeHash: "a", afterHash: "a" },
		mutations: [],
		checks: [],
		stopReason: "failed",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "FAILED",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
		...overrides,
	};
}

test("failed required checks diagnose verification rather than hiding under generation", () => {
	const result = diagnoseEpisode(episode({
		stopReason: "regression check failed",
		checks: [{ name: "unit", checkId: "unit", status: "failed", required: true, durationMs: 1 }],
	}));
	expect(result.primary).toBe("verification");
	expect(diagnosticProbability(result, "verification")).toBeGreaterThan(diagnosticProbability(result, "generation"));
	expect(result.directEvidence).toContain("check unit failed");
});

test("visual artifact failures preserve perception and artifact alternatives", () => {
	const result = diagnoseEpisode(episode({
		stopReason: "visual figure render lost editable connector structure",
	}));
	expect(result.probabilities.some((row) => row.kind === "perception")).toBe(true);
	expect(result.probabilities.some((row) => row.kind === "artifact")).toBe(true);
	expect(result.confidence).toBeGreaterThan(0);
});

test("repeated identical tools surface efficiency as a causal candidate", () => {
	const toolTrace = Array.from({ length: 6 }, (_, index) => ({
		sequence: index + 1,
		toolCallId: String(index),
		name: "Read",
		inputHash: "same",
		resultHash: "out",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:00.100Z",
		durationMs: 100,
		isError: false,
	}));
	const result = diagnoseEpisode(episode({ toolTrace, stopReason: "slow repeated work" }));
	expect(diagnosticProbability(result, "efficiency")).toBeGreaterThan(0.3);
});
