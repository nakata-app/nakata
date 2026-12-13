/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export function evaluateServerlessFaasAndEdgeworkerSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("serverless_faas_edgeworker", call);
}
