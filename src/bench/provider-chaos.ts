import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { withRetry } from "../agent/retry.ts";

export type ProviderFault =
	| "success"
	| "rate-limit"
	| "server-503"
	| "timeout"
	| "transport-reset"
	| "empty-stream"
	| "partial-close"
	| "fatal-400";

export interface ProviderChaosCase {
	name: string;
	script: ProviderFault[];
	abortBeforeStart?: boolean;
}

export interface ProviderChaosResult {
	name: string;
	calls: number;
	eventTypes: string[];
	text: string;
	done: boolean;
	error: string;
	recovered: boolean;
}

class ScriptedProvider implements LLMProvider {
	readonly type = "custom" as const;
	readonly model = "bench-scripted-provider";
	calls = 0;
	private cursor = 0;

	constructor(private readonly script: readonly ProviderFault[]) {}

	async *complete(_request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		this.calls++;
		const fault = this.script[Math.min(this.cursor++, this.script.length - 1)] ?? "success";
		if (fault === "rate-limit") {
			yield { type: "error", error: "rate limited", status: 429, retryable: true, retryAfterMs: 1 };
			return;
		}
		if (fault === "server-503") {
			yield { type: "error", error: "service unavailable", status: 503, retryable: true };
			return;
		}
		if (fault === "timeout") {
			throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
		}
		if (fault === "transport-reset") {
			throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
		}
		if (fault === "empty-stream") return;
		if (fault === "partial-close") {
			yield { type: "text", content: "partial-before-close" };
			return;
		}
		if (fault === "fatal-400") {
			yield { type: "error", error: "bad request", status: 400, retryable: false };
			return;
		}
		yield { type: "text", content: "SVELKA-CHAOS-OK" };
		yield { type: "done", stopReason: "stop", usage: { input: 8, output: 4 } };
	}

	async completeSync(request: CompletionRequest): Promise<string> {
		let text = "";
		for await (const event of this.complete(request)) {
			if (event.type === "text" && event.content) text += event.content;
			if (event.type === "error") throw new Error(event.error ?? "provider error");
		}
		return text;
	}

	async healthCheck(): Promise<boolean> {
		return true;
	}

	async listModels(): Promise<string[]> {
		return [this.model];
	}
}

export const PROVIDER_CHAOS_CASES: readonly ProviderChaosCase[] = [
	{ name: "429-recovers", script: ["rate-limit", "success"] },
	{ name: "503-recovers", script: ["server-503", "success"] },
	{ name: "timeout-recovers", script: ["timeout", "success"] },
	{ name: "transport-reset-recovers", script: ["transport-reset", "success"] },
	{ name: "empty-stream-recovers", script: ["empty-stream", "success"] },
	{ name: "partial-stream-never-replays", script: ["partial-close", "success"] },
	{ name: "fatal-400-does-not-retry", script: ["fatal-400", "success"] },
	{ name: "pre-aborted-never-calls-provider", script: ["success"], abortBeforeStart: true },
];

export async function runProviderChaosCase(testCase: ProviderChaosCase): Promise<ProviderChaosResult> {
	if (testCase.script.length === 0) throw new Error("provider chaos script cannot be empty");
	const provider = new ScriptedProvider(testCase.script);
	const controller = new AbortController();
	if (testCase.abortBeforeStart) controller.abort(new Error("deterministic pre-abort"));
	const wrapped = withRetry(provider, { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 1 });
	const eventTypes: string[] = [];
	let text = "";
	let done = false;
	let error = "";

	for await (const event of wrapped.complete({
		model: provider.model,
		systemPrompt: "deterministic provider chaos fixture",
		messages: [{ type: "user", content: "fixture" }],
		tools: [],
		maxTokens: 16,
		signal: controller.signal,
	})) {
		eventTypes.push(event.type);
		if (event.type === "text" && event.content) text += event.content;
		if (event.type === "done") done = true;
		if (event.type === "error") error = event.error ?? "provider error";
	}

	return {
		name: testCase.name,
		calls: provider.calls,
		eventTypes,
		text,
		done,
		error,
		recovered: done && text === "SVELKA-CHAOS-OK",
	};
}

export async function runProviderChaosMatrix(
	cases: readonly ProviderChaosCase[] = PROVIDER_CHAOS_CASES,
): Promise<ProviderChaosResult[]> {
	const results: ProviderChaosResult[] = [];
	for (const testCase of cases) results.push(await runProviderChaosCase(testCase));
	return results;
}
