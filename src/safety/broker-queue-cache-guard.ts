import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateBrokerQueueAndCacheSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("broker_queue_cache", call);
}
