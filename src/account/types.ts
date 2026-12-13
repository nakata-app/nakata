// Pistachio account / gateway entitlement model.
//
// This is the missing bridge between the existing OAuth auth layer (src/auth:
// PKCE login → pst_ bearer token) and the already-normalized provider registry.
// It makes the CORE ARCHITECTURAL SEPARATION explicit and typed, so no subsystem
// decodes a subscription name on its own and no local boolean is ever the
// authority:
//
//   AUTHENTICATION  who is the user?              → AccountIdentity
//   SESSION         how does this device auth?    → the pst_ bearer (src/auth)
//   SUBSCRIPTION    what plan is active?          → Subscription
//   ENTITLEMENTS    what does the plan grant?     → AccountEntitlements
//   PROVIDER ACCESS which providers are allowed?  → providerAccess
//   DEVICE STATE    which machines are authorized?→ gateway session (server-side)
//
// The gateway (nakata.app/cli-v1) is the source of truth. The CLI resolves this
// snapshot from the gateway with the bearer, caches it briefly for UX, and never
// treats a stale/local value as permanent Pro.

/** Who the user is (from the authenticated gateway account, not local guess). */
export interface AccountIdentity {
	/** Stable account id (safe to show/log; not a secret). */
	accountId: string;
	/** Display email/handle, when the gateway returns one. */
	email?: string;
}

/**
 * Commercial subscription status. Values mirror the gateway/billing model; the
 * CLI never invents statuses. `plan` is the entitlement key ("free"/"pro"/...),
 * `status` its lifecycle. Only `active`/`trialing`/`grace_period` grant paid
 * entitlements; the rest are treated as unentitled for gating.
 */
export interface Subscription {
	plan: string;
	status:
		| "active"
		| "trialing"
		| "grace_period"
		| "past_due"
		| "cancelled"
		| "expired"
		| "inactive"
		| "free";
}

/** Whether a subscription status currently grants its paid entitlements. */
export function subscriptionIsEntitled(sub: Subscription): boolean {
	return (
		sub.status === "active" ||
		sub.status === "trialing" ||
		sub.status === "grace_period"
	);
}

/**
 * The capabilities the current account/plan grants. First-class and generic so
 * future features can be gated, not only providers. The gateway is authoritative
 * for the contents; the CLI asks `hasEntitlement`/`providerAllowed`, never
 * `if (plan === "pro")` scattered everywhere.
 */
export interface AccountEntitlements {
	/** Feature flags the plan unlocks (e.g. "gateway-models", "team"). */
	features: string[];
	/** Provider types this account may invoke through the gateway
	 * (e.g. ["anthropic","deepseek"]). Empty = no gateway-managed providers. */
	providerAccess: string[];
	/** Optional usage limits surfaced for display (gateway enforces, not the CLI). */
	quotas?: Record<string, number>;
}

/**
 * A complete account snapshot resolved from the gateway with the device bearer.
 * `source` distinguishes a fresh gateway fetch from a short-lived cache, and
 * carries the account id the cache is keyed to so a different logged-in user can
 * never read another account's cached entitlements.
 */
export interface AccountSnapshot {
	identity: AccountIdentity;
	subscription: Subscription;
	entitlements: AccountEntitlements;
	/** Where this snapshot came from (diagnostics; never authoritative alone). */
	source: "gateway" | "cache";
	/** Epoch ms when fetched from the gateway. */
	fetchedAt: number;
}

/** The unauthenticated / no-account state. */
export interface NoAccount {
	authenticated: false;
}

export type AccountState = (AccountSnapshot & { authenticated: true }) | NoAccount;

/** Distinct gateway/auth failure kinds so the CLI never collapses everything
 * into "Pro required" (CONTRACT 26). */
export type GatewayFailure =
	| { kind: "unauthenticated" } // 401: no/invalid session → login required
	| { kind: "forbidden" } // 403: authenticated but not entitled
	| { kind: "quota_exhausted" } // 429: entitled but over quota
	| { kind: "subscription_inactive" } // account exists, plan not active
	| { kind: "gateway_unavailable"; detail?: string } // network/5xx: cannot refresh
	| { kind: "revoked" }; // device/session centrally revoked
