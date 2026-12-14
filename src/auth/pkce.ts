// PKCE (RFC 7636) primitives for the OAuth 2.0 Authorization Code flow.
// code_challenge = BASE64URL(SHA256(code_verifier)), method S256.

import { createHash, randomBytes } from "node:crypto";

/** URL-safe, unpadded base64 (RFC 4648 §5) of a buffer. */
export function base64url(buf: Buffer): string {
	return buf
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/** A high-entropy code verifier (RFC 7636 §4.1: 43-128 unreserved chars). */
export function generateCodeVerifier(): string {
	// 32 random bytes → 43 base64url chars.
	return base64url(randomBytes(32));
}

/** The S256 code challenge for a verifier. */
export function computeCodeChallenge(verifier: string): string {
	return base64url(createHash("sha256").update(verifier).digest());
}

/** An opaque anti-CSRF state value for the authorize request. */
export function generateState(): string {
	return base64url(randomBytes(16));
}
