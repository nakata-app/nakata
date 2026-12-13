// REAL gateway contract validation (CONTRACT B). The nakata.app subscription/
// entitlement contract was probed LIVE (2026-08) with the authenticated device
// bearer. Findings (secret-free):
//
//   GET /cli-v1/whoami        → 404   (does NOT exist)
//   GET /cli-v1/account       → 404
//   GET /cli-v1/me            → 404
//   GET /cli-v1/subscription  → 404
//   GET /cli-v1/entitlements  → 404
//   GET /cli-v1/models        → 200   ← the canonical account/entitlement source
//     { "object": "list", "plan": "pro",
//       "data": [ { "id": "deepseek-v4-flash", "object": "model", "owned_by": … },
//                 { "id": "deepseek-v4-pro",   … } ] }
//
// So subscription = `plan`, provider/model access = `data[].id`. There is no
// separate whoami; account identity/email/expiry are NOT in this response. This
// test pins the client to the ACTUAL shape captured live so a regression that
// re-introduces the imaginary /whoami schema fails.

import { describe, expect, test } from "bun:test";
import { snapshotFromModelsResponse } from "./gateway-client.ts";
import { providerAllowedByEntitlement } from "./resolver.ts";
import { subscriptionIsEntitled } from "./types.ts";

// The EXACT body captured from the live gateway (values verbatim; the account
// under test resolved plan=pro with these two entitled model ids).
const LIVE_PRO_MODELS_RESPONSE = {
	object: "list",
	plan: "pro",
	data: [
		{ id: "deepseek-v4-flash", object: "model", owned_by: "deepseek" },
		{ id: "deepseek-v4-pro", object: "model", owned_by: "deepseek" },
	],
};

describe("[B] the real /cli-v1/models contract maps to an entitled snapshot", () => {
	test("plan=pro → active subscription with gateway-models feature", () => {
		const snap = snapshotFromModelsResponse(LIVE_PRO_MODELS_RESPONSE, 1_000);
		expect(snap.subscription.plan).toBe("pro");
		expect(snap.subscription.status).toBe("active");
		expect(subscriptionIsEntitled(snap.subscription)).toBe(true);
		expect(snap.entitlements.features).toContain("gateway-models");
	});

	test("data[].id → entitled provider access (deepseek from the live model ids)", () => {
		const snap = snapshotFromModelsResponse(LIVE_PRO_MODELS_RESPONSE, 1_000);
		expect(snap.entitlements.providerAccess).toContain("deepseek");
		// The provider gate answers correctly from the real entitlement list.
		expect(providerAllowedByEntitlement(snap, "deepseek").allowed).toBe(true);
		// A provider NOT in the entitled list is forbidden (no silent access).
		const forbidden = providerAllowedByEntitlement(snap, "nvidia");
		expect(forbidden.allowed).toBe(false);
		if (!forbidden.allowed) expect(forbidden.reason.kind).toBe("forbidden");
	});

	test("entitled model count is captured for display (quota metadata)", () => {
		const snap = snapshotFromModelsResponse(LIVE_PRO_MODELS_RESPONSE, 1_000);
		expect(snap.entitlements.quotas?.entitledModels).toBe(2);
	});

	test("a free plan response → no gateway providers, not entitled", () => {
		const free = { object: "list", plan: "free", data: [] };
		const snap = snapshotFromModelsResponse(free, 1_000);
		expect(snap.subscription.plan).toBe("free");
		expect(subscriptionIsEntitled(snap.subscription)).toBe(false);
		expect(snap.entitlements.providerAccess).toEqual([]);
		expect(providerAllowedByEntitlement(snap, "deepseek").allowed).toBe(false);
	});

	test("an anthropic model id maps to the anthropic provider", () => {
		const body = {
			object: "list",
			plan: "pro",
			data: [{ id: "claude-sonnet-4-5", object: "model", owned_by: "anthropic" }],
		};
		const snap = snapshotFromModelsResponse(body, 1_000);
		expect(snap.entitlements.providerAccess).toContain("anthropic");
	});
});

describe("[5/9] real account_id closes the same-plan isolation gap", () => {
	test("two Pro accounts with the same plan map to DIFFERENT account_id", () => {
		const x = snapshotFromModelsResponse(
			{ object: "list", account_id: "acct_x111", plan: "pro", status: "active", data: [{ id: "deepseek-v4-pro", object: "model", owned_by: "deepseek" }] },
			1_000,
		);
		const y = snapshotFromModelsResponse(
			{ object: "list", account_id: "acct_y222", plan: "pro", status: "active", data: [{ id: "deepseek-v4-pro", object: "model", owned_by: "deepseek" }] },
			1_000,
		);
		expect(x.identity.accountId).toBe("acct_x111");
		expect(y.identity.accountId).toBe("acct_y222");
		// Same plan, but distinct identities → distinct cache keys, no leak.
		expect(x.identity.accountId).not.toBe(y.identity.accountId);
	});

	test("a missing account_id falls back to a plan-scoped placeholder (older deploy)", () => {
		const snap = snapshotFromModelsResponse(
			{ object: "list", plan: "pro", status: "active", data: [] },
			1_000,
		);
		// No real id → placeholder; documented limitation for pre-deploy gateways.
		expect(snap.identity.accountId).toBe("gateway:pro");
	});

	test("the gateway status field is authoritative when present", () => {
		const past = snapshotFromModelsResponse(
			{ object: "list", account_id: "acct_z", plan: "pro", status: "past_due", data: [] },
			1_000,
		);
		// status from the gateway overrides the plan-name heuristic.
		expect(past.subscription.status).toBe("past_due");
		expect(subscriptionIsEntitled(past.subscription)).toBe(false);
	});
});
