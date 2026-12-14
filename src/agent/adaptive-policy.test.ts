import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome } from "../evolution/store.ts";
import { taskFingerprint } from "./strategy-memory.ts";
import { nextPolicy, policyPrompt, strategySwitchInstruction, synthesizeAdaptivePolicy } from "./adaptive-policy.ts";

function add(home: string, task: string, strategy: "explore-first" | "verify-first" | "minimal-change", outcome: "VERIFIED" | "FAILED" = "VERIFIED") {
	appendEpisodeOutcome({ home, episode: {
		version: 1, episodeId: crypto.randomUUID(), sessionId: "test", repository: { cwdDigest: "c", initialHead: null, attestation: "a" }, hashes: { model: "m", prompt: "p", toolSchema: "t" }, toolTrace: [], workspace: { beforeHash: "b", afterHash: "a" }, mutations: [], checks: [], stopReason: "stop", durationMs: 1, tokens: { input: 1, output: 1 }, costUsd: 0, outcome, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), taskFingerprint: taskFingerprint(task), strategy,
	} });
}

describe("adaptive execution policy", () => {
	test("synthesizes a recency-weighted policy from verified experience", () => {
		const home = mkdtempSync(join(tmpdir(), "adaptive-policy-"));
		try {
			add(home, "Fix parser crash", "explore-first");
			add(home, "Fix parser crash", "verify-first");
			add(home, "Fix parser crash", "verify-first");
			add(home, "Fix parser crash", "minimal-change", "FAILED");
			const policy = synthesizeAdaptivePolicy({ home, task: "Fix parser crash" });
			expect(policy?.initial).toBe("verify-first");
			expect(policy?.evidenceCount).toBe(3);
		} finally { rmSync(home, { recursive: true, force: true }); }
	});

	test("fails closed without verified experience", () => {
		const home = mkdtempSync(join(tmpdir(), "adaptive-policy-"));
		try { expect(synthesizeAdaptivePolicy({ home, task: "new task" })).toBeNull(); } finally { rmSync(home, { recursive: true, force: true }); }
	});

	test("cycles through distinct policies with concrete actions", () => {
		const policy = { initial: "verify-first" as const, alternatives: ["explore-first" as const, "minimal-change" as const], confidence: .8, evidenceCount: 4 };
		expect(nextPolicy(policy, "verify-first")).toBe("explore-first");
		expect(nextPolicy(policy, "explore-first")).toBe("minimal-change");
		expect(nextPolicy(policy, "minimal-change")).toBe("verify-first");
		expect(strategySwitchInstruction("explore-first")).toContain("not used in the repeated path");
		expect(strategySwitchInstruction("verify-first")).toContain("acceptance check");
		expect(strategySwitchInstruction("minimal-change")).toContain("smallest targeted action");
		expect(policyPrompt(policy)).toContain("bounded hypothesis");
	});
});
