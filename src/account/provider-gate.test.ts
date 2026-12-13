// Provider access gate tests (CONTRACT 10/11/12/28/43): entitlement gates the
// gateway route with explicit errors and NO silent substitution; BYOK stays
// ungated by Pistachio Pro.

import { describe, expect, test } from "bun:test";
import { decideProviderAccess } from "./provider-gate.ts";
import { PRO_ENT, PRO_SUB } from "./test-gateway.ts";
import type { AccountSnapshot } from "./types.ts";

const proAccount: AccountSnapshot = {
	identity: { accountId: "u" },
	subscription: PRO_SUB, // active pro
	entitlements: PRO_ENT, // providerAccess: anthropic, deepseek
	source: "gateway",
	fetchedAt: Date.now(),
};

describe("[10] gateway route — forbidden provider is an explicit error, never a fallback", () => {
	test("an entitled gateway provider is allowed", () => {
		const d = decideProviderAccess({ providerType: "anthropic", viaGateway: true, account: proAccount });
		expect(d.allowed).toBe(true);
		if (d.allowed) expect(d.route).toBe("gateway");
	});

	test("a NON-entitled gateway provider returns forbidden + a clear message, no substitution", () => {
		const d = decideProviderAccess({
			providerType: "nvidia",
			viaGateway: true,
			account: proAccount,
			providerLabel: "NVIDIA NIM",
		});
		expect(d.allowed).toBe(false);
		if (!d.allowed) {
			expect(d.reason.kind).toBe("forbidden");
			expect(d.message).toContain("NVIDIA NIM");
			expect(d.message).toContain("does not include");
			// The decision offers NO alternative provider — the caller cannot silently reroute.
			expect(Object.keys(d)).not.toContain("fallbackProvider");
		}
	});

	test("gateway route without an account → unauthenticated (login required)", () => {
		const d = decideProviderAccess({ providerType: "anthropic", viaGateway: true, account: null });
		expect(d.allowed).toBe(false);
		if (!d.allowed) expect(d.reason.kind).toBe("unauthenticated");
	});

	test("an inactive subscription forbids the gateway provider with subscription_inactive", () => {
		const past: AccountSnapshot = { ...proAccount, subscription: { plan: "pro", status: "past_due" } };
		const d = decideProviderAccess({ providerType: "anthropic", viaGateway: true, account: past });
		expect(d.allowed).toBe(false);
		if (!d.allowed) expect(d.reason.kind).toBe("subscription_inactive");
	});
});

describe("[12/43] BYOK route is not gated by Pistachio Pro", () => {
	test("a BYOK provider request is allowed even with no account", () => {
		const d = decideProviderAccess({ providerType: "nvidia", viaGateway: false, account: null });
		expect(d.allowed).toBe(true);
		if (d.allowed) expect(d.route).toBe("byok");
	});

	test("a BYOK request is allowed even for a provider the plan would forbid on the gateway", () => {
		// nvidia is NOT in PRO_ENT.providerAccess, but BYOK uses the user's own key.
		const d = decideProviderAccess({ providerType: "nvidia", viaGateway: false, account: proAccount });
		expect(d.allowed).toBe(true);
		if (d.allowed) expect(d.route).toBe("byok");
	});
});
