// Local entitlement cache. Production resolver entries are HMAC-sealed with
// the authenticated bearer so a writable cache file cannot manufacture paid
// access during the bounded offline grace window.
import { createHmac, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import type { AccountSnapshot, Subscription } from "./types.ts";

export const ENTITLEMENT_CACHE_TTL_MS = 5 * 60_000;
export const ENTITLEMENT_OFFLINE_GRACE_MS = 24 * 60 * 60_000;

interface LegacyCacheFile {
	accountId: string;
	snapshot: AccountSnapshot;
}

interface SealedCacheFile {
	version: 2;
	payload: string;
	mac: string;
}

const MAC_RE = /^[0-9a-f]{64}$/;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const SUBSCRIPTION_STATUSES = new Set<Subscription["status"]>([
	"active",
	"trialing",
	"grace_period",
	"past_due",
	"cancelled",
	"expired",
	"inactive",
	"free",
]);

function cachePath(home: string): string {
	return join(home, ".svelka", "account-entitlements.json");
}

function macFor(payload: string, key: string): string {
	return createHmac("sha256", key)
		.update("svelka-entitlement-cache-v2\0")
		.update(payload)
		.digest("hex");
}

function sameMac(a: string, b: string): boolean {
	if (!MAC_RE.test(a) || !MAC_RE.test(b)) return false;
	return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function stringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= 10_000 &&
		value.every(
			(item) =>
				typeof item === "string" && item.length > 0 && item.length <= 512,
		)
	);
}

function validSnapshot(value: unknown): value is AccountSnapshot {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const raw = value as Record<string, unknown>;
	const identity = raw.identity as Record<string, unknown> | undefined;
	const subscription = raw.subscription as Record<string, unknown> | undefined;
	const entitlements = raw.entitlements as Record<string, unknown> | undefined;
	if (!identity || !subscription || !entitlements) return false;
	if (
		typeof identity.accountId !== "string" ||
		!identity.accountId ||
		identity.accountId.length > 512 ||
		(identity.email !== undefined &&
			(typeof identity.email !== "string" || identity.email.length > 2_048))
	)
		return false;
	if (
		typeof subscription.plan !== "string" ||
		!subscription.plan ||
		subscription.plan.length > 128 ||
		typeof subscription.status !== "string" ||
		!SUBSCRIPTION_STATUSES.has(subscription.status as Subscription["status"])
	)
		return false;
	if (
		!stringArray(entitlements.features) ||
		!stringArray(entitlements.providerAccess)
	)
		return false;
	if (entitlements.quotas !== undefined) {
		if (
			!entitlements.quotas ||
			typeof entitlements.quotas !== "object" ||
			Array.isArray(entitlements.quotas)
		)
			return false;
		for (const value of Object.values(
			entitlements.quotas as Record<string, unknown>,
		)) {
			if (
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				value < 0
			)
				return false;
		}
	}
	return (
		(raw.source === "gateway" || raw.source === "cache") &&
		typeof raw.fetchedAt === "number" &&
		Number.isFinite(raw.fetchedAt) &&
		raw.fetchedAt >= 0
	);
}

function parseLegacy(value: unknown): LegacyCacheFile | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (
		typeof raw.accountId !== "string" ||
		!raw.accountId ||
		!validSnapshot(raw.snapshot) ||
		raw.snapshot.identity.accountId !== raw.accountId
	)
		return null;
	return { accountId: raw.accountId, snapshot: raw.snapshot };
}

/** The historical two-argument form remains for tests/tools. Production
 * resolver supplies integrityKey and therefore writes a sealed v2 envelope. */
export function saveEntitlementCache(
	snapshot: AccountSnapshot,
	home: string = runtimeHome(),
	integrityKey?: string,
): void {
	if (!validSnapshot(snapshot)) return;
	const path = cachePath(home);
	try {
		const legacy: LegacyCacheFile = {
			accountId: snapshot.identity.accountId,
			snapshot,
		};
		const serialized = integrityKey
			? (() => {
					const payload = JSON.stringify(legacy);
					const sealed: SealedCacheFile = {
						version: 2,
						payload,
						mac: macFor(payload, integrityKey),
					};
					return JSON.stringify(sealed);
				})()
			: JSON.stringify(legacy);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		atomicWriteFile(path, `${serialized}\n`);
		try {
			chmodSync(path, 0o600);
		} catch {
			/* best-effort perms */
		}
	} catch {
		/* a cache write failure must never break online resolution */
	}
}

/** `expectedAccountId` may be omitted only for a sealed lookup. The bearer MAC
 * then provides the account/session binding, which lets production reuse cache
 * before it has re-fetched the opaque server account id. Unsealed legacy cache
 * still requires an exact expected account id. */
export function loadEntitlementCache(
	expectedAccountId: string | undefined,
	home: string = runtimeHome(),
	integrityKey?: string,
): AccountSnapshot | null {
	const path = cachePath(home);
	if (!existsSync(path)) return null;
	try {
		const rawText = readFileSync(path, "utf8");
		if (Buffer.byteLength(rawText, "utf8") > MAX_CACHE_BYTES) return null;
		const value = JSON.parse(rawText) as unknown;
		let file: LegacyCacheFile | null = null;
		if (integrityKey) {
			if (!value || typeof value !== "object" || Array.isArray(value)) return null;
			const sealed = value as Record<string, unknown>;
			if (
				sealed.version !== 2 ||
				typeof sealed.payload !== "string" ||
				typeof sealed.mac !== "string" ||
				!MAC_RE.test(sealed.mac) ||
				!sameMac(sealed.mac, macFor(sealed.payload, integrityKey))
			)
				return null;
			file = parseLegacy(JSON.parse(sealed.payload) as unknown);
		} else {
			if (!expectedAccountId) return null;
			file = parseLegacy(value);
		}
		if (!file) return null;
		if (expectedAccountId && file.accountId !== expectedAccountId) return null;
		return { ...file.snapshot, source: "cache" };
	} catch {
		return null;
	}
}

export function clearEntitlementCache(home: string = runtimeHome()): void {
	try {
		rmSync(cachePath(home), { force: true });
	} catch {
		/* already gone */
	}
}

function ageMs(snapshot: AccountSnapshot, now: number): number | null {
	const age = now - snapshot.fetchedAt;
	return Number.isFinite(age) && age >= 0 ? age : null;
}

export function cacheIsFresh(
	snapshot: AccountSnapshot,
	now: number = Date.now(),
): boolean {
	const age = ageMs(snapshot, now);
	return age !== null && age < ENTITLEMENT_CACHE_TTL_MS;
}

export function cacheIsWithinOfflineGrace(
	snapshot: AccountSnapshot,
	now: number = Date.now(),
): boolean {
	const age = ageMs(snapshot, now);
	return age !== null && age < ENTITLEMENT_OFFLINE_GRACE_MS;
}
