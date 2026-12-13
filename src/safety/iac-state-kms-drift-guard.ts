import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateIacStateAndKmsSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("iac_state_kms_drift", call);
}
