// Deterministic in-memory Pistachio gateway for tests (CONTRACT 40). It models
// accounts, per-account subscriptions/entitlements, and INDEPENDENT device
// sessions (bearer → account, each revocable on its own), then serves the same
// /whoami contract the real gateway does. Tests drive the REAL account client
// (fetchAccountSnapshot / resolveAccount) against this via the injected fetch —
// nothing is bypassed, and no real billing/network is touched.

import type { FetchImpl } from "./gateway-client.ts";
import type { AccountEntitlements, Subscription } from "./types.ts";

interface GwAccount {
	accountId: string;
	email?: string;
	subscription: Subscription;
	entitlements: AccountEntitlements;
	quotaRemaining?: number; // undefined = unlimited
}

interface GwSession {
	bearer: string;
	accountId: string;
	revoked: boolean;
}

export class TestGateway {
	readonly baseUrl = "https://gateway.test/cli-v1";
	private accounts = new Map<string, GwAccount>();
	private sessions = new Map<string, GwSession>();
	private seq = 0;

	/** Create/replace an account with a plan + entitlements. */
	setAccount(a: GwAccount): void {
		this.accounts.set(a.accountId, a);
	}

	/** Mint an INDEPENDENT device session (bearer) for an account — the
	 * multi-device primitive: two devices for one account get different bearers. */
	login(accountId: string): string {
		const bearer = `pst_test_${accountId}_${++this.seq}`;
		this.sessions.set(bearer, { bearer, accountId, revoked: false });
		return bearer;
	}

	/** Revoke ONE device session; other sessions of the same account survive. */
	revokeSession(bearer: string): void {
		const s = this.sessions.get(bearer);
		if (s) s.revoked = true;
	}

	/** Centrally change a plan (upgrade/cancel); all sessions see it next fetch. */
	setSubscription(accountId: string, sub: Subscription, ent?: AccountEntitlements): void {
		const a = this.accounts.get(accountId);
		if (!a) return;
		a.subscription = sub;
		if (ent) a.entitlements = ent;
	}

	setQuota(accountId: string, remaining: number): void {
		const a = this.accounts.get(accountId);
		if (a) a.quotaRemaining = remaining;
	}

	/** The injectable fetch the real client calls. Models the REAL gateway
	 * contract discovered live: GET <base>/models → { object, plan, data[] }.
	 * (Older /whoami-shaped mocks are still honored for the forward-compat path.) */
	fetchImpl: FetchImpl = async (url, init) => {
		const auth = init.headers.Authorization ?? "";
		const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
		const mk = (status: number, body: unknown) => ({
			status,
			ok: status >= 200 && status < 300,
			json: async () => body,
			text: async () => JSON.stringify(body),
		});

		const isModels = url.endsWith("/models");
		const isWhoami = url.endsWith("/whoami");
		if (!isModels && !isWhoami) return mk(404, { error: "not found" });
		const session = this.sessions.get(bearer);
		if (!session) return mk(401, { error: "unauthenticated" });
		if (session.revoked) return mk(410, { error: "revoked" }); // gone → revoked
		const account = this.accounts.get(session.accountId);
		if (!account) return mk(401, { error: "unknown account" });
		if (account.quotaRemaining !== undefined && account.quotaRemaining <= 0)
			return mk(429, { error: "quota exhausted" });

		// The REAL /models shape: plan + the entitled model list (data[].id). The
		// entitled model ids are derived from the account's providerAccess so the
		// snapshot mapper reconstructs the same provider entitlements.
		if (isModels) {
			const entitled = account.subscription.status === "active" ||
				account.subscription.status === "trialing" ||
				account.subscription.status === "grace_period";
			const data = entitled
				? account.entitlements.providerAccess.map((p) => ({
						id: p === "anthropic" ? "claude-sonnet-4-5" : `${p}-v4-pro`,
						object: "model",
						owned_by: p,
					}))
				: [];
			return mk(200, {
				object: "list",
				// Real backend now returns a stable opaque account_id (acct_...).
				// Deterministically derived from the account id so two accounts differ.
				account_id: `acct_${account.accountId}`,
				plan: entitled ? account.subscription.plan : "free",
				status: entitled ? "active" : "free",
				data,
			});
		}
		// Forward-compat /whoami shape (not served by the real gateway today).
		return mk(200, {
			account: { id: account.accountId, email: account.email },
			subscription: account.subscription,
			entitlements: account.entitlements,
		});
	};
}

/** Convenience entitlement presets. */
export const FREE_ENT: AccountEntitlements = { features: [], providerAccess: [] };
export const PRO_ENT: AccountEntitlements = {
	features: ["gateway-models", "higher-context"],
	providerAccess: ["anthropic", "deepseek"],
};
export const PRO_SUB: Subscription = { plan: "pro", status: "active" };
export const FREE_SUB: Subscription = { plan: "free", status: "free" };
