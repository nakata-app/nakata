import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	isProviderHealthy,
	parseRetryAfterMs,
	recordProviderFailure,
	recordProviderSuccess,
	resetProviderHealth,
} from "./provider-health.ts";
import {
	captureHealthEvents,
	stopCapturingHealthEvents,
	type HealthEvent,
} from "./provider-health-log.ts";

describe("GEN-031 provider recovery", () => {
	const HEALTH_ENV = [
		"SVELKA_PROVIDER_QUOTA_COOLDOWN_MS",
		"SVELKA_PROVIDER_COOLDOWN_MS",
		"SVELKA_PROVIDER_HEALTH_STORE",
		"SVELKA_PROVIDER_HEALTH_LOG",
	] as const;
	let savedEnv: Record<string, string | undefined> = {};
	const events: HealthEvent[] = [];

	beforeEach(() => {
		savedEnv = {};
		for (const key of HEALTH_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		resetProviderHealth();
		events.length = 0;
		captureHealthEvents(events);
	});

	afterEach(() => {
		stopCapturingHealthEvents();
		resetProviderHealth();
		for (const key of HEALTH_ENV) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	test("real API retry-after strings parse exactly (10/10)", () => {
		const now = Date.parse("2026-11-21T10:44:15Z");
		const cases: Array<[string, number, number?]> = [
			["retry-after: 30 seconds", 30_000],
			["retry after 120 seconds", 120_000],
			["retry after 5 minutes", 300_000],
			["Please try again in 1.5s", 1_500],
			["Please try again in 2.5 seconds", 2_500],
			["Please try again in 1m30s", 90_000],
			["Try again in 1h 2m 15s", 3_735_000],
			["Retry-After: 450ms", 450],
			["Retry-After: Wed, 21 Nov 2026 10:45:00 GMT", 45_000, now],
			["rate limit resets at 2026-11-21T10:46:30Z", 90_000, Date.parse("2026-11-21T10:45:00Z")],
		];
		for (const [message, expected, timestamp] of cases) {
			expect(parseRetryAfterMs(message, timestamp)).toBe(expected);
		}
		console.log(`GEN-031 provider health: retry-after accuracy ${cases.length}/${cases.length} (100%)`);
	});

	test("invalid, past and pathological hints are safe", () => {
		const now = Date.parse("2026-11-21T10:46:00Z");
		expect(parseRetryAfterMs("Retry-After: Wed, 21 Nov 2026 10:45:00 GMT", now)).toBeUndefined();
		expect(parseRetryAfterMs("rate limit resets at 2026-11-21T10:45:00Z", now)).toBeUndefined();
		expect(parseRetryAfterMs("retry after 999999999999999999999 seconds")).toBe(30 * 24 * 60 * 60_000);
		expect(parseRetryAfterMs("retry after 2.25")).toBe(2_250);
		expect(parseRetryAfterMs("retry after 2m 15s")).toBe(135_000);
		expect(parseRetryAfterMs("generic error, no hint")).toBeUndefined();
		console.log("GEN-031 provider health: safety checks 6/6");
	});

	test("inferred 429 cooldown escalates 1x -> 16x then caps", () => {
		const start = 10_000_000;
		const expected = [60_000, 120_000, 240_000, 480_000, 960_000, 960_000, 960_000];
		for (let i = 0; i < expected.length; i++) {
			const now = start + i * 1_000;
			recordProviderFailure("openai", new Error("429 rate limit"), now);
			expect(events.at(-1)?.event).toBe("sidelined");
			expect(events.at(-1)?.cooldownMs).toBe(expected[i]);
			expect(isProviderHealthy("openai", now + 1)).toBe(false);
		}
		console.log("GEN-031 provider health: strikes 60s -> 120s -> 240s -> 480s -> 960s (16x cap), 7/7");
	});

	test("server-provided waits win, and long-stale strikes reset", () => {
		const start = 20_000_000;
		recordProviderFailure("openai", new Error("429 rate limit"), start);
		recordProviderFailure("openai", new Error("429 rate limit"), start + 1_000);
		recordProviderFailure("openai", new Error("429 retry-after: 17 seconds"), start + 2_000);
		expect(events.at(-1)?.cooldownMs).toBe(17_000);
		expect(isProviderHealthy("openai", start + 2_000 + 16_999)).toBe(false);
		// A later observed 429, long after the last outage + 4 base windows,
		// must start at strike 1 instead of inheriting an ancient 16x penalty.
		const stale = start + 2_000 + 17_000 + 4 * 60_000 + 1;
		recordProviderFailure("openai", new Error("429 rate limit"), stale);
		expect(events.at(-1)?.cooldownMs).toBe(60_000);
		recordProviderFailure("openai", new Error("429 retry-after: 30s"), stale + 1_000, { retryAfterMs: 7_000 });
		expect(events.at(-1)?.cooldownMs).toBe(7_000);
		console.log("GEN-031 provider health: server hints 17s/7s honoured; stale strikes reset to 60s");
	});

	test("recordProviderFailure uses injected clock for absolute Retry-After", () => {
		const now = Date.parse("2026-11-21T10:44:15Z");
		recordProviderFailure("openai", new Error("429 Retry-After: Wed, 21 Nov 2026 10:45:00 GMT"), now);
		expect(events.at(-1)?.cooldownMs).toBe(45_000);
		const isoNow = Date.parse("2026-11-21T10:45:00Z");
		recordProviderFailure("gemini", new Error("429 rate limit resets at 2026-11-21T10:46:30Z"), isoNow);
		expect(events.at(-1)?.cooldownMs).toBe(90_000);
		console.log("GEN-031 provider health: deterministic absolute-clock recovery 2/2");
	});

	test("successful probe recovers a sidelined provider immediately", () => {
		const now = 30_000_000;
		recordProviderFailure("openai", new Error("429 rate limit"), now);
		expect(isProviderHealthy("openai", now + 1_000)).toBe(false);
		recordProviderSuccess("openai", now + 2_000);
		expect(isProviderHealthy("openai", now + 2_001)).toBe(true);
		expect(events.filter((e) => e.event === "recovered" && e.provider === "openai" && e.kind === "rate_limit")).toHaveLength(1);
		recordProviderSuccess("openai", now + 3_000);
		expect(events.filter((e) => e.event === "recovered")).toHaveLength(1);
		recordProviderFailure("openai", new Error("429 rate limit"), now + 4_000);
		expect(events.at(-1)?.cooldownMs).toBe(60_000);
		console.log("GEN-031 provider health: early recovery immediate, 1 recovered event, next strike 1x");
	});
});
