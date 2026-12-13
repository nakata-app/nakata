// License verification. Pure + offline: parses the "payload.signature" token,
// checks the Ed25519 signature against the embedded public key, then reports
// tier and expiry. No network, no filesystem.
import { verify as edVerify } from "node:crypto";
import type { LicensePayload, LicenseTier, VerifyResult } from "./types.ts";

const PUBLIC_KEY_B64URL = "K56JQRnJuePjRfJ1DF2F06f-OlywP-LqBC37_4_t5QA";
const VALID_TIERS: readonly LicenseTier[] = ["free", "coding", "pro", "team"];
export const PAID_LICENSE_TIERS: readonly LicenseTier[] = ["coding", "pro", "team"];
const IAT_FUTURE_SKEW = 300;
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function publicKeyDer(keyB64url: string): Buffer {
	const raw = Buffer.from(keyB64url, "base64url");
	if (raw.length !== 32) throw new Error("invalid Ed25519 public key length");
	return Buffer.concat([SPKI_ED25519_PREFIX, raw]);
}

function isPayload(value: unknown): value is LicensePayload {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const payload = value as Record<string, unknown>;
	return (
		typeof payload.sub === "string" &&
		payload.sub.length > 0 &&
		payload.sub.length <= 320 &&
		typeof payload.tier === "string" &&
		VALID_TIERS.includes(payload.tier as LicenseTier) &&
		typeof payload.iat === "number" &&
		Number.isFinite(payload.iat) &&
		payload.iat > 0 &&
		(payload.exp === null ||
			(typeof payload.exp === "number" && Number.isFinite(payload.exp))) &&
		typeof payload.id === "string" &&
		payload.id.length >= 1 &&
		payload.id.length <= 128
	);
}

export function verifyLicense(
	token: string,
	nowSeconds: number,
	publicKeyB64url: string = PUBLIC_KEY_B64URL,
): VerifyResult {
	if (!Number.isFinite(nowSeconds) || nowSeconds < 0) {
		return { valid: false, reason: "invalid verification clock" };
	}
	if (typeof token !== "string" || !token.includes(".")) {
		return { valid: false, reason: "malformed token (expected payload.signature)" };
	}
	const first = token.indexOf(".");
	const last = token.lastIndexOf(".");
	if (first !== last) {
		return { valid: false, reason: "malformed token (extra separators)" };
	}
	const payloadB64 = token.slice(0, first);
	const sigB64 = token.slice(first + 1);
	if (!payloadB64 || !sigB64) {
		return { valid: false, reason: "malformed token (empty segment)" };
	}
	if (token.length > 8192) {
		return { valid: false, reason: "malformed token (too large)" };
	}

	let sig: Buffer;
	let payloadBytes: Buffer;
	try {
		sig = Buffer.from(sigB64, "base64url");
		payloadBytes = Buffer.from(payloadB64, "base64url");
	} catch {
		return { valid: false, reason: "malformed token (bad base64url)" };
	}
	if (sig.length !== 64) return { valid: false, reason: "malformed signature" };

	let sigOk = false;
	try {
		const keyObject = {
			key: publicKeyDer(publicKeyB64url),
			format: "der" as const,
			type: "spki" as const,
		};
		sigOk = edVerify(null, Buffer.from(payloadB64), keyObject, sig);
	} catch {
		return { valid: false, reason: "signature check failed" };
	}
	if (!sigOk) return { valid: false, reason: "signature does not match" };

	let parsed: unknown;
	try {
		parsed = JSON.parse(payloadBytes.toString("utf8"));
	} catch {
		return { valid: false, reason: "payload is not valid JSON" };
	}
	if (!isPayload(parsed)) return { valid: false, reason: "payload shape invalid" };
	if (parsed.iat > nowSeconds + IAT_FUTURE_SKEW) {
		return { valid: false, reason: "issued-at is in the future" };
	}
	if (parsed.exp !== null && parsed.exp < parsed.iat) {
		return { valid: false, reason: "expiry before issued-at" };
	}

	const expired = parsed.exp !== null && nowSeconds >= parsed.exp;
	return { valid: true, payload: parsed, expired };
}

export function isPaidLicenseTier(tier: LicenseTier): boolean {
	return (PAID_LICENSE_TIERS as readonly string[]).includes(tier);
}
