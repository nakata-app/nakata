import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
	isRateLimitError,
	classifyFailure,
	parseRetryAfterMs,
	recordProviderFailure,
	recordProviderSuccess,
	isProviderHealthy,
	resetProviderHealth,
} from "./provider-health.ts";
import {
	captureHealthEvents,
	stopCapturingHealthEvents,
	type HealthEvent,
} from "./provider-health-log.ts";

describe("provider-health", () => {
	// These tests assert on the CODE's default cool-down windows (60s rate-limit,
	// 6h quota). The operator can override those via env (.zshrc sets a 4-day quota
	// window and a persistent store on this machine), which would make the fixed-
	// time assertions below non-hermetic and flaky. Neutralize the health env for
	// the duration of each test, then restore it, so the suite tests the code, not
	// the ambient shell.
	const HEALTH_ENV = [
		"SVELKA_PROVIDER_QUOTA_COOLDOWN_MS",
		"SVELKA_PROVIDER_COOLDOWN_MS",
		"SVELKA_PROVIDER_HEALTH_STORE",
		"SVELKA_PROVIDER_HEALTH_LOG",
	] as const;
	let savedEnv: Record<string, string | undefined> = {};
	beforeEach(() => {
		savedEnv = {};
		for (const k of HEALTH_ENV) {
			savedEnv[k] = process.env[k];
			delete process.env[k];
		}
		resetProviderHealth();
	});
	afterEach(() => {
		for (const k of HEALTH_ENV) {
			if (savedEnv[k] === undefined) delete process.env[k];
			else process.env[k] = savedEnv[k];
		}
	});

	test("isRateLimitError detects 429 / quota shapes, ignores transient errors", () => {
		expect(isRateLimitError({ status: 429 })).toBe(true);
		expect(isRateLimitError({ statusCode: 429 })).toBe(true);
		expect(isRateLimitError(new Error("Rate limit exceeded"))).toBe(true);
		expect(isRateLimitError(new Error("insufficient_quota"))).toBe(true);
		expect(isRateLimitError(new Error("429 Too Many Requests"))).toBe(true);
		// NOT rate limits: a 500, a network blip, undefined.
		expect(isRateLimitError({ status: 500 })).toBe(false);
		expect(isRateLimitError(new Error("socket hang up"))).toBe(false);
		expect(isRateLimitError(undefined)).toBe(false);
	});

	test("classifyFailure separates rate-limit from quota exhaustion", () => {
		expect(classifyFailure({ status: 429 })).toBe("rate_limit");
		expect(classifyFailure(new Error("too many requests"))).toBe("rate_limit");
		expect(classifyFailure({ status: 402 })).toBe("quota_exhausted");
		expect(classifyFailure(new Error("insufficient_quota"))).toBe("quota_exhausted");
		expect(classifyFailure(new Error("insufficient balance"))).toBe("quota_exhausted");
		expect(classifyFailure(new Error("payment required"))).toBe("quota_exhausted");
		// Ollama Cloud plan-gating phrasings are quota-class (do not retry hourly).
		expect(classifyFailure(new Error("model requires a paid plan"))).toBe("quota_exhausted");
		expect(classifyFailure(new Error("upgrade to continue"))).toBe("quota_exhausted");
		expect(classifyFailure(new Error("usage limit reached"))).toBe("quota_exhausted");
		expect(classifyFailure(new Error("socket hang up"))).toBe("other");
	});

	test("a rate-limit failure sidelines the provider for the cool-down window", () => {
		const now = 1_000_000;
		expect(isProviderHealthy("deepseek", now)).toBe(true);
		recordProviderFailure("deepseek", { status: 429 }, now);
		// Still within cool-down => unhealthy.
		expect(isProviderHealthy("deepseek", now + 1_000)).toBe(false);
	});

	test("QUOTA exhaustion sidelines FAR longer than a rate-limit (the 4-day-key case)", () => {
		const now = 1_000_000;
		recordProviderFailure("deepseek", new Error("insufficient_quota"), now);
		// A rate-limit would have recovered after ~1 min; quota must NOT.
		expect(isProviderHealthy("deepseek", now + 2 * 60_000)).toBe(false);
		expect(isProviderHealthy("deepseek", now + 60 * 60_000)).toBe(false); // 1h: still down
		// Past the multi-hour default window it recovers.
		expect(isProviderHealthy("deepseek", now + 7 * 60 * 60_000)).toBe(true);
	});

	test("a transient (non-rate-limit) failure does NOT sideline the provider", () => {
		const now = 1_000_000;
		recordProviderFailure("openai", new Error("500 server error"), now);
		expect(isProviderHealthy("openai", now + 1_000)).toBe(true);
	});

	test("provider recovers automatically once the cool-down elapses", () => {
		const now = 1_000_000;
		recordProviderFailure("deepseek", { status: 429 }, now);
		expect(isProviderHealthy("deepseek", now + 1_000)).toBe(false);
		// Default cool-down is 60s; well past it the provider is healthy again.
		expect(isProviderHealthy("deepseek", now + 61_000)).toBe(true);
	});

	test("a success clears an elapsed cool-down", () => {
		const now = 1_000_000;
		recordProviderFailure("deepseek", { status: 429 }, now);
		recordProviderSuccess("deepseek", now + 61_000);
		expect(isProviderHealthy("deepseek", now + 61_001)).toBe(true);
	});

	test("parseRetryAfterMs reads the server's real wait from the message", () => {
		expect(parseRetryAfterMs("429: retry-after: 30")).toBe(30_000);
		expect(parseRetryAfterMs("rate limited, try again in 45s")).toBe(45_000);
		expect(parseRetryAfterMs("reset in 2m")).toBe(120_000);
		expect(parseRetryAfterMs("retry in 1h")).toBe(3_600_000);
		expect(parseRetryAfterMs("retry in 500ms")).toBe(500);
		expect(parseRetryAfterMs("generic error, no hint")).toBeUndefined();
	});

	test("HONOURS the server Retry-After over our guessed default", () => {
		const now = 3_000_000;
		// Server says wait 30s; a bare rate-limit default would be 60s.
		recordProviderFailure("deepseek", new Error("429 retry-after: 30"), now);
		expect(isProviderHealthy("deepseek", now + 29_000)).toBe(false);
		expect(isProviderHealthy("deepseek", now + 31_000)).toBe(true); // recovered exactly on server time
	});

	test("structured retryAfterMs hint wins over both message and default", () => {
		const now = 4_000_000;
		recordProviderFailure("openai", new Error("rate limit"), now, {
			retryAfterMs: 10_000,
		});
		expect(isProviderHealthy("openai", now + 9_000)).toBe(false);
		expect(isProviderHealthy("openai", now + 11_000)).toBe(true);
	});

	test("emits sidelined + recovered telemetry events", () => {
		const events: HealthEvent[] = [];
		captureHealthEvents(events);
		try {
			const now = 5_000_000;
			recordProviderFailure("deepseek", new Error("insufficient_quota"), now);
			// force the cool-down to elapse => recovered event on next health check
			isProviderHealthy("deepseek", now + 7 * 60 * 60_000);

			const sidelined = events.find((e) => e.event === "sidelined");
			expect(sidelined?.provider).toBe("deepseek");
			expect(sidelined?.kind).toBe("quota_exhausted");
			expect((sidelined?.cooldownMs ?? 0) > 60_000).toBe(true);
			expect(events.some((e) => e.event === "recovered")).toBe(true);
		} finally {
			stopCapturingHealthEvents();
		}
	});

	test("cool-down window is configurable via env", () => {
		const prev = process.env.SVELKA_PROVIDER_COOLDOWN_MS;
		process.env.SVELKA_PROVIDER_COOLDOWN_MS = "5000";
		try {
			const now = 2_000_000;
			recordProviderFailure("gemini", { status: 429 }, now);
			expect(isProviderHealthy("gemini", now + 4_000)).toBe(false);
			expect(isProviderHealthy("gemini", now + 6_000)).toBe(true);
		} finally {
			if (prev === undefined) delete process.env.SVELKA_PROVIDER_COOLDOWN_MS;
			else process.env.SVELKA_PROVIDER_COOLDOWN_MS = prev;
		}
	});
});
