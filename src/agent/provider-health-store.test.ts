import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import {
	loadPersistedHealth,
	savePersistedHealth,
	type PersistedEntry,
} from "./provider-health-store.ts";

// Unique per process: a fixed /tmp path collides with a concurrent peer run.
const PATH = `/tmp/svelka-health-store.test-${process.pid}.json`;

function entry(overrides: Partial<PersistedEntry> = {}): PersistedEntry {
	return {
		provider: "deepseek",
		unhealthyUntil: Date.now() + 60_000,
		kind: "quota_exhausted",
		strikes: 1,
		lastReason: "insufficient_quota",
		...overrides,
	};
}

describe("provider-health-store", () => {
	beforeEach(() => {
		process.env.SVELKA_PROVIDER_HEALTH_STORE = PATH;
		try {
			rmSync(PATH);
		} catch {}
	});
	afterEach(() => {
		delete process.env.SVELKA_PROVIDER_HEALTH_STORE;
		try {
			rmSync(PATH);
		} catch {}
	});

	test("explicit empty env disables persistence", () => {
		process.env.SVELKA_PROVIDER_HEALTH_STORE = "";
		savePersistedHealth([entry()]);
		expect(loadPersistedHealth()).toEqual([]);
	});

	test("a still-active outage survives a save/load round-trip (restart)", () => {
		const now = 1_000_000;
		savePersistedHealth([entry({ unhealthyUntil: now + 4 * 86_400_000 })], now);
		const loaded = loadPersistedHealth(now + 60_000);
		expect(loaded).toHaveLength(1);
		expect(loaded[0]!.provider).toBe("deepseek");
		expect(loaded[0]!.kind).toBe("quota_exhausted");
	});

	test("an elapsed outage is pruned on load (recovers after restart)", () => {
		const now = 1_000_000;
		savePersistedHealth([entry({ unhealthyUntil: now + 30_000 })], now);
		// Restart well past the cool-down: the dead key is forgotten.
		expect(loadPersistedHealth(now + 60_000)).toEqual([]);
	});

	test("a corrupt store yields a clean slate, never throws", () => {
		// Write junk directly.
		require("node:fs").writeFileSync(PATH, "{not json");
		expect(() => loadPersistedHealth()).not.toThrow();
		expect(loadPersistedHealth()).toEqual([]);
	});
});
