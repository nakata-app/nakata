// Product access: Apache-2.0 Open Source BYOK coding (always free & unlocked),
// with optional nakata.app account gateway or offline Ed25519 license for
// hosted cloud features and managed media credits.

import { homedir } from "node:os";
import {
	readStoredAccessToken,
	readStoredGatewayBaseUrl,
} from "../auth/store.ts";
import type { LicenseTier } from "./types.ts";
import { resolveEntitlement } from "./store.ts";
import {
	PRICING_URL,
	canGenerateImage,
	entitlementsFor,
} from "./entitlements.ts";
import { trialStatus, type TrialStatus } from "./trial.ts";
import { isPaidLicenseTier } from "./verify.ts";
import {
	hasByokKey,
	isKnownProvider,
	customBaseUrlSet,
	type ProviderType,
} from "../provider/keystore.ts";

/** Paid tiers that unlock coding agent (not free/trial surface). */
const CODING_PAID_TIERS: readonly LicenseTier[] = ["coding", "pro", "team"];

export interface CodingAccess {
	allowed: boolean;
	/** Why allowed or blocked. */
	reason:
		| "paid_license"
		| "account_gateway"
		| "local_trial"
		| "trial_expired"
		| "trial_tampered"
		| "no_trial"
		| "skipped"
		| "license_denied"
		| "byok_key"
		| "open_source"
		| "license_required";
	tier: LicenseTier;
	trial: TrialStatus;
	/** Optional sub email when licensed. */
	sub?: string;
	/** Denied paid license detail (device bind / revoke). */
	deniedReason?: string;
}

/**
 * Vendor/dev escape hatch. Disabled unless SVELKA_DEV=1 (release binaries
 * must not honor bare SVELKA_SKIP_CODING_GATE).
 */
function codingGateSkipped(env: NodeJS.ProcessEnv): boolean {
	return env.SVELKA_SKIP_CODING_GATE === "1" && env.SVELKA_DEV === "1";
}

/** Browser account auth is portable; nakata.app enforces plan/quota server-side. */
export function hasOfficialAccountGateway(home: string = homedir()): boolean {
	if (!readStoredAccessToken(home)) return false;
	const raw = readStoredGatewayBaseUrl(home);
	if (!raw) return false;
	try {
		const url = new URL(raw);
		return (
			url.protocol === "https:" &&
			url.hostname === "nakata.app" &&
			(url.pathname === "/cli-v1" || url.pathname.startsWith("/cli-v1/"))
		);
	} catch {
		return false;
	}
}

/** Parse SVELKA_PROVIDER the same way provider/index.ts does, env-injectable
 *  so tests can drive the active provider without mutating global state. */
function providerTypeFromEnv(env: NodeJS.ProcessEnv): ProviderType | undefined {
	const raw = env.SVELKA_PROVIDER?.trim().toLowerCase();
	return raw && isKnownProvider(raw) ? raw : undefined;
}

/**
 * Resolve coding access.
 *
 * - paid offline license → allow
 * - nakata.app account gateway → allow
 * - stored BYOK key → allow
 * - otherwise → allow (open_source: Apache-2.0 local & BYOK core has no trial/paywall)
 */
export function resolveCodingAccess(
	nowSeconds: number = Math.floor(Date.now() / 1000),
	home: string = homedir(),
	opts: { startTrial?: boolean; env?: NodeJS.ProcessEnv } = {},
): CodingAccess {
	const env = opts.env ?? process.env;
	const trial = trialStatus(nowSeconds, home, opts.startTrial === true, env);

	if (codingGateSkipped(env)) {
		const ent = resolveEntitlement(nowSeconds, home, undefined, env);
		return {
			allowed: true,
			reason: "skipped",
			tier: ent.tier,
			trial,
			sub: ent.sub,
		};
	}

	const ent = resolveEntitlement(nowSeconds, home, undefined, env);
	const hasPaidLicense = CODING_PAID_TIERS.includes(ent.tier) && !ent.expired;

	// Paid offline license (when valid and not denied) unlocks paid tier entitlements.
	if (hasPaidLicense && !ent.deniedReason) {
		return {
			allowed: true,
			reason: "paid_license",
			tier: ent.tier,
			trial,
			sub: ent.sub,
		};
	}

	if (hasOfficialAccountGateway(home)) {
		return {
			allowed: true,
			reason: "account_gateway",
			tier: "free",
			trial,
			sub: ent.sub,
		};
	}

	const provider = providerTypeFromEnv(env);
	const hasActiveByok = Boolean(
		provider &&
		hasByokKey(provider, home) &&
		!customBaseUrlSet(env)
	);

	if (hasActiveByok) {
		return {
			allowed: true,
			reason: "byok_key",
			tier: "free",
			trial,
		};
	}

	return {
		allowed: true,
		reason: "open_source",
		tier: "free",
		trial,
		sub: ent.sub,
		...(ent.deniedReason ? { deniedReason: ent.deniedReason } : {}),
	};
}

