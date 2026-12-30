import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { createAgentSkill, createSkillFromVerifiedEpisode, listAgentSkills } from "../skills/store.ts";
import { autoHarnessEpisode, listAgentLessons } from "./auto-lesson.ts";
import {
	applyLearningOutcome,
	prepareLearningExecution,
	recordLearningExposure,
} from "./learning-runtime.ts";
import {
	generateGuardrails,
	recordFailure,
	recordGuardrailEvidence,
} from "./failure-memory.ts";

function episode(options: {
	id: string;
	outcome: EpisodeOutcome["outcome"];
	path: string;
	check?: "passed" | "failed";
}): EpisodeOutcome {
	return {
		version: 1,
		episodeId: options.id,
		sessionId: "session",
		repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
		hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
		toolTrace: [],
		workspace: { beforeHash: "before", afterHash: "after" },
		mutations: [{ path: options.path, kind: "modified" }],
		checks: options.check
			? [{ name: crlfCheck(options.path), status: options.check, required: true, durationMs: 1 }]
			: [],
		stopReason: options.outcome === "FAILED" ? "test failed" : "stop",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: options.outcome,
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
	};
}

function crlfCheck(path: string): string {
	return path.includes("billing") ? "billing regression" : "auth gateway regression";
}

function learnedSkill(home: string, name: string, path: string, check: string): void {
	createAgentSkill({
		home,
		name,
		description: "A verified workflow learned from a successful coding episode",
		body: [
			"Use this verified order as a starting point.",
			`Files changed: ${path} (modified).`,
			`Required checks that passed: ${check}.`,
		].join("\n\n"),
		provenance: {
			episodeId: `old-${name}`,
			outcome: "VERIFIED",
			checks: [check],
			mutations: [path],
		},
	});
}

