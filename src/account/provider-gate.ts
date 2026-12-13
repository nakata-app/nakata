// Provider access gate — connects account entitlements to the normalized
// provider registry WITHOUT recreating a second catalog (CONTRACT 38) and
// WITHOUT ever silently substituting a provider (CONTRACT 10). It also keeps
// the two routes distinct (CONTRACT 11/12/28):
//
//   Pistachio-managed (gateway) route → account entitlement authorizes it
//   BYOK route (user's own provider key) → NOT gated by Pistachio Pro
//
// The caller decides WHICH route a request is on (the provider config already
// knows: a gateway-mode request carries the account bearer; a BYOK request
// carries the user's env key). This module only answers "is this gateway
// provider entitled?" for the gateway route.

import { providerAllowedByEntitlement } from "./resolver.ts";
import type { AccountSnapshot, GatewayFailure } from "./types.ts";

export type ProviderGateDecision =
	| { allowed: true; route: "gateway" | "byok" }
	| { allowed: false; reason: GatewayFailure; message: string };

export interface ProviderGateInput {
	/** The normalized provider type (e.g. "anthropic", "nvidia"). */
	providerType: string;
	/** True when this invocation goes through the Pistachio account gateway
	 * (bearer-authenticated), false for a BYOK direct-provider request. The
	 * caller derives this from the resolved provider config. */
	viaGateway: boolean;
	/** The resolved account snapshot, when authenticated; null otherwise. */
	account: AccountSnapshot | null;
	/** Human provider label for the error message (from the provider registry). */
	providerLabel?: string;
}

/**
 * Decide whether a request may proceed.
 *
 *  • BYOK route → always allowed here; Pistachio Pro does not gate a user's own
 *    key (CONTRACT 12/43). The provider layer still validates the key itself.
 *  • Gateway route, no account → unauthenticated (login required).
 *  • Gateway route, account present → the entitlement gate decides; a forbidden
 *    provider returns an EXPLICIT error the caller surfaces. The caller MUST NOT
 *    fall back to another provider (CONTRACT 10).
 */
export function decideProviderAccess(
	input: ProviderGateInput,
): ProviderGateDecision {
	if (!input.viaGateway) {
		return { allowed: true, route: "byok" };
	}
	const label = input.providerLabel ?? input.providerType;
	if (!input.account) {
		return {
			allowed: false,
			reason: { kind: "unauthenticated" },
			message: `${label} is served through your Pistachio account, but you are not signed in. Run /login.`,
		};
	}
	const decision = providerAllowedByEntitlement(input.account, input.providerType);
	if (decision.allowed) return { allowed: true, route: "gateway" };

	const message =
		decision.reason.kind === "subscription_inactive"
			? `Your subscription is not active, so ${label} is not available through your account.`
			: `Your current plan does not include ${label}.`;
	return { allowed: false, reason: decision.reason, message };
}
