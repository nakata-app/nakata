// Account observability: a SECRET-FREE structured debug line for diagnosing
// entitlement/routing decisions. Emitted only under SVELKA_DEBUG_ACCOUNT=1.
import { createHash } from "node:crypto";
import type { AccountSnapshot } from "./types.ts";

/** Return a short one-way fingerprint for correlation without exposing any raw
 * credential substring. */
export function tokenFingerprint(bearer: string | null | undefined): string {
	if (!bearer) return "none";
	const digest = createHash("sha256")
		.update("svelka-account-token-fingerprint\0")
		.update(bearer)
		.digest("hex")
		.slice(0, 12);
	return `sha256:${digest}(${bearer.length})`;
}

export interface AccountTrace {
	accountId?: string;
	plan?: string;
	status?: string;
	source?: string;
	providerDecision?: string;
}

export function accountTrace(
	snapshot: AccountSnapshot | null,
	extra?: { providerDecision?: string },
): AccountTrace {
	return {
		accountId: snapshot?.identity.accountId,
		plan: snapshot?.subscription.plan,
		status: snapshot?.subscription.status,
		source: snapshot?.source,
		...(extra?.providerDecision ? { providerDecision: extra.providerDecision } : {}),
	};
}