import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateK8sRbacAndWorkloadSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("k8s_rbac_workload", call);
}
