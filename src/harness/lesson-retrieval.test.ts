import { describe, expect, test } from "bun:test";
import type { AgentLessonRecord } from "./auto-lesson.ts";
import {
	injectableLessons,
	normalizeTokens,
	scoreLesson,
	retrieveLessonsBySimilarity,
} from "./lesson-retrieval.ts";

function lesson(overrides: Partial<AgentLessonRecord> = {}): AgentLessonRecord {
	return {
		name: "verified-do-test",
		kind: "do",
		description: "use Grep before claiming a symbol exists",
		body: "Run Grep and verify.",
		createdAt: "2026-01-01",
		lastUsedAt: "2026-01-01",
		useCount: 4,
		successCount: 4,
		failureCount: 0,
		recentUses: [{ success: true, at: "2026-01-01" }],
		provenance: { episodeId: "e", outcome: "VERIFIED", checks: [], failedTools: [] },
		tags: ["tool:Grep"],
		verified: true,
		injectionCount: 0,
		lastInjectedAt: null,
		...overrides,
	};
}

describe("injectableLessons", () => {
	test("keeps only verified lessons with healthy recent outcomes", () => {
		const good = lesson({ name: "good" });
		const unverified = lesson({ name: "unverified", verified: false });
		const harmful = lesson({
			name: "harmful",
			recentUses: [
				{ success: false, at: "1" },
				{ success: false, at: "2" },
				{ success: true, at: "3" },
			],
		});
		expect(injectableLessons([good, unverified, harmful]).map((item) => item.name)).toEqual(["good"]);
	});

	test("does not mutate the source array", () => {
		const rows = [lesson({ name: "a" }), lesson({ name: "b", verified: false })];
		const before = JSON.stringify(rows);
		injectableLessons(rows);
		expect(JSON.stringify(rows)).toBe(before);
	});
});

describe("normalizeTokens & scoreLesson", () => {
	test("filters filler stopwords and retains code keywords", () => {
		const tokens = normalizeTokens("Please fix the stream parser error in the file");
		expect(tokens.has("stream")).toBe(true);
		expect(tokens.has("parser")).toBe(true);
		expect(tokens.has("error")).toBe(true);
		// Stopwords stripped
		expect(tokens.has("the")).toBe(false);
		expect(tokens.has("in")).toBe(false);
	});

	test("scores token overlap between query and lesson", () => {
		const l = lesson({
			name: "parser-unicode-lesson",
			description: "preserve Unicode surrogate pairs in stream parser",
			tags: ["tool:stream", "check:parser"],
		});
		const matchScore = scoreLesson("Unicode stream parser bug", l);
		const zeroScore = scoreLesson("unrelated database migration", l);
		expect(matchScore).toBeGreaterThan(0);
		expect(zeroScore).toBe(0);
	});
});

describe("retrieveLessonsBySimilarity", () => {
	test("ranks matching lessons and applies verified quality tie-breaking", () => {
		const verifiedGood = lesson({
			name: "b-verified-stream",
			description: "stream handling",
			tags: ["stream"],
			verified: true,
			successCount: 10,
		});
		const unverified = lesson({
			name: "a-unverified-stream",
			description: "stream handling",
			tags: ["stream"],
			verified: false,
			successCount: 1,
		});
		const unrelated = lesson({
			name: "c-unrelated",
			description: "network socket",
			tags: ["socket"],
		});

		const ranked = retrieveLessonsBySimilarity("stream handling", [unverified, verifiedGood, unrelated]);
		expect(ranked.length).toBe(2);
		// Verified lesson with higher successCount ranks first despite alphabetical name order
		expect(ranked[0]!.name).toBe("b-verified-stream");
		expect(ranked[1]!.name).toBe("a-unverified-stream");
	});

	test("blocks unverified/scoped trial lessons when LessonContext is omitted or mismatched", () => {
		const trialScoped = lesson({
			name: "trial-scoped-stream",
			verified: false,
			successCount: 0,
			description: "Use stream parser checks",
			body: "Run bun test stream",
			tags: ["stream", "parser"],
			applicability: {
				cwdDigest: "repo-alpha",
				toolSchemaDigest: "schema-alpha",
				requiredChecks: ["bun test stream"],
				supportingEpisodeIds: ["e1", "e2"],
				triggerTokens: ["stream", "parser"],
			},
		});
		// Omitted context -> rejected (never leaks unknown scope)
		expect(injectableLessons([trialScoped])).toEqual([]);
		// Partial context missing toolSchemaDigest -> rejected
		expect(injectableLessons([trialScoped], { cwdDigest: "repo-alpha" })).toEqual([]);
		// Wrong repo or schema -> rejected
		expect(injectableLessons([trialScoped], { cwdDigest: "repo-beta", toolSchemaDigest: "schema-alpha" })).toEqual([]);
		expect(injectableLessons([trialScoped], { cwdDigest: "repo-alpha", toolSchemaDigest: "schema-beta" })).toEqual([]);
		// Exact match -> permitted
		expect(injectableLessons([trialScoped], { cwdDigest: "repo-alpha", toolSchemaDigest: "schema-alpha" })).toHaveLength(1);
	});
});
