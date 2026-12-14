import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

// Refresh at most once a day: `mnemonics retrieve` loads an embedding model in
// a child process (~590MB RSS), so frequent refreshes hammer an 8GB machine.
export const SESSION_MEMORY_REFRESH_MS = 24 * 60 * 60 * 1000;

export function sessionMemoryCacheFile(cwd: string, namespace: string): string {
	let project = resolve(cwd);
	try { project = realpathSync(project); } catch { /* A missing project still has an isolated key. */ }
	const key = createHash("sha256").update(JSON.stringify([project, namespace])).digest("hex");
	return `session-memory-${key}.json`;
}

export function canUseSessionMemoryCache(cacheMtimeMs: number | null, nowMs = Date.now()): boolean {
	return cacheMtimeMs !== null && Number.isFinite(cacheMtimeMs) &&
		cacheMtimeMs <= nowMs && nowMs - cacheMtimeMs <= SESSION_MEMORY_REFRESH_MS;
}

export function shouldRefreshSessionMemory(
	cacheMtimeMs: number | null,
	nowMs = Date.now(),
): boolean {
	return !canUseSessionMemoryCache(cacheMtimeMs, nowMs);
}

/**
 * The old startup cache is a fallback only. Once per-turn Mnemonics is
 * configured, injecting a 24h-old top-3 cache into the system prompt can
 * conflict with the fresh task-specific retrieval performed by runQuery.
 */
export function shouldUseLegacySessionMemoryCache(
	lean: boolean,
	perTurnUrl: string | undefined,
	enabled = true,
): boolean {
	return enabled && !lean && !perTurnUrl?.trim();
}
