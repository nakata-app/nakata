import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome } from "../evolution/store.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { synthesizeAdaptivePolicy } from "./adaptive-policy.ts";
import {
	inferExecutionStrategy,
	recommendExecutionStrategy,
	taskFingerprint,
	type ExecutionStrategy,
} from "./strategy-memory.ts";

function withHome(run: (home: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), "gen027-adaptive-"));
	try {
		run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

function add(home: string, task: string, strategy: ExecutionStrategy | undefined,
	outcome: EpisodeOutcome["outcome"] = "VERIFIED",
	options: { trace?: string[]; mutations?: string[]; checks?: string[]; tokens?: number } = {},
): EpisodeOutcome {
	const names = options.trace ?? [];
	const episode: EpisodeOutcome = {
		version: 1,
		episodeId: crypto.randomUUID(),
		sessionId: "gen-027",
		repository: { cwdDigest: "c", initialHead: null, attestation: "a" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: names.map((name, index) => ({
			sequence: index + 1, name, inputHash: "i", resultHash: "r", isError: false, durationMs: 1,
		})),
		workspace: { beforeHash: "b", afterHash: "a" },
		mutations: (options.mutations ?? []).map((path) => ({ path, kind: "modified" })),
		checks: (options.checks ?? []).map((name) => ({
			name, status: "passed", required: true, durationMs: 1,
		})),
		stopReason: "stop", durationMs: 10,
		tokens: { input: options.tokens ?? 200, output: 0 },
		costUsd: 0,
		outcome,
		startedAt: "2026-11-21T00:00:00.000Z",
		finishedAt: "2026-11-21T00:00:01.000Z",
		taskFingerprint: taskFingerprint(task),
		strategy,
	};
	appendEpisodeOutcome({ home, episode });
	return episode;
}

describe("GEN-027 adaptive strategy learning", () => {
	test("failure-aware policy selection: 3/12 loses to 2/2, and 2/10 loses to 2/2", () => {
		withHome((home) => {
			const task = "Fix auth gateway timeout";
			for (let n = 0; n < 3; n++) add(home, task, "explore-first");
			for (let n = 0; n < 9; n++) add(home, task, "explore-first", "FAILED");
			for (let n = 0; n < 2; n++) add(home, task, "verify-first");
			const recommendation = recommendExecutionStrategy({ home, task });
			const policy = synthesizeAdaptivePolicy({ home, task });
			expect(recommendation?.strategy).toBe("verify-first");
			expect(policy?.initial).toBe("verify-first");
			expect(recommendation?.sampleSize).toBe(5);
			expect(policy?.evidenceCount).toBe(5);
			console.log("GEN-027 adaptive strategy: failure A 2/2 decisions correct; verify 2/2 vs explore 3/12");
		});
		withHome((home) => {
			const task = "Fix payment calculation";
			for (let n = 0; n < 2; n++) add(home, task, "minimal-change");
			for (let n = 0; n < 8; n++) add(home, task, "minimal-change", "FAILED");
			for (let n = 0; n < 2; n++) add(home, task, "explore-first");
			expect(recommendExecutionStrategy({ home, task })?.strategy).toBe("explore-first");
			const policy = synthesizeAdaptivePolicy({ home, task });
			expect(policy?.initial).toBe("explore-first");
			expect(policy?.alternatives.at(-1)).toBe("minimal-change");
			console.log("GEN-027 adaptive strategy: failure B 2/2 decisions correct; explore 2/2 vs minimal 2/10; minimal last");
		});
	});

	test("trace-ordered inference works with missing strategy labels", () => {
		withHome((home) => {
			const task = "Repair flaky agent session";
			const verify = add(home, task, undefined, "VERIFIED", {
				trace: ["Bash", "Edit", "Bash"],
				mutations: ["src/agent/session.ts"],
				checks: ["bun test session"],
			});
			const explore = add(home, task, undefined, "VERIFIED", {
				trace: ["Glob", "Grep", "Read", "Read", "Edit"],
				mutations: ["src/agent/session.ts"],
				checks: ["bun test session"],
			});
			const minimal = add(home, task, undefined, "VERIFIED", {
				trace: ["Edit", "Bash"],
				mutations: ["src/agent/session.ts"],
				checks: ["bun test session"],
			});
			expect(inferExecutionStrategy(verify)).toBe("verify-first");
			expect(inferExecutionStrategy(explore)).toBe("explore-first");
			expect(inferExecutionStrategy(minimal)).toBe("minimal-change");
			add(home, task, undefined, "VERIFIED", {
				trace: ["Bash", "Edit", "Bash"],
				mutations: ["src/agent/session.ts"],
				checks: ["bun test session"],
			});
			const policy = synthesizeAdaptivePolicy({ home, task });
			expect(policy?.initial).toBe("verify-first");
			expect(policy?.confidence).toBeGreaterThan(0);
			console.log("GEN-027 adaptive strategy: trace inference 3/3 correct; unlabeled policy verify-first, confidence > 0");
		});
	});

	test("semantic artifact transfer 4/4 and unrelated leakage 0/4", () => {
		withHome((home) => {
			const auth = "Fix auth gateway timeout in src/auth/gateway.ts";
			const billing = "Optimize billing invoice tax in src/billing/invoice.ts";
			for (let n = 0; n < 2; n++) {
				add(home, auth, "verify-first", "VERIFIED", {
					mutations: ["src/auth/gateway.ts"], checks: ["auth gateway regression"],
				});
				add(home, billing, "minimal-change", "VERIFIED", {
					mutations: ["src/billing/invoice.ts"], checks: ["billing invoice tax"],
				});
			}
			const similar: Array<[string, ExecutionStrategy, string]> = [
				["Repair auth gateway timeout regression in src/auth/gateway.ts", "verify-first", auth],
				["Debug gateway.ts auth timeout", "verify-first", auth],
				["Update billing invoice rounding", "minimal-change", billing],
				["Refactor src/billing/invoice.ts tax calculation", "minimal-change", billing],
			];
			for (const [task, expected, original] of similar) {
				const recommended = recommendExecutionStrategy({ home, task });
				const policy = synthesizeAdaptivePolicy({ home, task });
				const exact = recommendExecutionStrategy({ home, task: original });
				const exactPolicy = synthesizeAdaptivePolicy({ home, task: original });
				expect(recommended?.strategy).toBe(expected);
				expect(policy?.initial).toBe(expected);
				expect(recommended?.confidence).toBeLessThan(exact?.confidence ?? 0);
				expect(policy?.confidence).toBeLessThan(exactPolicy?.confidence ?? 0);
				expect(recommended?.reason).toContain("similarity-transferred");
				expect(policy?.reason).toContain("Similarity-transferred");
			}
			const unrelated = ["new task", "Update README documentation",
				"Fix CSS flexbox alignment", "Add dark mode theme"];
			for (const task of unrelated) {
				expect(recommendExecutionStrategy({ home, task })).toBeNull();
				expect(synthesizeAdaptivePolicy({ home, task })).toBeNull();
			}
			console.log("GEN-027 adaptive strategy: semantic transfer 4/4 both selectors (100%); unrelated leakage 0/4 (0%)");
		});
	});

	test("token efficiency selects the 15x cheaper policy when reliability ties", () => {
		withHome((home) => {
			const task = "Fix render queue cancellation";
			for (let n = 0; n < 2; n++) {
				add(home, task, "explore-first", "VERIFIED", { tokens: 18000 });
				add(home, task, "minimal-change", "VERIFIED", { tokens: 1200 });
			}
			expect(recommendExecutionStrategy({ home, task })?.strategy).toBe("minimal-change");
			expect(synthesizeAdaptivePolicy({ home, task })?.initial).toBe("minimal-change");
			console.log("GEN-027 adaptive strategy: efficiency 2/2 decisions correct; minimal 1,200 tokens vs explore 18,000 tokens (15x)");
		});
	});

	test("BLOCKED attempts count as failures, exact evidence outranks semantic neighbors", () => {
		withHome((home) => {
			const exactTask = "Repair auth gateway timeout in src/auth/gateway.ts";
			const similarTask = "Fix auth gateway timeout in src/auth/gateway.ts";
			for (let n = 0; n < 3; n++) add(home, exactTask, "explore-first");
			for (let n = 0; n < 9; n++) add(home, exactTask, "explore-first", "BLOCKED");
			for (let n = 0; n < 2; n++) add(home, exactTask, "verify-first");
			for (let n = 0; n < 5; n++) {
				add(home, similarTask, "minimal-change", "VERIFIED", {
					mutations: ["src/auth/gateway.ts"], checks: ["auth gateway regression"],
				});
			}
			expect(recommendExecutionStrategy({ home, task: exactTask })?.strategy).toBe("verify-first");
			expect(synthesizeAdaptivePolicy({ home, task: exactTask })?.initial).toBe("verify-first");
			expect(recommendExecutionStrategy({ home, task: exactTask })?.sampleSize).toBe(5);
			console.log("GEN-027 adaptive strategy: BLOCKED included in reliability; exact fingerprint priority retained");
		});
	});
});
