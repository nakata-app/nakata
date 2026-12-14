import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeEvolution } from "./controller.ts";
import { appendEvolutionRecord } from "./self-improvement.ts";
import type { EpisodeOutcome } from "./types.ts";

function failedEpisode(id: string): EpisodeOutcome {
	return {
		version: 1,
		episodeId: id,
		sessionId: "session",
		repository: { cwdDigest: "cwd", initialHead: null, attestation: "none" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [],
		workspace: { beforeHash: "a", afterHash: "a" },
		mutations: [],
		checks: [{
			name: "unit",
			checkId: "unit",
			status: "failed",
			required: true,
			durationMs: 1,
		}],
		stopReason: "tests failed",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "FAILED",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
	};
}

test("pre-proposal critic suppresses an equivalent previously rejected intervention", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-controller-"));
	const episodes = [failedEpisode("a"), failedEpisode("b")];
	const first = observeEvolution(episodes, "unit", home);
	expect(first.suggestions.length).toBeGreaterThan(0);
	const suggestion = first.suggestions[0]!;
	appendEvolutionRecord({
		id: "rejected-1",
		parent: "parent",
		trigger: suggestion.hypothesis.clusterKey,
		hypothesis: suggestion.hypothesis,
		proposal: suggestion.proposal,
		evidence: {
			regression: 1,
			complexityDelta: 0,
			generation: true,
			recognition: false,
			verification: true,
		},
		critic: { accepted: true, reasons: [] },
		decision: "reject",
	}, home);
	const second = observeEvolution(episodes, "unit", home);
	expect(second.suggestions.some(({ proposal }) => proposal.id === suggestion.proposal.id)).toBe(false);
	expect(second.relevantHistory).toHaveLength(1);
});


test("model/runtime changes do not let stale rejected experiments suppress new search", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-controller-binding-"));
	const episodes = [failedEpisode("a"), failedEpisode("b")];
	const first = observeEvolution(episodes, "unit", home);
	const suggestion = first.suggestions[0]!;
	appendEvolutionRecord({
		id: "old-binding-reject",
		parent: "parent",
		trigger: suggestion.hypothesis.clusterKey,
		hypothesis: suggestion.hypothesis,
		proposal: suggestion.proposal,
		evidence: {
			regression: 1,
			complexityDelta: 0,
			generation: true,
			recognition: false,
			verification: true,
		},
		critic: { accepted: true, reasons: [] },
		decision: "reject",
		lab: {
			campaignId: "campaign",
			attemptId: "attempt",
			candidateDigest: "candidate",
			modelConfigDigest: "old-model",
			runtimeDigest: "old-runtime",
			selectionVerdict: "REJECT",
			selectionReason: "old environment",
			taskCount: 10,
			wins: 0,
			losses: 1,
			meanGain: -0.1,
			pValue: 1,
			criticalPassed: true,
			complete: true,
			infrastructureOk: true,
			usageMicros: 10,
			changedPaths: ["src/x.ts"],
		},
	}, home);
	const current = observeEvolution(episodes, "unit", home, {
		modelConfigDigest: "new-model",
		runtimeDigest: "new-runtime",
	});
	expect(current.history).toHaveLength(0);
	expect(current.suggestions.some(({ proposal }) => proposal.id === suggestion.proposal.id)).toBe(true);
});
