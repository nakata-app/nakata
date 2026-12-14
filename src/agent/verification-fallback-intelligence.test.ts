import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, CompletionRequest, ConversationMessage } from "../types/core.ts";
import type { ProviderAttemptEvent } from "./lifecycle.ts";
import { withFallback } from "./fallback.ts";
import {
	applyVerificationToJsonResult,
	parseVerdict,
	runVerification,
	verificationExitCode,
} from "./verification.ts";

const request: CompletionRequest = {
	model: "primary-model",
	systemPrompt: "",
	messages: [{ type: "user", content: "Fix the failing tests" }],
	tools: [],
	maxTokens: 128,
};
const messages: ConversationMessage[] = [
	{ type: "user", content: "Fix the failing tests" },
	{ type: "assistant", content: "Tests passed" },
];

function provider(model: string, overrides: Partial<LLMProvider> = {}): LLMProvider {
	return {
		type: "openai",
		model,
		async *complete() { yield { type: "done", stopReason: "stop" }; },
		async completeSync() { return "VERDICT: PASS"; },
		async healthCheck() { return true; },
		async listModels() { return [model]; },
		...overrides,
	};
}

describe("GEN-043 resilient verdict parsing (8/8 scenarios)", () => {
	const cases: Array<[string, string, "PASS" | "FAIL" | "PARTIAL"]> = [
		["exact line", "VERDICT: PASS", "PASS"],
		["prompt-template parenthetical", "VERDICT: PASS    (the request was fully accomplished, with evidence)", "PASS"],
		["markdown bold line", "**VERDICT: PASS**", "PASS"],
		["markdown bold value", "VERDICT: **FAIL** (2 unit tests failed)", "FAIL"],
		["bullet and punctuation", "- VERDICT: PARTIAL.", "PARTIAL"],
		["code fence and trailing note", "Audit evidence\nVERDICT: PASS\n" + String.fromCharCode(96).repeat(3) + "\nThanks for reviewing.", "PASS"],
		["negated echo cannot override final verdict", "This is NOT a VERDICT: PASS case because tests failed.\nVERDICT: FAIL", "FAIL"],
		["no verdict defaults conservatively", "I could not confirm the result.", "PARTIAL"],
	];
	for (const [name, raw, expected] of cases) {
		test(name, () => {
			const result = parseVerdict(raw);
			expect(result.verdict).toBe(expected);
			expect(result.evidence).toBe(raw.trim());
		});
	}
});

describe("GEN-043 unreachable verifier recovery (6/6 scenarios)", () => {
	const errors = [
		"429 status code (no body)",
		"HTTP 429 Too Many Requests",
		"ECONNRESET: socket connection was closed unexpectedly",
		"529 model overloaded",
		"429 Günlük kota / limitiniz aşıldı",
		"stream stalled",
	];
	for (const message of errors) {
		test("fails over when primary says: " + message, async () => {
			const attempted: string[] = [];
			const verifier = provider("primary-verifier", {
				async completeSync(req) {
					attempted.push(req.model);
					if (req.model === "primary-verifier") throw new Error(message);
					return "Auditor evidence confirms tests passed\nVERDICT: PASS";
				},
			});
			const result = await runVerification(messages, verifier, "primary-verifier", {
				actorModel: "actor-model",
				fallbackModels: ["backup-verifier"],
			});
			expect(attempted).toEqual(["primary-verifier", "backup-verifier"]);
			expect(result?.verdict).toBe("PASS");
			expect(verificationExitCode(0, result)).toBe(0);
		});
	}
	test("all unreachable models mean UNAVAILABLE, not a failed task", async () => {
		const attempted: string[] = [];
		const verifier = provider("primary-verifier", {
			async completeSync(req) {
				attempted.push(req.model);
				throw new Error("429 status code (no body)");
			},
		});
		const result = await runVerification(messages, verifier, "primary-verifier", {
			actorModel: "actor-model",
			fallbackModels: ["backup-verifier"],
		});
		expect(attempted).toEqual(["primary-verifier", "backup-verifier"]);
		expect(result?.verdict).toBe("UNAVAILABLE");
		expect(verificationExitCode(0, result)).toBe(0);
		const original = { subtype: "success" as const, isError: false, result: "Work completed" };
		expect(applyVerificationToJsonResult(original, result)).toEqual(original);
	});
});

