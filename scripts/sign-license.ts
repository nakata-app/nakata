#!/usr/bin/env bun
// VENDOR-ONLY tool. Signs a svelka license with the offline Ed25519 private key.
// The private key lives at ~/.svelka/keys/license-signing-key.pem and must NEVER
// be committed or shipped. Run on the vendor's own machine only.
//
// Usage:
//   bun run scripts/sign-license.ts <email> <tier> [days]
//     email : who the license is for (embedded, makes leaks traceable)
//     tier  : free | coding | pro | team
//             coding = $5/mo agent; pro/team = image plans
//     days  : validity in days; omit or 0 for a perpetual license
//
// Prints the license token to stdout. Hand that string to the customer; they run
//   /license <token>   (or set SVELKA_LICENSE=<token>).

import { randomUUID, sign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const VALID_TIERS = ["free", "coding", "pro", "team"];

function main(): void {
	const [email, tier, daysRaw] = process.argv.slice(2);
	if (!email || !tier) {
		console.error("usage: bun run scripts/sign-license.ts <email> <tier> [days]");
		process.exit(2);
	}
	if (!VALID_TIERS.includes(tier)) {
		console.error(`tier must be one of: ${VALID_TIERS.join(", ")}`);
		process.exit(2);
	}
	const days = daysRaw ? Number(daysRaw) : 0;
	if (daysRaw && (!Number.isFinite(days) || days < 0)) {
		console.error("days must be a non-negative number");
		process.exit(2);
	}

	const keyPath = join(homedir(), ".svelka", "keys", "license-signing-key.pem");
	let privatePem: string;
	try {
		privatePem = readFileSync(keyPath, "utf8");
	} catch {
		console.error(`signing key not found at ${keyPath}`);
		process.exit(1);
	}
	// Hard stop: world-readable signing key (group/other bits).
	try {
		const mode = statSync(keyPath).mode & 0o777;
		if (mode & 0o077) {
			console.error(
				`refusing to sign: ${keyPath} mode is ${mode.toString(8)} (want 0600). Run: chmod 600 ${keyPath}`,
			);
			process.exit(1);
		}
	} catch {
		/* stat failed after read — continue; read already succeeded */
	}
	if (privatePem.includes("BEGIN PUBLIC KEY") && !privatePem.includes("PRIVATE")) {
		console.error("refusing to sign: file looks like a public key, not private");
		process.exit(1);
	}

	const iat = Math.floor(Date.now() / 1000);
	const exp = days > 0 ? iat + days * 86400 : null;
	const payload = { sub: email, tier, iat, exp, id: randomUUID() };

	const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const sig = sign(null, Buffer.from(payloadB64), privatePem).toString("base64url");
	const token = `${payloadB64}.${sig}`;

	console.error(
		`Signed ${tier} license for ${email}` +
			(exp ? `, expires ${new Date(exp * 1000).toISOString().slice(0, 10)}` : ", perpetual"),
	);
	console.log(token);
}

main();
