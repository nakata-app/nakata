#!/usr/bin/env bun
// Smoke test for the offline license subsystem (src/license/*). Signs test
// tokens with a THROWAWAY keypair and passes its public half as the optional
// pubKey arg to verify/store, so the test never depends on the real embedded
// vendor key. Covers: valid/expired/perpetual, every tampering path
// (bad sig, wrong key, mangled payload, junk tier), env-vs-file precedence, and
// the free-tier fallbacks. Edge-case first: a valid signature over a DIFFERENT
// payload, an unlicensed run, and an expired-but-well-signed token all matter
// more than the happy path.

import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

// A throwaway signing keypair for the test. We patch verify.ts's embedded key to
// this pair's public half so we can forge/verify without the real vendor key.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pubRaw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
const TEST_PUBKEY = Buffer.from(pubRaw).toString("base64url");

function signToken(payload: Record<string, unknown>): string {
	const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const sig = sign(null, Buffer.from(b64), privateKey).toString("base64url");
	return `${b64}.${sig}`;
}

const NOW = 1_800_000_000; // fixed clock

async function main(): Promise<void> {
	const { verifyLicense } = await import("../src/license/verify.ts");
	const { resolveEntitlement, saveLicenseToken, readLicenseToken } = await import(
		"../src/license/store.ts"
	);

	// ── valid perpetual ────────────────────────────────────────────────────────
	const perp = signToken({ sub: "a@b.co", tier: "pro", iat: NOW - 10, exp: null, id: "x1" });
	const rPerp = verifyLicense(perp, NOW, TEST_PUBKEY);
	check("valid perpetual verifies", rPerp.valid === true);
	check("perpetual is not expired", rPerp.valid && rPerp.expired === false);
	check("payload tier read back", rPerp.valid && rPerp.payload.tier === "pro");

	// ── valid, unexpired, dated ─────────────────────────────────────────────────
	const dated = signToken({ sub: "a@b.co", tier: "team", iat: NOW - 10, exp: NOW + 86400, id: "x2" });
	check("dated unexpired verifies", verifyLicense(dated, NOW, TEST_PUBKEY).valid === true);

	// ── expired ─────────────────────────────────────────────────────────────────
	const expired = signToken({ sub: "a@b.co", tier: "pro", iat: NOW - 100, exp: NOW - 1, id: "x3" });
	const rExp = verifyLicense(expired, NOW, TEST_PUBKEY);
	check("expired token still has a valid signature", rExp.valid === true);
	check("expired token is flagged expired", rExp.valid && rExp.expired === true);

	// ── tampering: flip a payload byte, keep old signature ──────────────────────
	const forged = signToken({ sub: "a@b.co", tier: "free", iat: NOW, exp: null, id: "x4" });
	const [pb, sg] = forged.split(".");
	const evilPayload = Buffer.from(JSON.stringify({ sub: "a@b.co", tier: "team", iat: NOW, exp: null, id: "x4" })).toString("base64url");
	const tampered = `${evilPayload}.${sg}`;
	check("tampered payload (tier free->team) is rejected", verifyLicense(tampered, NOW, TEST_PUBKEY).valid === false);
	void pb;

	// ── tampering: valid signature from a DIFFERENT (wrong) key ─────────────────
	const { privateKey: otherPriv } = generateKeyPairSync("ed25519");
	const wrongKeyBody = Buffer.from(JSON.stringify({ sub: "a@b.co", tier: "team", iat: NOW, exp: null, id: "x5" })).toString("base64url");
	const wrongSig = sign(null, Buffer.from(wrongKeyBody), otherPriv).toString("base64url");
	check("token signed by the wrong key is rejected", verifyLicense(`${wrongKeyBody}.${wrongSig}`, NOW, TEST_PUBKEY).valid === false);

	// ── malformed inputs ────────────────────────────────────────────────────────
	check("empty string rejected", verifyLicense("", NOW, TEST_PUBKEY).valid === false);
	check("no-dot token rejected", verifyLicense("abcdef", NOW, TEST_PUBKEY).valid === false);
	check("empty segment rejected", verifyLicense("abc.", NOW, TEST_PUBKEY).valid === false);
	check("junk base64 rejected", verifyLicense("@@@.$$$", NOW, TEST_PUBKEY).valid === false);
	const badLen = `${Buffer.from(JSON.stringify({ sub: "a", tier: "pro", iat: NOW, exp: null, id: "z" })).toString("base64url")}.${Buffer.from("short").toString("base64url")}`;
	check("wrong-length signature rejected", verifyLicense(badLen, NOW, TEST_PUBKEY).valid === false);

	// ── invalid tier / shape (well-signed but bad payload) ──────────────────────
	const badTier = signToken({ sub: "a@b.co", tier: "enterprise", iat: NOW, exp: null, id: "x6" });
	check("unknown tier rejected even with a valid signature", verifyLicense(badTier, NOW, TEST_PUBKEY).valid === false);
	const missingSub = signToken({ tier: "pro", iat: NOW, exp: null, id: "x7" });
	check("missing sub rejected", verifyLicense(missingSub, NOW, TEST_PUBKEY).valid === false);

	// ── store: env precedence over file, and free-tier fallbacks ────────────────
	const home = mkdtempSync(join(tmpdir(), "svk-lic-"));
	// SVELKA_DEV=1 is required for SVELKA_TEST_MACHINE_ID to take effect: release
	// binaries ignore a bare override so a customer cannot reset device identity
	// with one env var (see src/license/machine.ts).
	const testEnv: NodeJS.ProcessEnv = { ...process.env, SVELKA_TEST_MACHINE_ID: "smoke-lic-machine", SVELKA_SKIP_REVOKE_FETCH: "1", SVELKA_DEV: "1" };
	delete testEnv.SVELKA_LICENSE;
	try {
		check("no license anywhere -> free tier", resolveEntitlement(NOW, home, TEST_PUBKEY, testEnv).tier === "free");

		check("saveLicenseToken(valid) -> true", saveLicenseToken(perp, NOW, home, TEST_PUBKEY, testEnv) === true);
		check("readLicenseToken returns the saved token", readLicenseToken(home) === perp);
		check("resolveEntitlement reads saved pro", resolveEntitlement(NOW, home, TEST_PUBKEY, testEnv).tier === "pro");

		check("saveLicenseToken(garbage) -> false", saveLicenseToken("not-a-license", NOW, home, TEST_PUBKEY, testEnv) === false);
		check("garbage save did not overwrite the good token", readLicenseToken(home) === perp);

		// future iat rejected
		const future = signToken({ sub: "a@b.co", tier: "pro", iat: NOW + 10_000, exp: null, id: "xfuture" });
		check("future iat rejected", verifyLicense(future, NOW, TEST_PUBKEY).valid === false);

		// exp before iat rejected
		const badExp = signToken({ sub: "a@b.co", tier: "pro", iat: NOW, exp: NOW - 1, id: "xbadexp" });
		check("exp < iat rejected", verifyLicense(badExp, NOW, TEST_PUBKEY).valid === false);

		// env wins over the file
		process.env.SVELKA_LICENSE = dated;
		check("SVELKA_LICENSE env overrides the file", readLicenseToken(home) === dated);
		check("env token resolves to its tier (team)", resolveEntitlement(NOW, home, TEST_PUBKEY, testEnv).tier === "team");
		delete process.env.SVELKA_LICENSE;

		// expired token in the file -> free tier but flagged
		mkdirSync(join(home, ".svelka"), { recursive: true });
		writeFileSync(join(home, ".svelka", "license"), expired);
		const entExp = resolveEntitlement(NOW, home, TEST_PUBKEY, testEnv);
		check("expired license degrades to free tier", entExp.tier === "free");
		check("expired license sets the expired flag", entExp.expired === true);
		check("expired license still surfaces the sub", entExp.sub === "a@b.co");

		// device bind: other machine rejects
		const homeB = mkdtempSync(join(tmpdir(), "svk-lic-b-"));
		try {
			const envA = { ...testEnv, SVELKA_TEST_MACHINE_ID: "device-A" };
			const envB = { ...testEnv, SVELKA_TEST_MACHINE_ID: "device-B" };
			check("save on A", saveLicenseToken(perp, NOW, homeB, TEST_PUBKEY, envA) === true);
			const entB = resolveEntitlement(NOW, homeB, TEST_PUBKEY, envB);
			check("same token on B without rebind → free", entB.tier === "free");
			check("B denied for device_mismatch", entB.deniedReason === "device_mismatch");
			const envRebind = { ...envB, SVELKA_ALLOW_REBIND: "1" };
			check("rebind flag allows B", saveLicenseToken(perp, NOW, homeB, TEST_PUBKEY, envRebind) === true);
			check("B after rebind is pro", resolveEntitlement(NOW, homeB, TEST_PUBKEY, envRebind).tier === "pro");
		} finally {
			rmSync(homeB, { recursive: true, force: true });
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
		delete process.env.SVELKA_LICENSE;
	}

	// ── free-tier default when the file holds a wrong-key token ─────────────────
	{
		const h2 = mkdtempSync(join(tmpdir(), "svk-lic2-"));
		try {
			mkdirSync(join(h2, ".svelka"), { recursive: true });
			writeFileSync(join(h2, ".svelka", "license"), `${wrongKeyBody}.${wrongSig}`);
			check("wrong-key license in file -> free tier (not trusted)", resolveEntitlement(NOW, h2, TEST_PUBKEY).tier === "free");
		} finally {
			rmSync(h2, { recursive: true, force: true });
		}
	}

	console.error(`\nsmoke-license: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
