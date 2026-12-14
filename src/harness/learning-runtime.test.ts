import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { createAgentSkill, createSkillFromVerifiedEpisode, listAgentSkills } from "../skills/store.ts";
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
