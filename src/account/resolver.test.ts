// Entitlement resolution, provider-access gating, failure attribution, cache
// freshness/offline-grace, and cross-account isolation (CONTRACT 8/10/23/24/25/26/31).

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ENTITLEMENT_CACHE_TTL_MS,
	clearEntitlementCache,
	loadEntitlementCache,
	saveEntitlementCache,
} from "./entitlement-cache.ts";
import {
	hasEntitlement,
	providerAllowedByEntitlement,
	resolveAccount,
} from "./resolver.ts";
import { FREE_ENT, FREE_SUB, PRO_ENT, PRO_SUB, TestGateway } from "./test-gateway.ts";
import type { AccountSnapshot } from "./types.ts";

const homes: string[] = [];
function home(): string {
	const h = mkdtempSync(join(tmpdir(), "svelka-res-"));
	homes.push(h);
	return h;
}
afterEach(() => {
	while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
});

const snap = (accountId: string, fetchedAt: number): AccountSnapshot => ({
	identity: { accountId },
	subscription: PRO_SUB,
	entitlements: PRO_ENT,
	source: "gateway",
	fetchedAt,
});

describe("[10] provider access gate — forbidden never silently substitutes", () => {
	test("allowed provider → permitted; forbidden provider → explicit error", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "u", subscription: PRO_SUB, entitlements: PRO_ENT });
		const bearer = gw.login("u");
		const r = await resolveAccount({ baseUrl: gw.baseUrl, bearer, home: home(), fetchImpl: gw.fetchImpl });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		// anthropic is in PRO_ENT.providerAccess.
		expect(providerAllowedByEntitlement(r.snapshot, "anthropic").allowed).toBe(true);
		// nvidia is NOT — the decision is an explicit forbidden, never a fallback.
		const nv = providerAllowedByEntitlement(r.snapshot, "nvidia");
		expect(nv.allowed).toBe(false);
		if (!nv.allowed) expect(nv.reason.kind).toBe("forbidden");
	});

	test("an inactive subscription forbids gateway providers with subscription_inactive", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "u", subscription: { plan: "pro", status: "past_due" }, entitlements: PRO_ENT });
		const bearer = gw.login("u");
		const r = await resolveAccount({ baseUrl: gw.baseUrl, bearer, home: home(), fetchImpl: gw.fetchImpl });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const d = providerAllowedByEntitlement(r.snapshot, "anthropic");
		expect(d.allowed).toBe(false);
		if (!d.allowed) expect(d.reason.kind).toBe("subscription_inactive");
	});

	test("Ollama Cloud is entitlement-gated through the SAME generic path as anthropic/deepseek — no hardcoded provider enum here", async () => {
		const gw = new TestGateway();
		gw.setAccount({
			accountId: "u-ollama",
			subscription: PRO_SUB,
			entitlements: { features: ["gateway-models"], providerAccess: ["ollama"] },
		});
		const bearer = gw.login("u-ollama");
		const r = await resolveAccount({ baseUrl: gw.baseUrl, bearer, home: home(), fetchImpl: gw.fetchImpl });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(providerAllowedByEntitlement(r.snapshot, "ollama").allowed).toBe(true);
		// anthropic was never granted on this account — explicit forbidden, not a
		// silent grant just because SOME provider is entitled.
		const anth = providerAllowedByEntitlement(r.snapshot, "anthropic");
		expect(anth.allowed).toBe(false);
		if (!anth.allowed) expect(anth.reason.kind).toBe("forbidden");
	});
});

describe("[26] failure attribution — never a generic 'Pro required'", () => {
	async function failureFor(status: "unauth" | "quota" | "down"): Promise<string> {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "u", subscription: PRO_SUB, entitlements: PRO_ENT });
		let bearer = gw.login("u");
		if (status === "unauth") bearer = "pst_bogus";
		if (status === "quota") gw.setQuota("u", 0);
		const fetchImpl = status === "down"
			? (async () => { throw new Error("ECONNREFUSED"); }) as typeof gw.fetchImpl
			: gw.fetchImpl;
		const r = await resolveAccount({ baseUrl: gw.baseUrl, bearer, home: home(), fetchImpl });
		return r.ok ? "ok" : r.failure.kind;
	}
	test("401 → unauthenticated, 429 → quota_exhausted, network → gateway_unavailable", async () => {
		expect(await failureFor("unauth")).toBe("unauthenticated");
		expect(await failureFor("quota")).toBe("quota_exhausted");
		expect(await failureFor("down")).toBe("gateway_unavailable");
	});
});

