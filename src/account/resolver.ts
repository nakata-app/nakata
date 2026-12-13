// Entitlement resolver — central account truth orchestration.
import {
	cacheIsFresh,
	cacheIsWithinOfflineGrace,
	clearEntitlementCache,
	loadEntitlementCache,
	saveEntitlementCache,
} from "./entitlement-cache.ts";
import { fetchAccountSnapshot, type FetchImpl } from "./gateway-client.ts";
import {
	subscriptionIsEntitled,
	type AccountSnapshot,
	type GatewayFailure,
} from "./types.ts";

export interface ResolveDeps {
	baseUrl: string;
	bearer: string;
	/** Optional expected server account id. Production can safely omit it because
	 * the cache is sealed with the current bearer. */
	knownAccountId?: string;
	home?: string;
	fetchImpl?: FetchImpl;
	now?: () => number;
	forceRefresh?: boolean;
	signal?: AbortSignal;
}

export type ResolveResult =
	| { ok: true; snapshot: AccountSnapshot }
	| { ok: false; failure: GatewayFailure };

export async function resolveAccount(deps: ResolveDeps): Promise<ResolveResult> {
	const now = deps.now ?? Date.now;
	const home = deps.home;

	if (!deps.forceRefresh) {
		const cached = loadEntitlementCache(
			deps.knownAccountId,
			home,
			deps.bearer,
		);
		if (cached && cacheIsFresh(cached, now())) {
			return { ok: true, snapshot: cached };
		}
	}

	const fetched = await fetchAccountSnapshot({
		baseUrl: deps.baseUrl,
		bearer: deps.bearer,
		...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
		...(deps.now ? { now: deps.now } : {}),
		...(deps.signal ? { signal: deps.signal } : {}),
	});

	if (fetched.ok) {
		saveEntitlementCache(fetched.snapshot, home, deps.bearer);
		return { ok: true, snapshot: fetched.snapshot };
	}

	if (
		fetched.failure.kind === "unauthenticated" ||
		fetched.failure.kind === "revoked"
	) {
		clearEntitlementCache(home);
		return { ok: false, failure: fetched.failure };
	}

	if (fetched.failure.kind === "gateway_unavailable") {
		const cached = loadEntitlementCache(
			deps.knownAccountId,
			home,
			deps.bearer,
		);
		if (cached && cacheIsWithinOfflineGrace(cached, now())) {
			return { ok: true, snapshot: cached };
		}
	}
	return { ok: false, failure: fetched.failure };
}

export function hasEntitlement(
	snapshot: AccountSnapshot,
	feature: string,
): boolean {
	if (!subscriptionIsEntitled(snapshot.subscription)) return false;
	return snapshot.entitlements.features.includes(feature);
}

export type ProviderAccessDecision =
	| { allowed: true }
	| { allowed: false; reason: GatewayFailure };

export function providerAllowedByEntitlement(
	snapshot: AccountSnapshot,
	providerType: string,
): ProviderAccessDecision {
	if (!subscriptionIsEntitled(snapshot.subscription)) {
		return { allowed: false, reason: { kind: "subscription_inactive" } };
	}
	if (snapshot.entitlements.providerAccess.includes(providerType)) {
		return { allowed: true };
	}
	return { allowed: false, reason: { kind: "forbidden" } };
}
