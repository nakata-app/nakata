import { describe, expect, it } from "bun:test";
import { isProviderHealthy, parseRetryAfterMs, recordProviderFailure, resetProviderHealth } from "./provider-health.ts";

describe("provider health cooldown hardening", () => {
	it("caps pathological Retry-After values parsed from provider messages", () => {
		expect(parseRetryAfterMs("retry after 999999999999999999999 seconds")).toBe(30 * 24 * 60 * 60_000);
	});

	it("does not let Infinity permanently sideline a provider", () => {
		resetProviderHealth();
		recordProviderFailure("openai", new Error("rate limit"), 1_000, {
			status: 429,
			retryAfterMs: Number.POSITIVE_INFINITY,
		});
		// Invalid structured input is ignored; the normal finite cooldown applies.
		expect(isProviderHealthy("openai", 1_000 + 60_001)).toBe(true);
		resetProviderHealth();
	});

	it("caps a huge finite structured Retry-After", () => {
		resetProviderHealth();
		recordProviderFailure("openai", new Error("rate limit"), 1_000, {
			status: 429,
			retryAfterMs: 10 ** 15,
		});
		expect(isProviderHealthy("openai", 1_000 + 30 * 24 * 60 * 60_000 - 1)).toBe(false);
		expect(isProviderHealthy("openai", 1_000 + 30 * 24 * 60 * 60_000 + 1)).toBe(true);
		resetProviderHealth();
	});
});