describe("query-scoped learning runtime", () => {
	test("does not retrieve repository-only matches for an unrelated task", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-"));
		try {
			learnedSkill(
				home,
				"verified-workflow-project",
				"<workspace>/src/svelka-work/runtime.ts",
				"runtime regression",
			);
			const receipt = prepareLearningExecution({
				home,
				cwd: "/repo/svelka-work",
				task: "selam",
				executionId: "execution-chat",
			});
			expect(receipt.selected).toEqual([]);
			expect(receipt.promptSection).toBe("");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("request filler words never match a lesson on their own", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-"));
		try {
			createAgentSkill({
				home,
				name: "verified-workflow-shot",
				description: "Verified evidence for: ComputerUse screenshot",
				body: "Task context: ComputerUse aracini action=screenshot ile cagir, sonra sadece donen dosya yolunu yaz.",
				provenance: { episodeId: "old-shot", outcome: "VERIFIED", checks: ["shot"], mutations: ["<workspace>/a.ts"] },
			});
			const receipt = prepareLearningExecution({ home, cwd: "/repo", task: 'Sadece "merhaba" yaz.', executionId: "execution-hello" });
			expect(receipt.selected).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("matches uppercase code identifiers without Turkish dotless-i drift", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-"));
		try {
			learnedSkill(home, "verified-workflow-api", "<workspace>/src/api/client.ts", "contract");
			const receipt = prepareLearningExecution({
				home,
				cwd: "/repo",
				task: "Repair API",
				executionId: "execution-api",
			});
			expect(receipt.selected.map((item) => item.name)).toEqual([
				"verified-workflow-api",
			]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("retrieves the actual body of a relevant legacy skill within one prompt budget", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-"));
		try {
			learnedSkill(home, "verified-workflow-auth", "<workspace>/src/auth/gateway.ts", "auth gateway regression");
			learnedSkill(home, "verified-workflow-billing", "<workspace>/src/billing/invoice.ts", "billing regression");

			const receipt = prepareLearningExecution({
				home,
				cwd: "/repo",
				task: "Fix the auth gateway regression",
				executionId: "execution-auth",
				maxChars: 500,
			});

			expect(receipt.selected.map((item) => item.name)).toEqual([
				"verified-workflow-auth",
			]);
			expect(receipt.promptSection).toContain("src/auth/gateway.ts");
			expect(receipt.promptSection).not.toContain("src/billing/invoice.ts");
			expect(receipt.promptSection.length).toBeLessThanOrEqual(500);
			expect(Object.isFrozen(receipt)).toBe(true);
			expect(Object.isFrozen(receipt.selected)).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("exposure is distinct from outcome and concurrent receipts cannot cross-score", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-"));
		try {
			learnedSkill(home, "verified-workflow-auth", "<workspace>/src/auth/gateway.ts", "auth gateway regression");
			learnedSkill(home, "verified-workflow-billing", "<workspace>/src/billing/invoice.ts", "billing regression");
			const auth = prepareLearningExecution({
				home,
				cwd: "/repo",
				task: "Fix auth gateway regression",
				executionId: "execution-auth",
			});
			const billing = prepareLearningExecution({
				home,
				cwd: "/repo",
				task: "Fix billing regression",
				executionId: "execution-billing",
			});

			recordLearningExposure({ home, receipt: auth });
			recordLearningExposure({ home, receipt: billing });
			let records = listAgentSkills(home);
			expect(records.every((record) => record.useCount === 0)).toBe(true);
			expect(records.every((record) => record.successCount === 0)).toBe(true);
			expect(records.every((record) => record.injectionCount === 1)).toBe(true);

			applyLearningOutcome({
				home,
				receipt: auth,
				episode: episode({ id: "auth-result", outcome: "VERIFIED", path: "<workspace>/src/auth/gateway.ts", check: "passed" }),
			});
			applyLearningOutcome({
				home,
				receipt: billing,
				episode: episode({ id: "billing-result", outcome: "FAILED", path: "<workspace>/src/billing/invoice.ts", check: "failed" }),
			});

			records = listAgentSkills(home);
			const authRecord = records.find((record) => record.name === "verified-workflow-auth")!;
			const billingRecord = records.find((record) => record.name === "verified-workflow-billing")!;
			expect(authRecord).toMatchObject({ useCount: 1, successCount: 1, failureCount: 0 });
			expect(billingRecord).toMatchObject({ useCount: 1, successCount: 0, failureCount: 1 });
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a natural VERIFIED label without a passed check is left unassessed", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-"));
		try {
			learnedSkill(home, "verified-workflow-auth", "<workspace>/src/auth/gateway.ts", "auth gateway regression");
			const receipt = prepareLearningExecution({
				home,
				cwd: "/repo",
				task: "Fix auth gateway regression",
				executionId: "execution-auth",
			});
			recordLearningExposure({ home, receipt });
			const result = applyLearningOutcome({
				home,
				receipt,
				episode: episode({ id: "unassessed", outcome: "VERIFIED", path: "<workspace>/src/auth/gateway.ts" }),
			});

			expect(result.scored).toEqual([]);
			expect(listAgentSkills(home)[0]).toMatchObject({
				useCount: 0,
				successCount: 0,
				failureCount: 0,
				injectionCount: 1,
			});
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

	test("reinforced mode waits for a second verified episode before injecting a skill", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-"));
		const previous = process.env.SVELKA_SKILL_EVIDENCE_MODE;
		try {
			process.env.SVELKA_SKILL_EVIDENCE_MODE = "reinforced";
			const taskContext = "Repair auth gateway regression";
			createSkillFromVerifiedEpisode({
				home,
				taskContext,
				episode: episode({
					id: "reinforce-1",
					outcome: "VERIFIED",
					path: "<workspace>/src/auth-gateway.ts",
					check: "passed",
				}),
			});
			const first = prepareLearningExecution({
				home,
				cwd: home,
				task: taskContext,
			});
			expect(first.selected.filter((item) => item.source === "skill")).toHaveLength(0);
			createSkillFromVerifiedEpisode({
				home,
				taskContext,
				episode: episode({
					id: "reinforce-2",
					outcome: "VERIFIED",
					path: "<workspace>/src/auth-gateway.ts",
					check: "passed",
				}),
			});
			const second = prepareLearningExecution({
				home,
				cwd: home,
				task: taskContext,
			});
			expect(second.selected.some((item) => item.source === "skill")).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.SVELKA_SKILL_EVIDENCE_MODE;
			else process.env.SVELKA_SKILL_EVIDENCE_MODE = previous;
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("retrieves active verified failure guardrails as anti-pattern guidance", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-guardrail-"));
		try {
			for (const id of ["p-1", "p-2", "p-3"]) {
				recordFailure({
					home,
					episode: episode({ id, outcome: "FAILED", path: "src/billing-gateway.ts", check: "failed" }),
				});
			}
			const [guardrail] = generateGuardrails(home);
			expect(guardrail).toBeDefined();
			recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "ev-1" });
			recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "ev-2" });
			recordGuardrailEvidence({ home, guardrailId: guardrail!.id, episodeId: "ev-3" });

			const receipt = prepareLearningExecution({
				home,
				cwd: home,
				task: "adjust approach for failure",
			});
			const guardrailItem = receipt.selected.find((item) => item.source === "guardrail");
			expect(guardrailItem).toBeDefined();
			expect(receipt.promptSection).toContain("[ANTI-PATTERN]");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("PR2: two independent verified episodes unlock scoped trial, then verification, while blocking replay and cross-repo/schema drift", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-runtime-pr2-"));
		const repoA = join(home, "repo-a");
		const repoB = join(home, "repo-b");
		const cwdDigestA = createHash("sha256").update(resolve(repoA)).digest("hex");
		const cwdDigestB = createHash("sha256").update(resolve(repoB)).digest("hex");
		const schemaA = "schema-alpha";
		const schemaB = "schema-beta";
		const longTask = `Repair parseRetryAfterMs retry loop when upstream returns stale backoff headers across ${"module ".repeat(35)}gateway`;
		const makeScopedEpisode = (id: string, outcome: EpisodeOutcome["outcome"], cwdDigest: string, schema: string): EpisodeOutcome => ({
			version: 1,
			episodeId: id,
			sessionId: "sess",
			repository: { cwdDigest, initialHead: "head", attestation: "git:head" },
			hashes: { model: "model", prompt: "prompt", toolSchema: schema },
			toolTrace: [{ sequence: 1, name: "Edit", inputHash: "i", resultHash: "r", isError: outcome !== "VERIFIED", durationMs: 1 }],
			workspace: { beforeHash: "a", afterHash: outcome === "VERIFIED" ? "b" : "a" },
			mutations: outcome === "VERIFIED" ? [{ path: "src/retry/parseRetryAfterMs.ts", kind: "modified" }] : [],
			checks: [{ name: "bun test src/retry", status: outcome === "VERIFIED" ? "passed" : "failed", required: true, durationMs: 1 }],
			stopReason: outcome === "VERIFIED" ? "stop" : "tool failed",
			durationMs: 1,
			tokens: { input: 1, output: 1 },
			costUsd: 0,
			startedAt: "2026-12-30T00:00:00Z",
			finishedAt: "2026-12-30T00:00:01Z",
			outcome,
		});
		try {
			// 1st VERIFIED episode + duplicate replay: must stay at supportingEpisodeIds.length === 1 (not trial-admitted)
			autoHarnessEpisode({ home, taskContext: longTask, episode: makeScopedEpisode("ep-1", "VERIFIED", cwdDigestA, schemaA) });
			autoHarnessEpisode({ home, taskContext: longTask, episode: makeScopedEpisode("ep-1", "VERIFIED", cwdDigestA, schemaA) });
			let lessons = listAgentLessons(home);
			expect(lessons).toHaveLength(1);
			expect(lessons[0]!.verified).toBe(false);
			expect(lessons[0]!.applicability?.supportingEpisodeIds).toEqual(["ep-1"]);
			const beforeSecond = prepareLearningExecution({ home, cwd: repoA, task: "Repair parseRetryAfterMs backoff", toolSchemaDigest: schemaA });
			expect(beforeSecond.selected.filter((s) => s.source === "lesson")).toHaveLength(0);

			// 2nd independent VERIFIED episode unlocks scoped trial in matching repo + schema
			autoHarnessEpisode({ home, taskContext: longTask, episode: makeScopedEpisode("ep-2", "VERIFIED", cwdDigestA, schemaA) });
			lessons = listAgentLessons(home);
			expect(lessons[0]!.applicability?.supportingEpisodeIds).toEqual(["ep-1", "ep-2"]);

			// Wrong repo or wrong schema MUST stay blocked
			expect(prepareLearningExecution({ home, cwd: repoB, task: "Repair parseRetryAfterMs backoff", toolSchemaDigest: schemaA }).selected.filter((s) => s.source === "lesson")).toHaveLength(0);
			expect(prepareLearningExecution({ home, cwd: repoA, task: "Repair parseRetryAfterMs backoff", toolSchemaDigest: schemaB }).selected.filter((s) => s.source === "lesson")).toHaveLength(0);

			// Same repo + same schema admits the trial lesson AND preserves Preconditions in truncated snippet
			const trialReceipt = prepareLearningExecution({ home, cwd: repoA, task: "Repair parseRetryAfterMs backoff", toolSchemaDigest: schemaA });
			const pickedLesson = trialReceipt.selected.find((s) => s.source === "lesson");
			expect(pickedLesson).toBeDefined();
			expect(trialReceipt.promptSection).toContain("Preconditions:");
			expect(trialReceipt.promptSection).toContain("bun test src/retry");

			// Completing trial VERIFIED closes the loop -> verified flips true
			const outcomeRes = applyLearningOutcome({ home, receipt: trialReceipt, episode: makeScopedEpisode("ep-3", "VERIFIED", cwdDigestA, schemaA) });
			expect(outcomeRes.scored).toContain(pickedLesson!.name);
			lessons = listAgentLessons(home);
			expect(lessons[0]!.verified).toBe(true);
			expect(lessons[0]!.successCount).toBe(1);

			// Repeated FAILED episodes produce an avoid lesson that NEVER earns verified=true or successCount>0 or trial injection
			autoHarnessEpisode({ home, taskContext: "Avoid failing retry script", episode: makeScopedEpisode("fail-1", "FAILED", cwdDigestA, schemaA) });
			autoHarnessEpisode({ home, taskContext: "Avoid failing retry script", episode: makeScopedEpisode("fail-2", "FAILED", cwdDigestA, schemaA) });
			const avoidLesson = listAgentLessons(home).find((l) => l.kind === "avoid")!;
			expect(avoidLesson.verified).toBe(false);
			expect(avoidLesson.successCount).toBe(0);
			expect(avoidLesson.applicability?.supportingEpisodeIds).toEqual(["fail-1", "fail-2"]);
			expect(prepareLearningExecution({ home, cwd: repoA, task: "Avoid failing retry script", toolSchemaDigest: schemaA }).selected.some((s) => s.name === avoidLesson.name)).toBe(false);

			// Cross-repo lesson with same task stays separate (does not merge with repoA)
			autoHarnessEpisode({ home, taskContext: longTask, episode: makeScopedEpisode("ep-b1", "VERIFIED", cwdDigestB, schemaA) });
			expect(listAgentLessons(home).filter((l) => l.kind === "do")).toHaveLength(2);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("unrelated passing check never promotes a lesson expecting its own requiredCheck; matching check verifies it", () => {
		const home = mkdtempSync(join(tmpdir(), "learning-req-check-"));
		const repo = join(home, "widget-repo");
		const cwdDigest = createHash("sha256").update(resolve(repo)).digest("hex");
		const schemaDigest = "schema-widget-v1";
		const task = `Repair widget renderer alignment failure in components for ${"widget ".repeat(30)}module`;
		const makeWidgetEp = (id: string, checkName: string): EpisodeOutcome => ({
			version: 1,
			episodeId: id,
			sessionId: "sess-widget",
			repository: { cwdDigest, initialHead: "h1", attestation: "git:head" },
			hashes: { model: "m", prompt: "p", toolSchema: schemaDigest },
			toolTrace: [{ sequence: 1, name: "Edit", inputHash: "i", resultHash: "r", isError: false, durationMs: 1 }],
			workspace: { beforeHash: "a", afterHash: "b" },
			mutations: [{ path: "src/widget/renderer.ts", kind: "modified" }],
			checks: [{ name: checkName, status: "passed", required: true, durationMs: 5 }],
			stopReason: "stop",
			durationMs: 5,
			tokens: { input: 10, output: 5 },
			costUsd: 0,
			startedAt: "2026-12-30T00:00:00Z",
			finishedAt: "2026-12-30T00:00:01Z",
			outcome: "VERIFIED",
		});
		try {
			autoHarnessEpisode({ home, taskContext: task, episode: makeWidgetEp("w-1", "bun test widget") });
			autoHarnessEpisode({ home, taskContext: task, episode: makeWidgetEp("w-2", "bun test widget") });
			const receipt = prepareLearningExecution({
				home,
				cwd: repo,
				task: "Fix widget alignment bug and run checks",
				toolSchemaDigest: schemaDigest,
			});
			expect(receipt.selected.some((s) => s.source === "lesson")).toBe(true);

			// Episode passes unrelated "lint docs", NOT "bun test widget" -> must stay unverified (successCount=0)
			const unrelated = applyLearningOutcome({
				home,
				receipt,
				episode: {
					...makeWidgetEp("w-unrelated", "lint docs"),
					checks: [{ name: "lint docs", status: "passed", required: true, durationMs: 2 }],
					mutations: [{ path: "src/widget/renderer.ts", kind: "modified" }],
				},
			});
			expect(unrelated.scored.filter((id) => !id.startsWith("skill:"))).toEqual([]);
			let widgetLesson = listAgentLessons(home)[0]!;
			expect(widgetLesson.verified).toBe(false);
			expect(widgetLesson.successCount).toBe(0);

			// Episode passing the required "bun test widget" check verifies it cleanly
			const matching = applyLearningOutcome({
				home,
				receipt,
				episode: makeWidgetEp("w-matching", "bun test widget"),
			});
			expect(matching.scored).toContain(widgetLesson.name);
			widgetLesson = listAgentLessons(home)[0]!;
			expect(widgetLesson.verified).toBe(true);
			expect(widgetLesson.successCount).toBe(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
