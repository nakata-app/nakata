// License id revocation list. Fetched from the vendor JSON endpoint and cached
// locally. Invalid remote/cache state never clears a previously valid revoke
// list merely because parsing failed.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { atomicWriteFile } from "../utils/atomic-write.ts";

const DEFAULT_URL = "https://nakata.app/svelka-revoked.json";
const CACHE_MAX_AGE_SEC = 6 * 3600;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_IDS = 100_000;
const MAX_ID_CHARS = 128;
const MAX_CLOCK_SKEW_SEC = 300;

export interface RevokeList {
	updated?: string;
	ids: string[];
	fetchedAt?: number;
}

export function revokeCachePath(home: string = homedir()): string {
	return join(home, ".svelka", "revoke-cache.json");
}

function parseIds(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length > MAX_IDS) return null;
	const ids: string[] = [];
	for (const item of value) {
		if (
			typeof item !== "string" ||
			item.length === 0 ||
			item.length > MAX_ID_CHARS
		) {
			return null;
		}
		ids.push(item);
	}
	return [...new Set(ids)];
}

function parseList(value: unknown, requireFetchedAt: boolean): RevokeList | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const ids = parseIds(raw.ids);
	if (!ids) return null;
	if (
		raw.updated !== undefined &&
		(typeof raw.updated !== "string" || raw.updated.length > 256)
	) {
		return null;
	}
	let fetchedAt: number | undefined;
	if (raw.fetchedAt !== undefined) {
		if (
			typeof raw.fetchedAt !== "number" ||
			!Number.isSafeInteger(raw.fetchedAt) ||
			raw.fetchedAt < 0 ||
			raw.fetchedAt > Math.floor(Date.now() / 1000) + MAX_CLOCK_SKEW_SEC
		) {
			return null;
		}
		fetchedAt = raw.fetchedAt;
	} else if (requireFetchedAt) {
		return null;
	}
	return {
		ids,
		...(typeof raw.updated === "string" ? { updated: raw.updated } : {}),
		...(fetchedAt !== undefined ? { fetchedAt } : {}),
	};
}

function readCache(home: string): RevokeList | null {
	const path = revokeCachePath(home);
	if (!existsSync(path)) return null;
	try {
		const text = readFileSync(path, "utf8");
		if (Buffer.byteLength(text, "utf8") > MAX_CACHE_BYTES) return null;
		return parseList(JSON.parse(text) as unknown, true);
	} catch {
		return null;
	}
}

function writeCache(home: string, list: RevokeList): boolean {
	try {
		const path = revokeCachePath(home);
		const fetchedAt = list.fetchedAt ?? Math.floor(Date.now() / 1000);
		const normalized = parseList({ ...list, fetchedAt }, true);
		if (!normalized) return false;
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		atomicWriteFile(path, `${JSON.stringify(normalized)}\n`);
		return true;
	} catch {
		return false;
	}
}

function trustedRevokeUrl(value: string): string | null {
	try {
		const url = new URL(value);
		const loopback =
			url.hostname === "127.0.0.1" ||
			url.hostname === "::1" ||
			url.hostname === "localhost";
		if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
			return null;
		}
		return url.toString();
	} catch {
		return null;
	}
}

/** Sync check against disk cache only (no network). */
export function isRevokedCached(
	licenseId: string,
	home: string = homedir(),
): boolean {
	const cache = readCache(home);
	if (!cache) return false;
	return cache.ids.includes(licenseId);
}

/** Refresh revoke list if cache missing/stale. Never throws. Invalid upstream
 * data preserves the last valid cache instead of replacing it with an empty
 * list. */
export async function checkRevoked(
	licenseId: string,
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	const url = trustedRevokeUrl((env.SVELKA_REVOKE_URL || DEFAULT_URL).trim());
	const now = Math.floor(Date.now() / 1000);
	let cache = readCache(home);
	const stale =
		!cache ||
		!cache.fetchedAt ||
		now - cache.fetchedAt > CACHE_MAX_AGE_SEC;

	if (
		url &&
		stale &&
		env.SVELKA_SKIP_REVOKE_FETCH !== "1"
	) {
		try {
			const response = await fetch(url, {
				signal: AbortSignal.timeout(4000),
				headers: { accept: "application/json", "cache-control": "no-cache" },
			});
			if (response.ok) {
				const remote = parseList(await response.json(), false);
				if (remote) {
					const next: RevokeList = { ...remote, fetchedAt: now };
					if (writeCache(home, next)) cache = next;
				}
			}
		} catch {
			/* keep old cache */
		}
	}

	if (!cache) return false;
	return cache.ids.includes(licenseId);
}
