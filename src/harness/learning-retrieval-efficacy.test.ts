import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { createAgentSkill, listAgentSkills, skillLearningPaths } from "../skills/store.ts";
import {
	createAgentLesson, lessonLearningPaths, listAgentLessons,
	type AgentLessonRecord,
} from "./auto-lesson.ts";
import {
	applyLearningOutcome, prepareLearningExecution, recordLearningExposure,
} from "./learning-runtime.ts";
import {
	identifierTokens, normalizeTokens, retrieveLessonsBySimilarity, scoreLesson,
} from "./lesson-retrieval.ts";

function withHome(run: (home: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), "gen023-efficacy-"));
	try {
		run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

function lesson(name: string, description: string): AgentLessonRecord {
	return {
		name, description, kind: "do", body: "Inspect regression verification",
		createdAt: "2026-01-01", lastUsedAt: "2026-01-01", useCount: 0,
		successCount: 0, failureCount: 0, recentUses: [],
		provenance: { episodeId: "benchmark", outcome: "VERIFIED", checks: ["bun test"], failedTools: [] },
		tags: [], verified: true, injectionCount: 0, lastInjectedAt: null,
	};
}

function skill(home: string, name: string, identifier: string, body?: string): void {
	createAgentSkill({
		home, name, description: identifier,
		body: body ?? ("Check: bun test src/cases/" + identifier + ".test.ts"),
		provenance: {
			episodeId: "proof-" + name, outcome: "VERIFIED",
			checks: ["bun test src/cases/" + identifier + ".test.ts"],
			mutations: ["src/cases/" + identifier + ".ts"],
		},
	});
}

function updateStats(home: string, kind: "lesson" | "skill", name: string, successes: number, failures: number): void {
	const dir = kind === "skill" ? skillLearningPaths(home).records : lessonLearningPaths(home).records;
	const path = join(dir, name + ".json");
	const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	const outcomes = [
		...Array.from({ length: successes }, () => ({ success: true, at: "2026-01-01" })),
		...Array.from({ length: failures }, () => ({ success: false, at: "2026-01-01" })),
	].slice(-10);
	writeFileSync(path, JSON.stringify({
		...record, useCount: successes + failures, successCount: successes,
		failureCount: failures,
		...(kind === "lesson" ? { verified: true, recentUses: outcomes } : {}),
	}, null, 2) + "\n");
}

function persistLesson(home: string, name: string, identifier: string): void {
	createAgentLesson({
		home, name, kind: "do", description: identifier,
		body: "Check: bun test src/cases/" + identifier + ".test.ts",
		provenance: { episodeId: "proof-" + name, outcome: "VERIFIED", checks: ["bun test"], failedTools: [] },
	});
	updateStats(home, "lesson", name, 0, 0);
}

function episode(id: string, passed: boolean, mutationPath: string, checkName: string): EpisodeOutcome {
	return {
		version: 1, episodeId: id, sessionId: "gen023",
		repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
		hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
		toolTrace: [], workspace: { beforeHash: "before", afterHash: "after" },
		mutations: [{ path: mutationPath, kind: "modified" }],
		checks: [{ name: checkName, status: passed ? "passed" : "failed", required: true, durationMs: 1 }],
		stopReason: passed ? "verified" : "regression failed",
		durationMs: 1, tokens: { input: 1, output: 1 }, costUsd: 0,
		outcome: passed ? "VERIFIED" : "FAILED",
		startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z",
	};
}

describe("GEN-023 measurable learning retrieval efficacy", () => {
	test("compound/camel/Pascal/acronym/snake/kebab and Turkish queries attain Recall@1 in both paths", () => {
		const cases = [
			{ query: "worker evidence", identifier: "parseWorkerEvidence" },
			{ query: "swarm queue", identifier: "SwarmQueue" },
			{ query: "golden lift", identifier: "golden_learned_lift" },
			{ query: "auth gateway", identifier: "auth_gateway" },
			{ query: "xml http parser", identifier: "XMLHttpParser" },
			{ query: "bağlantı zaman aşımı şifreleme hatası", identifier: "baglantiZamanAsimiSifrelemeHatasi" },
			{ query: "retry backoff", identifier: "retryBackoff" },
			{ query: "billing webhook", identifier: "billing-webhook" },
			{ query: "session digest", identifier: "session_digest" },
		];
		const atoms = identifierTokens("XMLHttpParser parseWorkerEvidence golden_learned_lift", 3);
		for (const word of ["xml", "http", "parser", "parse", "worker", "evidence", "golden", "lift", "xmlhttpparser", "parseworkerevidence"]) {
			expect(atoms.has(word)).toBe(true);
		}
		expect(normalizeTokens("Bağlantı şifreleme İSTEK").has("baglanti")).toBe(true);
		expect(normalizeTokens("Bağlantı şifreleme İSTEK").has("sifreleme")).toBe(true);
		expect(normalizeTokens("Bağlantı şifreleme İSTEK").has("istek")).toBe(true);
		withHome((home) => {
			const rows = cases.map(({ identifier }, i) => {
				const name = "case-" + String(i).padStart(2, "0");
				skill(home, name, identifier);
				return lesson(name, identifier);
			});
			let similarityHits = 0;
			let runtimeHits = 0;
			for (const [i, c] of cases.entries()) {
				const expected = "case-" + String(i).padStart(2, "0");
				const similarity = retrieveLessonsBySimilarity(c.query, rows, 1);
				const receipt = prepareLearningExecution({ home, cwd: home, task: c.query, limit: 1 });
				if (similarity[0]?.name === expected) similarityHits++;
				if (receipt.selected[0]?.name === expected) runtimeHits++;
				expect(similarity[0]?.name).toBe(expected);
				expect(receipt.selected[0]?.name).toBe(expected);
			}
			expect(similarityHits).toBe(cases.length);
			expect(runtimeHits).toBe(cases.length);
			console.log("GEN-023 learning efficacy: identifier Recall@1 similarity=" + similarityHits + "/" + cases.length + " runtime=" + runtimeHits + "/" + cases.length);
		});
	});

	test("coverage-aware scoring selects 20+ token rich lessons over single-term decoys", () => {
		const queries = [
			["serializer", "unicode", "stream"], ["worker", "heartbeat", "lease"],
			["gateway", "authorization", "cookie"], ["vector", "recall", "rerank"],
			["snapshot", "mutation", "checksum"], ["timeout", "retry", "backoff"],
		];
		const filler = "instrumented durable contextual replay sparse deterministic observability lineage"
			+ " telemetry tracing historical benchmark invariant scheduler production ingestion indexing"
			+ " archival validation durable pipeline consolidation ordering instrumentation experiment";
		let wins = 0;
		for (const [i, words] of queries.entries()) {
			const query = words.join(" ");
			const rich = lesson("z-rich-" + i, query + " " + filler);
			const shallow = lesson("a-decoy-" + i, words[0] + " quick basic note");
			expect(normalizeTokens(rich.description).size).toBeGreaterThanOrEqual(20);
			const richScore = scoreLesson(query, rich);
			const shallowScore = scoreLesson(query, shallow);
			const unrelatedScore = scoreLesson("completely unrelated zebra elephant", rich);
			expect(richScore).toBeGreaterThan(shallowScore);
			expect(richScore).toBeGreaterThanOrEqual(0);
			expect(richScore).toBeLessThanOrEqual(1);
			expect(shallowScore).toBeGreaterThanOrEqual(0);
			expect(shallowScore).toBeLessThanOrEqual(1);
			expect(unrelatedScore).toBe(0);
			if (retrieveLessonsBySimilarity(query, [shallow, rich], 1)[0]?.name === rich.name) wins++;
		}
		expect(wins).toBe(queries.length);
		console.log("GEN-023 learning efficacy: rich-coverage Top1=" + wins + "/" + queries.length + " scoreRange=[0,1] zeroOverlap=0");
	});

	test("empirical 8/8 lessons and skills beat 0/0 and 3/5, with zero unrelated leakage", () => {
		let wins = 0;
		for (const kind of ["skill", "lesson"] as const) {
			withHome((home) => {
				for (const name of ["a-untested-", "b-flaky-", "z-proven-"]) {
					const full = name + kind;
					if (kind === "skill") skill(home, full, "authGatewayQuality");
					else persistLesson(home, full, "authGatewayQuality");
				}
				const unrelated = "u-unrelated-" + kind;
				if (kind === "skill") skill(home, unrelated, "unrelatedPhotometry", "bun test src/photometry.ts");
				else persistLesson(home, unrelated, "unrelatedPhotometry");
				updateStats(home, kind, "z-proven-" + kind, 8, 0);
				updateStats(home, kind, "b-flaky-" + kind, 3, 2);
				updateStats(home, kind, unrelated, 50, 0);
				const receipt = prepareLearningExecution({
					home, cwd: home, task: "auth gateway quality", limit: 6, maxChars: 3000,
				});
				if (receipt.selected[0]?.name === "z-proven-" + kind) wins++;
				expect(receipt.selected[0]?.name).toBe("z-proven-" + kind);
				expect(receipt.selected.some((item) => item.name === unrelated)).toBe(false);
				expect(receipt.selected.some((item) => item.name === "b-flaky-" + kind)).toBe(true);
				expect(receipt.selected.some((item) => item.name === "a-untested-" + kind)).toBe(true);
			});
		}
		expect(wins).toBe(2);
		console.log("GEN-023 learning efficacy: empirical-quality Top1=" + wins + "/2 unrelated selection=0/2");
	});

	test("cross-style episode mutations/checks attribute successful and failed skill and lesson uses", () => {
		withHome((home) => {
			skill(home, "worker-evidence-skill", "parseWorkerEvidence");
			persistLesson(home, "auth-recovery-lesson", "authGatewayRecovery");
			let attributed = 0;
			for (const [source, name, task, mutation, check] of [
				["skill", "worker-evidence-skill", "worker evidence", "src/parse_worker_evidence.ts", "workerEvidenceRegression"],
				["lesson", "auth-recovery-lesson", "auth gateway recovery", "src/auth-gateway-recovery.ts", "authGatewayRecoveryCheck"],
			] as const) {
				for (const passed of [true, false]) {
					const receipt = prepareLearningExecution({
						home, cwd: home, task, executionId: name + "-" + passed, limit: 1,
					});
					expect(receipt.selected[0]?.name).toBe(name);
					expect(receipt.selected[0]?.source).toBe(source);
					recordLearningExposure({ home, receipt });
					const result = applyLearningOutcome({
						home, receipt, episode: episode(name + "-" + passed, passed, mutation, check),
					});
					expect(result.scored).toContain(name);
					attributed++;
				}
				const record = (source === "skill" ? listAgentSkills(home) : listAgentLessons(home)).find((row) => row.name === name);
				expect(record).toMatchObject({ useCount: 2, successCount: 1, failureCount: 1 });
			}
			expect(attributed).toBe(4);
			console.log("GEN-023 learning efficacy: cross-style attribution=" + attributed + "/4 success/failure increments=4/4");
		});
	});

	test("340-char snippet retains actionable command/path, excludes secrets and rejects filler queries", () => {
		withHome((home) => {
			const secret = "sk-" + "A".repeat(32);
			const generated = createAgentSkill({
				home, name: "snippet-evidence", description: "parseWorkerEvidence",
				body: "Placeholder",
				provenance: { episodeId: "snippet-proof", outcome: "VERIFIED", checks: ["worker evidence"], mutations: ["src/harness/parseWorkerEvidence.ts"] },
			});
			const filler = "This section discusses hypothetical planning and generic background without concrete actions. ".repeat(8);
			writeFileSync(generated.path, [
				"---", "name: snippet-evidence", "---",
				filler, "", "A lengthy note: " + filler, "",
				"Check: bun test src/harness/parseWorkerEvidence.test.ts", "",
				"Path: src/harness/parseWorkerEvidence.ts", "",
				"Worker evidence authorization token: " + secret,
			].join("\n"));
			const receipt = prepareLearningExecution({
				home, cwd: home, task: "worker evidence", maxChars: 340, limit: 1,
			});
			expect(receipt.selected.map((s) => s.name)).toEqual(["snippet-evidence"]);
			expect(receipt.promptSection.length).toBeLessThanOrEqual(340);
			expect(receipt.promptSection).toContain("bun test src/harness/parseWorkerEvidence.test.ts");
			expect(receipt.promptSection).toContain("src/harness/parseWorkerEvidence.ts");
			expect(receipt.promptSection).not.toContain(secret);
			expect(receipt.promptSection).not.toMatch(/parseWorkerEviden$/);
			const expanded = prepareLearningExecution({ home, cwd: home, task: "worker evidence", maxChars: 1200 });
			expect(expanded.promptSection).not.toContain(secret);
			expect(expanded.promptSection).toContain("[redacted: secret]");
			const greeting = prepareLearningExecution({ home, cwd: home, task: 'Sadece "merhaba" yaz.' });
			expect(greeting.selected).toEqual([]);
			console.log("GEN-023 learning efficacy: snippetChars=" + receipt.promptSection.length + "/340 command=1 path=1 secretLeak=0 greetingSelections=0");
		});
	});
});
