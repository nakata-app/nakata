/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export function evaluateGpuMlClusterAndFeaturestoreSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("gpu_ml_cluster_featurestore", call);
}
