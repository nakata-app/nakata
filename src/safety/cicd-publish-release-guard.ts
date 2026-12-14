import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateCicdPublishAndReleaseSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("cicd_publish_release", call);
}
