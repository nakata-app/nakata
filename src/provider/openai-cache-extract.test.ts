import { describe, expect, test } from "bun:test";

import { extractCacheHit } from "./openai.ts";

describe("extractCacheHit", () => {
	test("reads OpenAI-standard prompt_tokens_details.cached_tokens (evren gateway shape)", () => {
		const usage = {
			prompt_tokens: 2708,
			completion_tokens: 20,
			prompt_tokens_details: { cached_tokens: 2560, created_cache_tokens: 0 },
		};
		expect(extractCacheHit(usage)).toBe(2560);
	});

	test("reads legacy DeepSeek prompt_cache_hit_tokens shape", () => {
		const usage = {
			prompt_tokens: 100,
			completion_tokens: 10,
			prompt_cache_hit_tokens: 90,
			prompt_cache_miss_tokens: 10,
		};
		expect(extractCacheHit(usage)).toBe(90);
	});

	test("prefers OpenAI standard when both present", () => {
		const usage = {
			prompt_cache_hit_tokens: 1,
			prompt_tokens_details: { cached_tokens: 2 },
		};
		expect(extractCacheHit(usage)).toBe(2);
	});

	test("returns undefined when neither cache shape exists (providers without cache reporting)", () => {
		expect(extractCacheHit({ prompt_tokens: 5, completion_tokens: 5 })).toBeUndefined();
		expect(extractCacheHit(undefined)).toBeUndefined();
	});
});
