// MANDATORY multi-device + entitlement E2E (CONTRACT 21/41/42). Two independent
// local clients (separate HOME dirs = separate credential stores) resolve the
// SAME gateway account through the REAL account client. Proves the core product
// promise: Pro belongs to the account, works on a clean second client, sessions
// are independently revocable, and plan changes propagate — all without copying
// keys.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	hasEntitlement,
	providerAllowedByEntitlement,
	resolveAccount,
} from "./resolver.ts";
import { FREE_ENT, FREE_SUB, PRO_ENT, PRO_SUB, TestGateway } from "./test-gateway.ts";

const homes: string[] = [];
function freshClientHome(): string {
	const h = mkdtempSync(join(tmpdir(), "svelka-acct-"));
	homes.push(h);
	return h;
}
afterEach(() => {
	while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
});

describe("[21] multi-device — Pro belongs to the account, not the machine", () => {
	test("Computer A and a CLEAN Computer B resolve the same account Pro entitlement", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "user-x", email: "x@example.com", subscription: PRO_SUB, entitlements: PRO_ENT });

		// Computer A: login (independent device session) + resolve.
		const homeA = freshClientHome();
		const bearerA = gw.login("user-x");
		const a = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerA, home: homeA, fetchImpl: gw.fetchImpl });
		expect(a.ok).toBe(true);
		if (!a.ok) return;

		// Computer B: a CLEAN client (different HOME, different bearer) logs into
		// the SAME account. No file/key copied from A.
		const homeB = freshClientHome();
		const bearerB = gw.login("user-x");
		const b = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerB, home: homeB, fetchImpl: gw.fetchImpl });
		expect(b.ok).toBe(true);
		if (!b.ok) return;

		// Session isolation: distinct device credentials…
		expect(bearerA).not.toBe(bearerB);
		// …but the SAME account identity and entitlements.
		expect(a.snapshot.identity.accountId).toBe(b.snapshot.identity.accountId);
		expect(b.snapshot.subscription.plan).toBe("pro");
		expect(hasEntitlement(b.snapshot, "gateway-models")).toBe(true);
		expect(providerAllowedByEntitlement(b.snapshot, "anthropic").allowed).toBe(true);
	});

	test("[18/22] revoking device A denies A but leaves B authorized", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "user-x", subscription: PRO_SUB, entitlements: PRO_ENT });
		const homeA = freshClientHome();
		const homeB = freshClientHome();
		const bearerA = gw.login("user-x");
		const bearerB = gw.login("user-x");
		// Both authorized first (fills each cache).
		expect((await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerA, home: homeA, fetchImpl: gw.fetchImpl })).ok).toBe(true);
		expect((await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerB, home: homeB, fetchImpl: gw.fetchImpl })).ok).toBe(true);

		// Central revoke of A's session only.
		gw.revokeSession(bearerA);

		// A: forced refresh → revoked, and its stale cache is cleared (no lingering Pro).
		const a2 = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerA, home: homeA, knownAccountId: "user-x", forceRefresh: true, fetchImpl: gw.fetchImpl });
		expect(a2.ok).toBe(false);
		if (!a2.ok) expect(a2.failure.kind).toBe("revoked");

		// B: still fully authorized.
		const b2 = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerB, home: homeB, knownAccountId: "user-x", forceRefresh: true, fetchImpl: gw.fetchImpl });
		expect(b2.ok).toBe(true);
		if (b2.ok) expect(b2.snapshot.subscription.plan).toBe("pro");
	});

	test("[19/20] plan changes propagate to BOTH devices on refresh", async () => {
		const gw = new TestGateway();
		gw.setAccount({ accountId: "user-x", subscription: FREE_SUB, entitlements: FREE_ENT });
		const homeA = freshClientHome();
		const homeB = freshClientHome();
		const bearerA = gw.login("user-x");
		const bearerB = gw.login("user-x");
		const a1 = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerA, home: homeA, fetchImpl: gw.fetchImpl });
		expect(a1.ok && a1.snapshot.subscription.plan).toBe("free");

		// Central upgrade Free → Pro.
		gw.setSubscription("user-x", PRO_SUB, PRO_ENT);

		// Both devices resolve the upgrade on a forced refresh (no re-login).
		const a2 = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerA, home: homeA, knownAccountId: "user-x", forceRefresh: true, fetchImpl: gw.fetchImpl });
		const b2 = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerB, home: homeB, knownAccountId: "user-x", forceRefresh: true, fetchImpl: gw.fetchImpl });
		expect(a2.ok && a2.snapshot.subscription.plan).toBe("pro");
		expect(b2.ok && b2.snapshot.subscription.plan).toBe("pro");

		// Central cancellation → Pro entitlements disappear on next refresh.
		gw.setSubscription("user-x", { plan: "pro", status: "cancelled" }, PRO_ENT);
		const a3 = await resolveAccount({ baseUrl: gw.baseUrl, bearer: bearerA, home: homeA, knownAccountId: "user-x", forceRefresh: true, fetchImpl: gw.fetchImpl });
		expect(a3.ok).toBe(true);
		if (a3.ok) {
			expect(hasEntitlement(a3.snapshot, "gateway-models")).toBe(false); // status not entitled
			expect(providerAllowedByEntitlement(a3.snapshot, "anthropic").allowed).toBe(false);
		}
	});
});
