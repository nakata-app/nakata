// Offline license model. A license is a signed, self-contained token; svelka
// verifies it with an embedded public key and never contacts a server. The
// signer (the vendor) holds the matching private key offline.

/** free = unlicensed/trial surface; coding = $10/mo agent; pro/team = image plans. */
export type LicenseTier = "free" | "coding" | "pro" | "team";

export interface LicensePayload {
	/** Who the license is issued to (email); embedded so a leaked key is traceable. */
	sub: string;
	/** Feature tier this license unlocks. */
	tier: LicenseTier;
	/** Issued-at, unix seconds. */
	iat: number;
	/** Expiry, unix seconds. null = perpetual. */
	exp: number | null;
	/** Opaque license id (for a future revocation list). */
	id: string;
}

export type VerifyResult =
	| { valid: true; payload: LicensePayload; expired: boolean }
	| { valid: false; reason: string };
