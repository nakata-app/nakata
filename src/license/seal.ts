// HMAC seals for trial state and local license→device binding.
// Key material is embedded (binary extractable with effort). Purpose: raise
// cost of casual trial.json edit / license.bind swap, not stop a nation-state.

import { createHmac, timingSafeEqual } from "node:crypto";

// Domain-separated keys (not the Ed25519 license key). Rotating these invalidates
// local seals; users re-stamp trial / re-activate. Do not reuse for signing tokens.
const TRIAL_SEAL_KEY = Buffer.from(
	"svelka-trial-seal-v1|K56JQRnJuePjRfJ1DF2F06f-OlywP-LqBC37_4_t5QA|trial",
	"utf8",
);
const BIND_SEAL_KEY = Buffer.from(
	"svelka-bind-seal-v1|K56JQRnJuePjRfJ1DF2F06f-OlywP-LqBC37_4_t5QA|bind",
	"utf8",
);

function hmac(key: Buffer, msg: string): string {
	return createHmac("sha256", key).update(msg, "utf8").digest("base64url");
}

export function trialSeal(startedAt: number, machineId: string): string {
	return hmac(TRIAL_SEAL_KEY, `v1|${startedAt}|${machineId}`);
}

export function bindSeal(licenseId: string, machineId: string): string {
	return hmac(BIND_SEAL_KEY, `v1|${licenseId}|${machineId}`);
}

/** Constant-time equality for seal strings. */
export function sealsEqual(a: string, b: string): boolean {
	try {
		const ba = Buffer.from(a);
		const bb = Buffer.from(b);
		if (ba.length !== bb.length) return false;
		return timingSafeEqual(ba, bb);
	} catch {
		return false;
	}
}
