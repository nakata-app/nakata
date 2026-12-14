import { expect, test } from "bun:test";
import { buildRegistry } from "../cli/registry-setup.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolContext } from "../tools/types.ts";
import { dispatchFleet } from "./fleet.ts";

const failingProvider = {
	type: "openai",
	model: "test",
	async *complete(): AsyncGenerator<never> {
		throw new Error("router down");
	},
	async completeSync() { return ""; },
	async healthCheck() { return true; },
	async listModels() { return ["test"]; },
} as unknown as LLMProvider;

function opts(signal?: AbortSignal) {
	return {
		provider: failingProvider,
		workerModel: "test",
		maxTokens: 128,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() } as ToolContext,
		...(signal ? { signal } : {}),
	};
}

test("aborted Fleet router propagates cancellation instead of fallback work", async () => {
	await expect(dispatchFleet("map auth", opts(AbortSignal.abort()))).rejects.toThrow(/abort/i);
});

test("failed Fleet router still falls back when the turn is alive", async () => {
	const result = await dispatchFleet("map auth", opts());
	expect(result.workers).toBeGreaterThanOrEqual(2);
	expect(typeof result.merged).toBe("string");
});
