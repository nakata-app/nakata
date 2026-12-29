import { expect, test } from "bun:test";
import type { EpisodeOutcome } from "../evolution/types.ts";
import type { AgentLessonRecord } from "./auto-lesson.ts";
import { freshContextCritic, regressionGate } from "./regression-guard.ts";

function lesson(overrides: Partial<AgentLessonRecord> = {}): AgentLessonRecord {
	return {
		name: "verified-do-test",
		kind: "do",
		description: "verified workflow",
		body: "Use current evidence.",
		createdAt: "2026-01-01T00:00:00.000Z",
		lastUsedAt: "2026-01-01T00:00:00.000Z",
		useCount: 3,
		successCount: 3,
		failureCount: 0,
		recentUses: [{ success: true, at: "2026-01-01T00:00:00.000Z" }],
		provenance: {
			episodeId: "source",
			outcome: "VERIFIED",
			checks: ["verify"],
			failedTools: [],
		},
		tags: ["tool:Read", "check:verify"],
		verified: true,
		injectionCount: 1,
		lastInjectedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function episode(id: string, failed = false): EpisodeOutcome {
	return {
		version: 1,
		episodeId: id,
		sessionId: "session",
		repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [],
		workspace: { beforeHash: "a", afterHash: "a" },
		mutations: [],
		checks: [{
			name: "verify",
			status: failed ? "failed" : "passed",
			required: true,
			durationMs: 1,
		}],
		stopReason: "stop",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: failed ? "FAILED" : "VERIFIED",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
	};
}

test("regression gate never ACCEPTs an improvement without holdout evidence", () => {
	const result = regressionGate({
		lesson: lesson(),
		holdoutEpisodes: [],
		otherEpisodes: [],
	});
	expect(result.verdict).toBe("NEEDS_DATA");
	expect(result.reasons.join(" ")).toContain("validation is incomplete");
});

test("regression gate rejects no-holdout evidence when fresh context is overfitted", () => {
	const result = regressionGate({
		lesson: lesson({
			verified: false,
			useCount: 1,
			tags: ["tool:Read"],
		}),
		holdoutEpisodes: [],
		otherEpisodes: [],
	});
	expect(result.verdict).toBe("REJECT");
});

test("regression gate ACCEPTs only when holdout evidence passes", () => {
	const result = regressionGate({
		lesson: lesson(),
		holdoutEpisodes: [episode("holdout-pass")],
		otherEpisodes: [episode("other-pass")],
	});
	expect(result.verdict).toBe("ACCEPT");
	expect(result.holdout?.verdict).toBe("PASS");
});

test("regression gate rejects a failed required holdout check", () => {
	const result = regressionGate({
		lesson: lesson(),
		holdoutEpisodes: [episode("holdout-fail", true)],
		otherEpisodes: [],
	});
	expect(result.verdict).toBe("REJECT");
	expect(result.holdout?.verdict).toBe("FAIL");
});

// Only the tag-breadth signal differs between these lessons: useCount 3 keeps the
// single-episode provenance signal quiet and no other episodes are supplied.
test("fresh-context critic treats several tags from one prefix as narrow", () => {
	const narrow = freshContextCritic({ lesson: lesson({ tags: ["tool:Read", "tool:Edit"] }), otherEpisodes: [] });
	expect(narrow.overfitted).toBe(true);
	expect(narrow.reasons).toContain("Lesson has very few tags — may be overfitted");
	const broad = freshContextCritic({ lesson: lesson({ tags: ["tool:Read", "check:verify"] }), otherEpisodes: [] });
	expect(broad.overfitted).toBe(false);
});

test("regression gate rejects empty checks and inconclusive required holdout checks", () => {
	const emptyChecksEpisode: EpisodeOutcome = {
		...episode("holdout-empty", false),
		checks: [],
	};
	const emptyRes = regressionGate({
		lesson: lesson(),
		holdoutEpisodes: [emptyChecksEpisode],
		otherEpisodes: [],
	});
	expect(emptyRes.verdict).toBe("REJECT");
	expect(emptyRes.holdout?.verdict).toBe("FAIL");

	const inconclusiveEpisode: EpisodeOutcome = {
		...episode("holdout-inconclusive", false),
		checks: [{ name: "verify", status: "inconclusive", required: true, durationMs: 1 }],
	};
	const inconclusiveRes = regressionGate({
		lesson: lesson(),
		holdoutEpisodes: [inconclusiveEpisode],
		otherEpisodes: [],
	});
	expect(inconclusiveRes.verdict).toBe("REJECT");
	expect(inconclusiveRes.holdout?.verdict).toBe("FAIL");

	const inconclusiveCheckRes = regressionGate({
		lesson: lesson(),
		holdoutEpisodes: [episode("holdout-pass")],
		holdoutChecks: [{ name: "canary", status: "inconclusive", required: true, durationMs: 1 }],
		otherEpisodes: [],
	});
	expect(inconclusiveCheckRes.verdict).toBe("REJECT");
	expect(inconclusiveCheckRes.holdout?.verdict).toBe("FAIL");
});
