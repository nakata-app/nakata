// License persistence + resolution. The active license lives at ~/.svelka/license
// or SVELKA_LICENSE. Invalid/expired/revoked/device-mismatched state fails to free.
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import type { LicenseTier } from "./types.ts";
import { isPaidLicenseTier, verifyLicense } from "./verify.ts";
import { ensureLicenseBinding } from "./binding.ts";
import { checkRevoked, isRevokedCached } from "./revoke.ts";

const MAX_LICENSE_BYTES = 8192;

export function licensePath(home: string = homedir()): string {
	return join(home, ".svelka", "license");
}

export function readLicenseToken(home: string = homedir()): string | undefined {
	const fromEnv = process.env.SVELKA_LICENSE?.trim();
	if (fromEnv) return fromEnv;
	const path = licensePath(home);
	if (!existsSync(path)) return undefined;
	try {
		const stats = lstatSync(path);
		if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_LICENSE_BYTES) {
			return undefined;
		}
		const raw = readFileSync(path, "utf8").trim();
		return raw.length > 0 && Buffer.byteLength(raw, "utf8") <= MAX_LICENSE_BYTES
			? raw
			: undefined;
	} catch {
		return undefined;
	}
}

export function saveLicenseToken(
	token: string,
	nowSeconds: number,
	home: string = homedir(),
	pubKey?: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const normalized = token.trim();
	if (Buffer.byteLength(normalized, "utf8") > MAX_LICENSE_BYTES) return false;
	const result = verifyLicense(normalized, nowSeconds, pubKey);
	if (!result.valid || result.expired) return false;
	if (isRevokedCached(result.payload.id, home)) return false;
	const bind = ensureLicenseBinding(result.payload.id, nowSeconds, home, env);
	if (!bind.ok) return false;

	const path = licensePath(home);
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		atomicWriteFile(path, `${normalized}\n`);
		void checkRevoked(result.payload.id, home, env);
		return true;
	} catch {
		return false;
	}
}

export interface Entitlement {
	tier: LicenseTier;
	expired: boolean;
	sub?: string;
	id?: string;
	deniedReason?: string;
}

export function resolveEntitlement(
	nowSeconds: number,
	home: string = homedir(),
	pubKey?: string,
	env: NodeJS.ProcessEnv = process.env,
): Entitlement {
	const token = readLicenseToken(home);
	if (!token) return { tier: "free", expired: false };
	const result = verifyLicense(token, nowSeconds, pubKey);
	if (!result.valid) return { tier: "free", expired: false };
	if (result.expired) {
		return {
			tier: "free",
			expired: true,
			sub: result.payload.sub,
			id: result.payload.id,
		};
	}

	if (isRevokedCached(result.payload.id, home)) {
		return {
			tier: "free",
			expired: false,
			sub: result.payload.sub,
			id: result.payload.id,
			deniedReason: "revoked",
		};
	}

	if (isPaidLicenseTier(result.payload.tier)) {
		const bind = ensureLicenseBinding(result.payload.id, nowSeconds, home, env);
		if (!bind.ok) {
			return {
				tier: "free",
				expired: false,
				sub: result.payload.sub,
				id: result.payload.id,
				deniedReason:
					bind.reason === "device_mismatch" ? "device_mismatch" : "bind_invalid",
			};
		}
	}

	if (!isPaidLicenseTier(result.payload.tier)) {
		return {
			tier: "free",
			expired: false,
			sub: result.payload.sub,
			id: result.payload.id,
		};
	}

	return {
		tier: result.payload.tier,
		expired: false,
		sub: result.payload.sub,
		id: result.payload.id,
	};
}

export async function refreshRevocation(
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const ent = resolveEntitlement(Math.floor(Date.now() / 1000), home, undefined, env);
	if (ent.id) await checkRevoked(ent.id, home, env);
}
