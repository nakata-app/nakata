import { expect, test } from "bun:test";
import { buildRegistry } from "../cli/registry-setup.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolContext } from "../tools/types.ts";
import { DEFAULT_NEST_WORKER_TIMEOUT_MS, makeDispatchNest, nestMicroPrompt, nestProfileTimeoutMs, nestTotalBudget, runNest } from "./nest.ts";
import { MAX_NEST_DEPTH } from "./profiles.ts";

const provider = {
	type: "openai",
	model: "test",
	async *complete() {
		yield { type: "text", content: "SUMMARY: ok\nCONFIDENCE: 80\nCLAIM: x\nEVIDENCE: src/x.ts:1\nCONTRADICTIONS: none\nFINDINGS: ok" };
		yield { type: "done", stopReason: "stop" };
	},
	async completeSync() { return ""; },
	async healthCheck() { return true; },
	async listModels() { return ["test"]; },
} as unknown as LLMProvider;

test("Nest prompt preserves evidence contract", () => {
	const prompt = nestMicroPrompt("inspect x", 10, 0, 5);
	expect(prompt).toContain("CLAIM:");
	expect(prompt).toContain("EVIDENCE:");
	expect(prompt).toContain("Children's results");
});

test("Nest total budget is bounded and configurable", () => {
	expect(nestTotalBudget({} as NodeJS.ProcessEnv)).toBe(64);
	expect(nestTotalBudget({ SVELKA_NEST_TOTAL_BUDGET: "999" } as NodeJS.ProcessEnv)).toBe(256);
});

test("Nest depth bound is real and refuses recursion at the ceiling", () => {
	expect(MAX_NEST_DEPTH).toBe(10);
	const atCeiling = nestMicroPrompt("inspect x", 10, MAX_NEST_DEPTH, MAX_NEST_DEPTH);
	expect(atCeiling).toContain("maximum depth");
	expect(atCeiling).toContain("Do not use the Nest tool");
	const belowCeiling = nestMicroPrompt("inspect x", 10, 0, MAX_NEST_DEPTH);
	expect(belowCeiling).toContain("use the Nest tool");
});

test("recursive Nest dispatch fails closed when shared budget is exhausted", async () => {
	const dispatch = makeDispatchNest({
		provider,
		model: "test",
		maxTokens: 128,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
		budget: { remaining: 1 },
	});
	const result = await dispatch([
		{ type: "nest-reader", task: "a" },
		{ type: "nest-reader", task: "b" },
	]);
	expect(result.isError).toBe(true);
	expect(result.content).toContain("budget exceeded");
});

/** Abort-aware provider that streams `head` text, then hangs until the signal fires. */
function hangAfter(head: string): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete(args: { signal?: AbortSignal; systemPrompt: string }) {
			if (head) yield { type: "text", content: head };
			const signal = args?.signal;
			await new Promise<void>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			yield { type: "text", content: "never" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["test"]; },
	} as unknown as LLMProvider;
}

test("watchdog aborts a hung worker and reports a timeout error", async () => {
	const result = await runNest(
		{ type: "nest-reader", task: "inspect x" },
		{
			provider: hangAfter(""),
			model: "test",
			maxTokens: 128,
			baseRegistry: buildRegistry(),
			baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
			workerTimeoutMs: 50,
		},
	);
	expect(result.isError).toBe(true);
	expect(result.summary).toContain("timeout");
});

test("watchdog salvages partial output streamed before the hang", async () => {
	const result = await runNest(
		{ type: "nest-reader", task: "inspect x" },
		{
			provider: hangAfter("SUMMARY: partial\nCONFIDENCE: 50\nFINDINGS: partial finding"),
			model: "test",
			maxTokens: 128,
			baseRegistry: buildRegistry(),
			baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
			workerTimeoutMs: 50,
		},
	);
	expect(result.isError).toBe(false);
	expect(result.summary).toContain("partial");
	expect(result.findings).toContain("partial finding");
});

test("nestProfileTimeoutMs defaults and env override", () => {
	delete process.env.SVELKA_NEST_WORKER_TIMEOUT_MS;
	expect(nestProfileTimeoutMs("worker")).toBe(DEFAULT_NEST_WORKER_TIMEOUT_MS);
	// deep profile gets a longer per-worker cap than the default
	expect(nestProfileTimeoutMs("deep")).toBe(DEFAULT_NEST_WORKER_TIMEOUT_MS * 2);
	// explicit env override wins; garbage is ignored
	process.env.SVELKA_NEST_WORKER_TIMEOUT_MS = "90000";
	expect(nestProfileTimeoutMs("worker")).toBe(90_000);
	process.env.SVELKA_NEST_WORKER_TIMEOUT_MS = "not-a-number";
	expect(nestProfileTimeoutMs("worker")).toBe(DEFAULT_NEST_WORKER_TIMEOUT_MS);
	delete process.env.SVELKA_NEST_WORKER_TIMEOUT_MS;
});
