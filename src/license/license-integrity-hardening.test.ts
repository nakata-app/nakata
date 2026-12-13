import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	checkRevoked,
	isRevokedCached,
	revokeCachePath,
} from "./revoke.ts";
import { verifyLicense } from "./verify.ts";

function signedToken(exp: number): { token: string; publicKey: string } {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const payload = Buffer.from(
		JSON.stringify({
			sub: "user@example.com",
			tier: "pro",
			iat: exp - 100,
			exp,
			id: "lic-test",
		}),
	).toString("base64url");
	const signature = sign(null, Buffer.from(payload), privateKey).toString("base64url");
	const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
	return {
		token: `${payload}.${signature}`,
		publicKey: der.subarray(-32).toString("base64url"),
	};
}

test("license expires at exp, not one second after exp", () => {
	const { token, publicKey } = signedToken(1_700_000_000);
	const result = verifyLicense(token, 1_700_000_000, publicKey);
	expect(result.valid).toBe(true);
	if (result.valid) expect(result.expired).toBe(true);
});

test("non-finite verification clock cannot keep a signed license active", () => {
	const { token, publicKey } = signedToken(1_700_000_000);
	expect(verifyLicense(token, Number.NaN, publicKey)).toEqual({
		valid: false,
		reason: "invalid verification clock",
	});
});

test("invalid 200 revocation snapshot preserves the last valid revoked id", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-revoke-hardening-"));
	const previousFetch = globalThis.fetch;
	try {
		globalThis.fetch = Object.assign(async () =>
			new Response(JSON.stringify({ ids: ["lic-revoked"], updated: "now" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}), { preconnect: previousFetch.preconnect });
		const env = {
			SVELKA_REVOKE_URL: "http://127.0.0.1/revoked.json",
		} as NodeJS.ProcessEnv;
		expect(await checkRevoked("lic-revoked", home, env)).toBe(true);
		expect(isRevokedCached("lic-revoked", home)).toBe(true);

		const path = revokeCachePath(home);
		const cache = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		cache.fetchedAt = 0;
		writeFileSync(path, JSON.stringify(cache));

		globalThis.fetch = Object.assign(async () =>
			new Response(JSON.stringify({ ids: "not-an-array" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}), { preconnect: previousFetch.preconnect });
		expect(await checkRevoked("lic-revoked", home, env)).toBe(true);
		expect(isRevokedCached("lic-revoked", home)).toBe(true);
	} finally {
		(globalThis as { fetch: typeof fetch }).fetch = previousFetch;
		rmSync(home, { recursive: true, force: true });
	}
});
