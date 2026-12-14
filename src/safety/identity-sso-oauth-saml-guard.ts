/** Deterministic pre-dispatch admission; never executes inspected commands. */
import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export function evaluateIdentitySsoOauthAndSamlSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("identity_sso_oauth_saml", call);
}
