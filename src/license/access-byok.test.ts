// Open-source BYOK access tests:
// Local coding and local Pro features remain unlocked under Apache-2.0 without
// requiring a trial clock or paid coding subscription, while explicit provider
// keys, account gateway sessions, and optional paid cloud tokens still report
// their specific access reason cleanly.

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCodingAccess } from "./access.ts";
import { canUseProFeature } from "./entitlements.ts";
import { saveKeystoreKey } from "../provider/keystore.ts";
import { ensureTrialStarted } from "./trial.ts";

function tempHome(): string {
	return mkdtempSync(join(tmpdir(), "byok-test-"));
}

const NOW = Math.floor(Date.now() / 1000);

describe("resolveCodingAccess (Open-Source BYOK)", () => {
	it("BYOK key for the active provider reports reason byok_key", () => {
		const home = tempHome();
		try {
			saveKeystoreKey("deepseek", "sk-test-123", home);
			const access = resolveCodingAccess(NOW, home, {
				env: { SVELKA_PROVIDER: "deepseek" },
			});
			expect(access.allowed).toBe(true);
			expect(access.reason).toBe("byok_key");
			expect(access.tier).toBe("free");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("all local Pro capabilities and coding stay unlocked regardless of trial clock", () => {
		const home = tempHome();
		try {
			ensureTrialStarted(NOW, home);
			const FUTURE_EXPIRED = NOW + 15 * 86400;
			const expiredTrialAccess = resolveCodingAccess(FUTURE_EXPIRED, home, {
				env: { SVELKA_PROVIDER: "deepseek" },
			});
			expect(expiredTrialAccess.allowed).toBe(true);
			expect(expiredTrialAccess.reason).toBe("open_source");
			expect(canUseProFeature(expiredTrialAccess.tier, "best_of_n")).toBe(true);
			expect(canUseProFeature("coding", "best_of_n")).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("custom base-url routing (gateway via env) is NOT overridden as byok_key", () => {
		const home = tempHome();
		try {
			saveKeystoreKey("openai", "sk-test-123", home);
			const access = resolveCodingAccess(NOW, home, {
				env: {
					SVELKA_PROVIDER: "openai",
					OPENAI_BASE_URL: "https://custom.example/v1",
				},
			});
			expect(access.allowed).toBe(true);
			expect(access.reason).toBe("open_source");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