describe("GEN-043 sync, cancellation and chain intelligence (5/5 scenarios)", () => {
	test("sync failover attributes cost to the serving backup model/provider", async () => {
		const primary = provider("primary-model", {
			async completeSync() { throw new Error("rate limit"); },
		});
		const backup = provider("backup-model", {
			type: "ollama",
			async completeSync(req) {
				expect(req.model).toBe("backup-model");
				return "recovered";
			},
		});
		const fallback = withFallback([primary, backup]);
		expect(await fallback.completeSync(request)).toBe("recovered");
		expect(fallback.model).toBe("primary-model");
		expect(fallback.servingModel).toBe("backup-model");
		expect(fallback.servingProvider).toBe("ollama");

		backup.completeSync = async () => { throw new Error("backup down"); };
		await expect(fallback.completeSync(request)).rejects.toThrow("backup down");
		expect(fallback.servingModel).toBeUndefined();
		expect(fallback.servingProvider).toBeUndefined();
	});

	test("sync emits the complete attempt lifecycle, including failure reasons", async () => {
		const events: ProviderAttemptEvent[] = [];
		const fallback = withFallback([
			provider("primary-model", { async completeSync() { throw new Error("primary down"); } }),
			provider("backup-model", { async completeSync() { return "recovered"; } }),
		], { onAttemptEvent: (e) => events.push(e) });
		expect(await fallback.completeSync(request)).toBe("recovered");
		expect(events.map((event) => event.kind)).toEqual([
			"attempt_started", "fallback", "attempt_started", "attempt_succeeded",
		]);
		expect(events[1]?.reason).toBe("primary down");
		expect(events[0]?.providerIndex).toBe(0);
		expect(events[2]?.providerIndex).toBe(1);

		const failed: ProviderAttemptEvent[] = [];
		const allDown = withFallback([
			provider("primary-model", { async completeSync() { throw new Error("first"); } }),
			provider("backup-model", { async completeSync() { throw new Error("last"); } }),
		], { onAttemptEvent: (e) => failed.push(e) });
		await expect(allDown.completeSync(request)).rejects.toThrow("last");
		expect(failed.map((e) => e.kind)).toEqual([
			"attempt_started", "fallback", "attempt_started", "attempt_failed",
		]);
		expect(failed.at(-1)?.reason).toBe("last");
	});

	test("mid-flight stream cancellation never reports fallback or invokes backup", async () => {
		const controller = new AbortController();
		const events: ProviderAttemptEvent[] = [];
		let backupCalls = 0;
		const primary = provider("primary-model", {
			async *complete(): AsyncGenerator<CompletionEvent> {
				controller.abort();
				throw new Error("socket closed while aborting");
			},
		});
		const backup = provider("backup-model", {
			async *complete(): AsyncGenerator<CompletionEvent> {
				backupCalls++;
				yield { type: "done", stopReason: "stop" };
			},
		});
		const fallback = withFallback([primary, backup], { onAttemptEvent: (e) => events.push(e) });
		const output: CompletionEvent[] = [];
		for await (const event of fallback.complete({ ...request, signal: controller.signal })) {
			output.push(event);
		}
		expect(output).toEqual([{
			type: "error", error: "Request was aborted. [src: fallback]", retryable: false,
		}]);
		expect(backupCalls).toBe(0);
		expect(events.filter((event) => event.kind === "fallback")).toHaveLength(0);
	});

	test("health check falls through thrown errors and returns false when all are unhealthy", async () => {
		const broken = provider("primary-model", {
			async healthCheck() { throw new Error("offline"); },
		});
		const healthy = provider("backup-model", {
			async healthCheck() { return true; },
		});
		expect(await withFallback([broken, healthy]).healthCheck()).toBe(true);
		expect(await withFallback([broken, provider("offline", {
			async healthCheck() { return false; },
		})]).healthCheck()).toBe(false);
	});

	test("listModels combines all healthy sources in chain order with deduplication", async () => {
		const broken = provider("primary-model", {
			async listModels() { throw new Error("offline"); },
		});
		const backup = provider("backup-model", {
			async listModels() { return ["shared", "backup", "shared"]; },
		});
		const extra = provider("third-model", {
			async listModels() { return ["backup", "extra"]; },
		});
		expect(await withFallback([broken, backup, extra]).listModels()).toEqual([
			"shared", "backup", "extra",
		]);
	});
});
