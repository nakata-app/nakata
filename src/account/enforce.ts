// Production entitlement enforcement — bridge resolved provider config to the
// account entitlement gate without provider substitution.
import {
	isPistachioManagedRoute,
	providerDisplayLabel,
} from "../provider/index.ts";
import type { ProviderConfig } from "../types/core.ts";
import { decideProviderAccess } from "./provider-gate.ts";
import { describeGatewayFailure, getAccountState } from "./service.ts";
import type { AccountSnapshot } from "./types.ts";

export type EnforceResult =
	| { allowed: true; route: "gateway" | "byok" }
	| { allowed: false; message: string; kind: string };

export function enforceProviderConfig(
	config: ProviderConfig,
	account: AccountSnapshot | null,
): EnforceResult {
	const viaGateway = isPistachioManagedRoute(config);
	const decision = decideProviderAccess({
		providerType: config.type,
		viaGateway,
		account,
		providerLabel: providerDisplayLabel(config.type),
	});
	if (decision.allowed) return { allowed: true, route: decision.route };
	return {
		allowed: false,
		message: decision.message,
		kind: decision.reason.kind,
	};
}

export async function enforceProviderAccess(
	config: ProviderConfig,
	opts?: {
		home?: string;
		fetchImpl?: NonNullable<Parameters<typeof getAccountState>[0]>["fetchImpl"];
	},
): Promise<EnforceResult> {
	if (!isPistachioManagedRoute(config)) {
		return { allowed: true, route: "byok" };
	}
	const outcome = await getAccountState({
		...(opts?.home ? { home: opts.home } : {}),
		...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
	});
	if ("failure" in outcome) {
		return {
			allowed: false,
			kind: outcome.failure.kind,
			message: describeGatewayFailure(outcome.failure),
		};
	}
	const account = outcome.state.authenticated ? outcome.state : null;
	return enforceProviderConfig(config, account);
}
