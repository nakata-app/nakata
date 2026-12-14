import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateSecretManagerVaultAndHsmSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("secret_manager_vault_hsm", call);
}
