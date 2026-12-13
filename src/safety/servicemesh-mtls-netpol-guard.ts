import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateServicemeshMtlsAndNetpolSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("servicemesh_mtls_netpol", call);
}
