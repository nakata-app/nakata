import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateObservabilityOtelAndSiemSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("observability_otel_siem", call);
}
