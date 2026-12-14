import { evaluateCatalogSafety, type GuardCall, type GuardVerdict } from "./catalog-guard.ts";

export type { GuardCall, GuardVerdict };

export function evaluateCloudIamStsAndSecretSafety(call: GuardCall): GuardVerdict {
	return evaluateCatalogSafety("cloud_iam_sts_secret", call);
}
