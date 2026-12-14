/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export function evaluateBackupDrAndReplicationSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("backup_dr_replication", call);
}
