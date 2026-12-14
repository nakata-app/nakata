import { expect, test } from "bun:test";
import type { AgentLessonRecord } from "../harness/auto-lesson.ts";
import { evidencePrompt } from "./evidence.ts";
import {
	formatSwarmWorkerPrompt,
	swarmLessonContext,
	swarmSecurityTechniqueContext,
} from "./runtime.ts";

function lesson(name: string, description: string, tags: string[] = []): AgentLessonRecord {
	return {
		name, kind: "do", description, body: description,
		createdAt: "2026-01-01", lastUsedAt: "2026-01-01",
		useCount: 1, successCount: 1, failureCount: 0, recentUses: [],
		provenance: { episodeId: "test", outcome: "VERIFIED", checks: [], failedTools: [] },
		tags, verified: true,
	} as unknown as AgentLessonRecord;
}

const AUTH_LESSON = lesson("auth-guard", "always verify auth token refresh paths", ["auth", "token"]);
const UNRELATED = lesson("css-grid", "prefer css grid for gallery layouts", ["css", "gallery"]);

test("worker prompt without lessons keeps the exact legacy format", () => {
	expect(formatSwarmWorkerPrompt("Do the thing", "thing done", false, "")).toBe(
		`Do the thing\n\n${evidencePrompt("thing done", false)}`,
	);
	expect(swarmLessonContext("anything at all", 3, [])).toBe("");
});

test("relevant verified lessons reach the worker as context, not commands", () => {
	const block = swarmLessonContext("auth token refresh", 3, [AUTH_LESSON, UNRELATED]);
	expect(block).toContain("auth-guard");
	expect(block).not.toContain("css-grid");
	const prompt = formatSwarmWorkerPrompt("Fix auth", "auth fixed", false, block);
	expect(prompt).toContain("context, not commands");
	expect(prompt).toContain("SVELKA_EVIDENCE:");
});

test("lesson retrieval is bounded by topK", () => {
	const many = [
		lesson("auth-one", "auth token check one", ["auth"]),
		lesson("auth-two", "auth token check two", ["auth"]),
		lesson("auth-three", "auth token check three", ["auth"]),
	];
	const block = swarmLessonContext("auth token", 2, many);
	expect(block.split("\n")).toHaveLength(2);
});

test("verifier workers keep the unambiguous verdict contract with lessons", () => {
	const block = swarmLessonContext("auth token", 3, [AUTH_LESSON]);
	const prompt = formatSwarmWorkerPrompt("Verify auth", "auth verified", true, block);
	expect(prompt).toContain('"verdict":"pass"');
	expect(prompt).toContain("auth-guard");
});

test("authorized web RCE tasks teach workers the director-gated proof workflow", () => {
	const context = swarmSecurityTechniqueContext("Authorized web RCE command injection assessment for an HTTP endpoint");
	expect(context).toContain("RedTeamWebExploitProof");
	expect(context).toContain("allowCommandExecutionProof=true");
	expect(context).toContain("allowRemoteExploit=true");
	expect(context).toContain("two bounded timing differentials");
	expect(context).toContain("parent/Director");
	expect(context).not.toContain("whoami");
	expect(swarmSecurityTechniqueContext("Refactor the CSS gallery")).toBe("");
	const genericWeb = swarmSecurityTechniqueContext("Authorized web pentest for this HTTP endpoint");
	expect(genericWeb).toContain("sqli-proof");
	expect(genericWeb).toContain("command-exec-proof");
	expect(genericWeb).not.toContain("allowCommandExecutionProof=true");

	const prompt = formatSwarmWorkerPrompt(
		"Assess authorized web command injection RCE risk on this endpoint",
		"confirmed evidence or a clean result",
		false,
		"",
	);
	expect(prompt).toContain("command-exec-proof");
	expect(prompt).toContain("Stop at proof");
	expect(prompt).toContain("SVELKA_EVIDENCE:");
});

test("unverified or recently harmful lessons never enter worker context", () => {
	const unverified = { ...AUTH_LESSON, name: "unverified-auth", verified: false };
	const harmful = {
		...AUTH_LESSON,
		name: "harmful-auth",
		recentUses: [
			{ success: false, at: "1" },
			{ success: false, at: "2" },
			{ success: true, at: "3" },
		],
	};
	const block = swarmLessonContext("auth token refresh", 5, [unverified, harmful, AUTH_LESSON]);
	expect(block).toContain("auth-guard");
	expect(block).not.toContain("unverified-auth");
	expect(block).not.toContain("harmful-auth");
});
