/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export function evaluateApigwWafCdnAndRatelimitSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("apigw_waf_cdn_ratelimit", call);
}
