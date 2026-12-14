/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export function evaluateDatawarehouseLakehouseAndEtlSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("datawarehouse_lakehouse_etl", call);
}
