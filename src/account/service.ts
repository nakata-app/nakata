// Account service — the one entry the CLI surfaces (login/whoami/logout, and
// later provider gating) call. It bridges the existing auth token store
// (src/auth) to the entitlement resolver, so every surface resolves account
// state through the SAME path (CONTRACT 19/45) rather than re-reading tokens or
// re-deciding plans independently.

import {
	loadTokens,
	readStoredAccessToken,
	readStoredGatewayBaseUrl,
} from "../auth/store.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { clearEntitlementCache } from "./entitlement-cache.ts";
import { resolveAccount } from "./resolver.ts";
import type { AccountState, GatewayFailure } from "./types.ts";

const NAKATA_GATEWAY = "https://nakata.app/cli-v1";

/** The gateway base to resolve entitlements against: the one stored at login,
 * else the nakata.app default. */
export function accountGatewayBaseUrl(home: string = runtimeHome()): string {
	return readStoredGatewayBaseUrl(home) ?? NAKATA_GATEWAY;
}

export type AccountResolveOutcome =
	| { state: AccountState }
	| { failure: GatewayFailure };

/**
 * Resolve the current account snapshot from the stored device session. Returns
 * the unauthenticated state when there is no token (no login yet), else asks the
 * gateway (via the cache-aware resolver). `forceRefresh` bypasses a fresh cache.
 */
export async function getAccountState(opts?: {
	home?: string;
	forceRefresh?: boolean;
	fetchImpl?: Parameters<typeof resolveAccount>[0]["fetchImpl"];
	now?: () => number;
}): Promise<AccountResolveOutcome> {
	const home = opts?.home ?? runtimeHome();
	const bearer = readStoredAccessToken(home);
	if (!bearer) return { state: { authenticated: false } };

	const result = await resolveAccount({
		baseUrl: accountGatewayBaseUrl(home),
		bearer,
		home,
		...(opts?.forceRefresh ? { forceRefresh: true } : {}),
		...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
		...(opts?.now ? { now: opts.now } : {}),
	});
	if (result.ok) {
		return { state: { authenticated: true, ...result.snapshot } };
	}
	return { failure: result.failure };
}

/** True when a device session token exists locally (does not prove entitlement;
 * the gateway is authoritative for that). */
export function hasDeviceSession(home: string = runtimeHome()): boolean {
	return loadTokens(home) !== null;
}

/** Clear this device's account caches on logout / account switch. The token
 * itself is cleared by the auth store; this clears the entitlement cache so no
 * stale Pro survives (CONTRACT 15/31). */
export function clearAccountCaches(home: string = runtimeHome()): void {
	clearEntitlementCache(home);
}

/** A human, secret-free line for a gateway failure (CONTRACT 26/36). */
export function describeGatewayFailure(f: GatewayFailure): string {
	switch (f.kind) {
		case "unauthenticated":
			return "Not signed in (or the session expired). Run /login.";
		case "forbidden":
			return "Your current plan does not include this capability.";
		case "quota_exhausted":
			return "You are signed in and entitled, but the plan's usage quota is exhausted.";
		case "subscription_inactive":
			return "Your subscription is not currently active.";
		case "revoked":
			return "This device session was revoked. Run /login again.";
		case "gateway_unavailable":
			return "The account gateway is unavailable; could not refresh subscription state.";
	}
}