export function canUseCoding(
	nowSeconds?: number,
	home?: string,
	opts?: { startTrial?: boolean; env?: NodeJS.ProcessEnv },
): boolean {
	return resolveCodingAccess(nowSeconds, home, opts).allowed;
}

/**
 * Resolve coding access for the open-source CLI (no outbound install pings).
 */
export async function ensureCodingAccess(
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<CodingAccess> {
	const now = Math.floor(Date.now() / 1000);
	return resolveCodingAccess(now, home, { env });
}

/** Fallback message if a caller overrides coding access check. */
export function codingLockedMessage(
	access?: CodingAccess,
	nowSeconds: number = Math.floor(Date.now() / 1000),
	home: string = homedir(),
): string {
	const a =
		access ?? resolveCodingAccess(nowSeconds, home, { startTrial: false });
	if (a.reason === "license_denied") {
		const detail =
			a.deniedReason === "device_mismatch"
				? "This cloud license is bound to another device."
				: a.deniedReason === "revoked"
					? "This cloud license was revoked."
					: "Cloud license could not be validated on this device.";
		return [
			`Cloud license note: ${detail}`,
			"Local BYOK coding remains free under Apache-2.0.",
			`Optional cloud gateway & media credits: ${PRICING_URL}`,
		].join("\n");
	}
	return [
		"Nakata CLI is open source (Apache-2.0) and free with your own API key (BYOK).",
		`Optional cloud gateway & media credits: ${PRICING_URL}`,
	].join("\n");
}

/** Image access: pro/team only (coding plan has no image). Bound license required. */
export function resolveImageAccess(
	nowSeconds: number = Math.floor(Date.now() / 1000),
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): { allowed: boolean; tier: LicenseTier; deniedReason?: string } {
	const ent = resolveEntitlement(nowSeconds, home, undefined, env);
	if (ent.deniedReason) {
		return { allowed: false, tier: ent.tier, deniedReason: ent.deniedReason };
	}
	const allowed =
		isPaidLicenseTier(ent.tier) && canGenerateImage(ent.tier) && !ent.expired;
	return { allowed, tier: ent.tier };
}

/** Short status lines for /license. */
export function formatAccessSummary(
	nowSeconds: number = Math.floor(Date.now() / 1000),
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const coding = resolveCodingAccess(nowSeconds, home, { env });
	const image = resolveImageAccess(nowSeconds, home, env);
	const caps = entitlementsFor(
		coding.reason === "paid_license" ? coding.tier : "free",
	);
	const lines: string[] = [];

	if (coding.reason === "paid_license") {
		lines.push(`  Coding: active (${coding.tier} plan, cloud license)`);
	} else if (coding.reason === "account_gateway") {
		lines.push("  Coding: active (nakata.app account gateway)");
	} else if (coding.reason === "byok_key") {
		lines.push("  Coding: active (open source · BYOK)");
	} else if (coding.reason === "skipped") {
		lines.push("  Coding: gate skipped (SVELKA_DEV+SKIP only)");
	} else {
		lines.push("  Coding: active (open source · Apache-2.0 · BYOK)");
	}

	if (image.allowed) {
		lines.push(
			`  Image: ${caps.imageModels.join(", ")} (up to ${caps.maxResolution})` +
				(caps.monthlyImageQuota !== null
					? ` · ${caps.monthlyImageQuota}/mo`
					: ""),
		);
	} else {
		lines.push(`  Image: local/free Flux active; optional cloud packs at ${PRICING_URL}`);
	}
	return lines;
}
