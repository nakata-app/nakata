import { describe, expect, test } from "bun:test";
import type { LearningExecutionReceipt } from "../harness/learning-runtime.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { QueryOptions } from "./query.ts";
import { createQueryEpisodeLifecycle } from "./query-episode-lifecycle.ts";

function makeProvider(): LLMProvider {
	return {
		type: "openai",
		model: "gpt-5",
		complete: async function* () {
			yield { type: "text", content: "ok" };
			yield { type: "done", stopReason: "end_turn", usage: { input: 10, output: 5 } };
		},
		completeSync: async () => "ok",
		healthCheck: async () => true,
		listModels: async () => ["gpt-5"],
	};
}

function makeOpts(signal?: AbortSignal): QueryOptions {
	return {
		provider: makeProvider(),
		model: "gpt-5",
		systemPrompt: "sys",
		maxTokens: 1024,
		tools: [],
		executeTool: async () => ({ content: "" }),
		messages: [{ type: "user", content: "fix bug" }],
		signal,
	};
}

describe("createQueryEpisodeLifecycle", () => {
	test("records learning exposure once even if telemetry throws, and finishes episode once with failure isolation", async () => {
		let exposures = 0;
		let outcomes = 0;
		let selfImproveCalls = 0;
		let skillCalls = 0;
		const receipt = {
			promptSection: "learned guidance",
			candidateIds: ["c1"],
		} as unknown as LearningExecutionReceipt;

		const lifecycle = createQueryEpisodeLifecycle({
			opts: makeOpts(),
			provider: makeProvider(),
			effectiveSystemPrompt: "sys",
			messages: [{ type: "user", content: "fix bug" }],
			evolutionEnabled: true,
			learningHome: "/tmp/nonexistent-learning-home",
			researchHome: "/tmp/nonexistent-research-home",
			taskContext: "fix bug",
			researchTaskShape: "unknown",
			learningReceipt: receipt,
			hooks: {
				primeEpisodeStore: async () => {},
				recordLearningExposure: () => {
					exposures += 1;
					throw new Error("telemetry boom");
				},
				appendEpisodeOutcome: () => {
					outcomes += 1;
				},
				applyLearningOutcome: () => {
					throw new Error("apply boom");
				},
				autoHarnessEpisode: () => {
					throw new Error("harness boom");
				},
				runSelfImprovingPipeline: () => {
					selfImproveCalls += 1;
				},
				createSkillFromVerifiedEpisode: () => {
					skillCalls += 1;
				},
			},
		});

		// Stream twice: exposure recorded only once, throwing hook never blocks stream.
		for await (const _ev of lifecycle.executionProvider.complete({
			model: "gpt-5",
			systemPrompt: "sys",
			messages: [],
			tools: [],
			maxTokens: 16,
		})) {
			/* drain */
		}
		for await (const _ev of lifecycle.executionProvider.complete({
			model: "gpt-5",
			systemPrompt: "sys",
			messages: [],
			tools: [],
			maxTokens: 16,
		})) {
			/* drain */
		}
		expect(exposures).toBe(1);

		expect(lifecycle.isTerminalRecorded()).toBe(false);
		await lifecycle.finishEpisode({
			type: "done",
			messages: [],
			usage: { input: 10, output: 5 },
		});
		expect(lifecycle.isTerminalRecorded()).toBe(true);
		expect(outcomes).toBe(1);
		expect(selfImproveCalls).toBe(1);
		expect(skillCalls).toBe(1);

		// Second call is a no-op (once-latch).
		await lifecycle.finishEpisode({ type: "error", error: "late" });
		expect(outcomes).toBe(1);
		expect(selfImproveCalls).toBe(1);
	});

	test("skips advisory learning hooks on aborted queries while still recording episode outcome", async () => {
		const ac = new AbortController();
		ac.abort();
		let outcomes = 0;
		let harnessCalls = 0;

		const lifecycle = createQueryEpisodeLifecycle({
			opts: makeOpts(ac.signal),
			provider: makeProvider(),
			effectiveSystemPrompt: "sys",
			messages: [{ type: "user", content: "fix bug" }],
			evolutionEnabled: true,
			learningHome: "/tmp/nonexistent-learning-home",
			researchHome: "/tmp/nonexistent-research-home",
			taskContext: "fix bug",
			researchTaskShape: "unknown",
			learningReceipt: undefined,
			hooks: {
				primeEpisodeStore: async () => {},
				appendEpisodeOutcome: () => { outcomes += 1; },
				autoHarnessEpisode: () => { harnessCalls += 1; },
			},
		});

		await lifecycle.finishEpisode({ type: "error", error: "aborted", outcome: "BLOCKED" });
		expect(outcomes).toBe(1);
		expect(harnessCalls).toBe(0);
	});
});
