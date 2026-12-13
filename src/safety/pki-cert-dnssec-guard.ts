import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluatePkiCertAndDnssecSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("pki_cert_dnssec", call);
}
