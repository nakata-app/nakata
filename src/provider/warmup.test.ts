import { describe, expect, test } from "bun:test";
import type { CompletionRequest } from "../types/core.ts";
import { isWarmupDisabled, warmUpModel } from "./warmup.ts";

describe("warmUpModel", () => {
	test("sends a minimal 1-token, tool-free completion for the model", async () => {
		let seen: CompletionRequest | null = null;
		await warmUpModel(
			{ completeSync: async (req) => ((seen = req), "ok") },
			"stealth/ox-alpha",
			{},
		);
		expect(seen).not.toBeNull();
		const req = seen as unknown as CompletionRequest;
		expect(req.model).toBe("stealth/ox-alpha");
		expect(req.maxTokens).toBe(1);
		expect(req.tools).toEqual([]);
		expect(req.toolChoice).toBe("none");
		expect(req.messages).toHaveLength(1);
	});

	test("never rejects when the provider throws (best-effort)", async () => {
		await expect(
			warmUpModel(
				{
					completeSync: async () => {
						throw new Error("boom");
					},
				},
				"m",
				{},
			),
		).resolves.toBeUndefined();
	});

	test("is a no-op when SVELKA_NO_WARMUP is set", async () => {
		let called = false;
		await warmUpModel(
			{ completeSync: async () => ((called = true), "x") },
			"m",
			{ SVELKA_NO_WARMUP: "1" },
		);
		expect(called).toBe(false);
	});

	test("is a no-op for oauth providers so startup never probes external CLIs", async () => {
		let called = false;
		await warmUpModel(
			{ type: "oauth", completeSync: async () => ((called = true), "x") },
			"gpt-5.6-sol",
			{},
		);
		expect(called).toBe(false);
	});

	test("isWarmupDisabled honours 1/true/off, ignores empty/other", () => {
		expect(isWarmupDisabled({ SVELKA_NO_WARMUP: "1" })).toBe(true);
		expect(isWarmupDisabled({ SVELKA_NO_WARMUP: "true" })).toBe(true);
		expect(isWarmupDisabled({ SVELKA_NO_WARMUP: "off" })).toBe(true);
		expect(isWarmupDisabled({})).toBe(false);
		expect(isWarmupDisabled({ SVELKA_NO_WARMUP: "0" })).toBe(false);
	});
});
