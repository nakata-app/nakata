// Persistence for provider health: survive a svelka restart without trusting disk shapes.
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderType } from "../types/core.ts";
import type { FailureKind } from "./provider-health.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";

const MAX_PROVIDER_HEALTH_STORE_BYTES = 1024 * 1024;
const MAX_REASON_CHARS = 4096;
const PROVIDERS = new Set<ProviderType>([
	"openai", "deepseek", "minimax", "anthropic", "glm", "experiential", "gemini", "openrouter",
	"moonshot", "ollama", "nvidia", "cloudflare", "oauth", "zenith", "xai", "groq", "tokenlab", "custom",
]);
const FAILURE_KINDS = new Set<FailureKind>(["rate_limit", "quota_exhausted", "other"]);

export interface PersistedEntry {
	provider: ProviderType;
	unhealthyUntil: number;
	kind: FailureKind;
	strikes: number;
	lastReason: string;
}

function storePath(): string | undefined {
	const configured = process.env.SVELKA_PROVIDER_HEALTH_STORE;
	// Explicit empty string preserves an opt-out for tests/embedders. Normal
	// Nakata runs persist cooldowns across short-lived CLI processes by default.
	if (configured !== undefined) return configured.trim() || undefined;
	if (process.env.NODE_ENV === "test") return undefined;
	const runtimeHome = process.env.NAKATA_RUNTIME_HOME?.trim() || process.env.SVELKA_RUNTIME_HOME?.trim() || homedir();
	return join(runtimeHome, ".svelka", "provider-health.json");
}

function assertStorePathSafe(path: string): void {
	if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
		throw new Error("provider health store refuses symlink");
	}
}

function isPersistedEntry(value: unknown, now: number): value is PersistedEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const e = value as Record<string, unknown>;
	return typeof e.provider === "string" && PROVIDERS.has(e.provider as ProviderType) &&
		typeof e.unhealthyUntil === "number" && Number.isFinite(e.unhealthyUntil) && e.unhealthyUntil > now &&
		typeof e.kind === "string" && FAILURE_KINDS.has(e.kind as FailureKind) &&
		typeof e.strikes === "number" && Number.isSafeInteger(e.strikes) && e.strikes >= 0 &&
		typeof e.lastReason === "string" && e.lastReason.length <= MAX_REASON_CHARS;
}

export function loadPersistedHealth(now: number = Date.now()): PersistedEntry[] {
	const path = storePath();
	if (!path) return [];
	try {
		assertStorePathSafe(path);
		if (statSync(path).size > MAX_PROVIDER_HEALTH_STORE_BYTES) return [];
		const raw = readFileSync(path, "utf8");
		if (Buffer.byteLength(raw, "utf8") > MAX_PROVIDER_HEALTH_STORE_BYTES) return [];
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((entry): entry is PersistedEntry => isPersistedEntry(entry, now));
	} catch {
		return [];
	}
}

export function savePersistedHealth(entries: PersistedEntry[], now: number = Date.now()): void {
	const path = storePath();
	if (!path) return;
	try {
		assertStorePathSafe(path);
		const active = entries.filter((entry) => isPersistedEntry(entry, now));
		const serialized = JSON.stringify(active);
		if (Buffer.byteLength(serialized, "utf8") > MAX_PROVIDER_HEALTH_STORE_BYTES) return;
		atomicWriteFile(path, serialized);
	} catch {
		// Persistence is advisory and must never break execution.
	}
}
