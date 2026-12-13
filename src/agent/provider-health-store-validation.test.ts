import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPersistedHealth } from "./provider-health-store.ts";

const previous = process.env.SVELKA_PROVIDER_HEALTH_STORE;
const dirs: string[] = [];
afterEach(() => {
	if (previous === undefined) delete process.env.SVELKA_PROVIDER_HEALTH_STORE;
	else process.env.SVELKA_PROVIDER_HEALTH_STORE = previous;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("provider health store validation", () => {
	it("drops forged provider/kind/strike/reason records instead of hydrating them", () => {
		const dir = mkdtempSync(join(tmpdir(), "provider-health-store-"));
		dirs.push(dir);
		const path = join(dir, "health.json");
		process.env.SVELKA_PROVIDER_HEALTH_STORE = path;
		const until = 10_000;
		writeFileSync(path, JSON.stringify([
			{ provider: "evil", unhealthyUntil: until, kind: "rate_limit", strikes: 1, lastReason: "x" },
			{ provider: "openai", unhealthyUntil: until, kind: "forged", strikes: 1, lastReason: "x" },
			{ provider: "openai", unhealthyUntil: until, kind: "rate_limit", strikes: -1, lastReason: "x" },
			{ provider: "openai", unhealthyUntil: until, kind: "rate_limit", strikes: 1, lastReason: "x".repeat(5000) },
			{ provider: "openai", unhealthyUntil: until, kind: "rate_limit", strikes: 2, lastReason: "ok" },
		]));
		expect(loadPersistedHealth(1_000)).toEqual([
			{ provider: "openai", unhealthyUntil: until, kind: "rate_limit", strikes: 2, lastReason: "ok" },
		]);
	});
});