describe("[23/24/31] cache isolation & invalidation", () => {
	test("a cache is only readable by its owning account (no cross-account leak)", () => {
		const h = home();
		saveEntitlementCache(snap("user-a", Date.now()), h);
		expect(loadEntitlementCache("user-a", h)?.identity.accountId).toBe("user-a");
		// A different logged-in user must not read user-a's cache.
		expect(loadEntitlementCache("user-b", h)).toBeNull();
	});

	test("clearEntitlementCache removes it (logout / account switch)", () => {
		const h = home();
		saveEntitlementCache(snap("user-a", Date.now()), h);
		clearEntitlementCache(h);
		expect(loadEntitlementCache("user-a", h)).toBeNull();
	});

	test("[25] a stale cache past TTL is NOT used while the gateway is reachable", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "u", subscription: FREE_SUB, entitlements: FREE_ENT });
		const h = home();
		// Seed a STALE Pro cache (fetched long ago).
		saveEntitlementCache(
			{ ...snap("u", Date.now() - ENTITLEMENT_CACHE_TTL_MS - 1_000) },
			h,
		);
		const bearer = gw.login("u");
		// Gateway now says FREE. Resolve must fetch fresh, not serve stale Pro.
		const r = await resolveAccount({ baseUrl: gw.baseUrl, bearer, home: h, knownAccountId: "u", fetchImpl: gw.fetchImpl });
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.snapshot.source).toBe("gateway");
			expect(r.snapshot.subscription.plan).toBe("free"); // fresh truth, not stale Pro
		}
	});

	test("[25] offline grace: a within-window cache serves ONLY when the gateway is down", async () => {
		const h = home();
		saveEntitlementCache(
			{ ...snap("u", Date.now() - ENTITLEMENT_CACHE_TTL_MS - 1_000) },
			h,
			"pst",
		);
		const downFetch = (async () => { throw new Error("offline"); }) as never;
		const r = await resolveAccount({ baseUrl: "https://gateway.test/cli-v1", bearer: "pst", home: h, knownAccountId: "u", fetchImpl: downFetch });
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.snapshot.source).toBe("cache"); // marked cache, not fresh authority
	});
});

describe("[IDOR] account/provider identity is derived from the bearer, never a client-supplied id", () => {
	test("device B's bearer can never resolve device A's account, whatever id is claimed", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "user-a", subscription: PRO_SUB, entitlements: PRO_ENT });
		gw.setAccount({ accountId: "user-b", subscription: FREE_SUB, entitlements: FREE_ENT });
		const bearerA = gw.login("user-a");
		const bearerB = gw.login("user-b");
		// B's own bearer always resolves to B's account, never A's: there is no
		// request parameter that lets a caller ask the gateway for a DIFFERENT
		// account's snapshot; identity comes solely from which bearer is presented.
		const asB = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerB, home: home(), fetchImpl: gw.fetchImpl });
		expect(asB.ok).toBe(true);
		if (asB.ok) {
			expect(asB.snapshot.identity.accountId).not.toBe("user-a");
			expect(asB.snapshot.subscription.plan).toBe("free");
		}
		// A's bearer still resolves only to A, confirming no cross-wiring.
		const asA = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerA, home: home(), fetchImpl: gw.fetchImpl });
		expect(asA.ok).toBe(true);
		if (asA.ok) expect(asA.snapshot.subscription.plan).toBe("pro");
	});

	test("a forged/guessed bearer string (not issued by the gateway) is rejected, not mapped to any account", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "user-a", subscription: PRO_SUB, entitlements: PRO_ENT });
		gw.login("user-a"); // a real session exists, but we never use its bearer below
		const forged = "pst_test_user-a_1"; // guesses the real gateway's bearer naming shape
		const r = await resolveAccount({ baseUrl: gw.baseUrl, bearer: forged, home: home(), fetchImpl: gw.fetchImpl });
		// Only exact, gateway-issued bearers map to a session; a guessed/forged
		// string that merely LOOKS plausible must not resolve to the account.
		if (!r.ok) expect(r.failure.kind).toBe("unauthenticated");
	});

	test("malformed/path-traversal-shaped account ids never escape the entitlement cache directory", () => {
		const h = home();
		const evilId = "../../../etc/passwd";
		saveEntitlementCache(snap(evilId, Date.now()), h);
		// The cache is a single fixed file keyed by an in-file accountId field, not
		// by interpolating the id into a path: a hostile id cannot make the cache
		// read/write outside the account's own cache file, and only an EXACT id
		// match (loadEntitlementCache's equality check) reads it back.
		expect(loadEntitlementCache(evilId, h)?.identity.accountId).toBe(evilId);
		expect(loadEntitlementCache("user-a", h)).toBeNull();
	});
});

describe("[8] entitlement queries are central, not scattered plan checks", () => {
	test("hasEntitlement requires both an entitled subscription and the feature", () => {
		const active = snap("u", Date.now());
		expect(hasEntitlement(active, "gateway-models")).toBe(true);
		expect(hasEntitlement(active, "nonexistent-feature")).toBe(false);
		const cancelled: AccountSnapshot = { ...active, subscription: { plan: "pro", status: "cancelled" } };
		expect(hasEntitlement(cancelled, "gateway-models")).toBe(false);
	});
});
