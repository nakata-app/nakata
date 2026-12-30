import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { activeCacheQuote } from "./cache-price.ts";
import { runtimeHome } from "../profile/runtime.ts";

export interface CustomProviderEntry {
	baseUrl: string;
	apiKeyEnv?: string;
	apiKey?: string;
	stripPrefix?: boolean;
	provider?: Record<string, unknown>;
	/** Per-model OpenRouter provider routing overrides keyed by wireModel id. */
	modelProviders?: Record<string, Record<string, unknown>>;
	cacheQuotes?: Record<string, unknown>;
	contextWindow?: number;
	compactThreshold?: number;
	models: string[];
}

export interface CustomProviderMatch {
	name: string;
	config: CustomProviderEntry;
	wireModel: string;
	/** Effective provider routing object for wireModel (per-model override or provider default). */
	providerRouting?: Record<string, unknown>;
}

interface CustomProvidersFile {
	providers: Record<string, CustomProviderEntry>;
}

interface CacheEntry {
	path: string;
	mtimeMs: number;
	size: number;
	data: CustomProvidersFile;
}

const MAX_CONFIG_BYTES = 256 * 1024;
let cached: CacheEntry | null = null;

function candidateConfigPaths(home: string = runtimeHome()): string[] {
	return [
		join(home, ".nakata", "custom-providers.json"),
		join(home, "custom-providers.json"),
		join(home, ".svelka", "custom-providers.json"),
	];
}

function parseEntry(raw: unknown): CustomProviderEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.baseUrl !== "string" || !obj.baseUrl.trim()) return null;
	if (!Array.isArray(obj.models)) return null;
	const models = [
		...new Set(
			obj.models
				.filter((m): m is string => typeof m === "string")
				.map((m) => m.trim())
				.filter(Boolean),
		),
	];
	if (models.length === 0) return null;
	const entry: CustomProviderEntry = {
		baseUrl: obj.baseUrl.trim().replace(/\/+$/, ""),
		models,
	};
	if (typeof obj.apiKeyEnv === "string" && obj.apiKeyEnv.trim()) {
		entry.apiKeyEnv = obj.apiKeyEnv.trim();
	}
	if (typeof obj.apiKey === "string" && obj.apiKey.trim()) {
		entry.apiKey = obj.apiKey.trim();
	}
	if (typeof obj.stripPrefix === "boolean") {
		entry.stripPrefix = obj.stripPrefix;
	}
	if (obj.provider && typeof obj.provider === "object" && !Array.isArray(obj.provider)) {
		entry.provider = obj.provider as Record<string, unknown>;
	}
	if (
		obj.modelProviders &&
		typeof obj.modelProviders === "object" &&
		!Array.isArray(obj.modelProviders)
	) {
		const parsedModelProviders: Record<string, Record<string, unknown>> = {};
		for (const [modelKey, routing] of Object.entries(
			obj.modelProviders as Record<string, unknown>,
		)) {
			const trimmedKey = modelKey.trim();
			if (
				trimmedKey &&
				routing &&
				typeof routing === "object" &&
				!Array.isArray(routing)
			) {
				parsedModelProviders[trimmedKey] = routing as Record<string, unknown>;
			}
		}
		if (Object.keys(parsedModelProviders).length > 0) {
			entry.modelProviders = parsedModelProviders;
		}
	}
	if (obj.cacheQuotes && typeof obj.cacheQuotes === "object" && !Array.isArray(obj.cacheQuotes)) {
		entry.cacheQuotes = obj.cacheQuotes as Record<string, unknown>;
	}
	if (typeof obj.contextWindow === "number" && Number.isFinite(obj.contextWindow) && obj.contextWindow > 0) {
		entry.contextWindow = Math.floor(obj.contextWindow);
	}
	if (
		typeof obj.compactThreshold === "number" &&
		Number.isFinite(obj.compactThreshold) &&
		obj.compactThreshold > 0
	) {
		entry.compactThreshold = Math.floor(obj.compactThreshold);
	}
	return entry;
}

function parseConfig(raw: unknown): CustomProvidersFile {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { providers: {} };
	}
	const root = raw as Record<string, unknown>;
	const rawProviders = root.providers;
	if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) {
		return { providers: {} };
	}
	const providers: Record<string, CustomProviderEntry> = {};
	for (const [name, value] of Object.entries(rawProviders as Record<string, unknown>)) {
		const trimmed = name.trim();
		if (!trimmed || trimmed.includes("/")) continue;
		const parsed = parseEntry(value);
		if (parsed) providers[trimmed] = parsed;
	}
	return { providers };
}

export function loadCustomProviders(home?: string): CustomProvidersFile {
	const paths = candidateConfigPaths(home);
	const found = paths.find((p) => existsSync(p));
	if (!found) {
		if (!home) cached = null;
		return { providers: {} };
	}
	try {
		const st = statSync(found);
		if (st.size > MAX_CONFIG_BYTES) return { providers: {} };
		if (!home && cached && cached.path === found && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
			return cached.data;
		}
		const data = parseConfig(JSON.parse(readFileSync(found, "utf8")) as unknown);
		if (!home) {
			cached = { path: found, mtimeMs: st.mtimeMs, size: st.size, data };
		}
		return data;
	} catch {
		return { providers: {} };
	}
}

export function customProviderModels(home?: string): string[] {
	const { providers } = loadCustomProviders(home);
	const out: string[] = [];
	for (const [name, entry] of Object.entries(providers)) {
		for (const model of entry.models) {
			out.push(`${name}/${model}`);
		}
	}
	return out;
}

export function modelCacheQuote(id: string) {
	const match = matchCustomProvider(id);
	if (match?.config.baseUrl !== "https://openrouter.ai/api/v1") return;
	return activeCacheQuote(match.config.cacheQuotes?.[match.wireModel], match.providerRouting);
}

export function matchCustomProvider(
	modelId: string,
	home?: string,
): CustomProviderMatch | undefined {
	const slash = modelId.indexOf("/");
	if (slash <= 0 || slash >= modelId.length - 1) return undefined;
	const prefix = modelId.slice(0, slash);
	const rest = modelId.slice(slash + 1);
	const { providers } = loadCustomProviders(home);
	const config = providers[prefix];
	if (!config) return undefined;
	const wireModel = config.stripPrefix === false ? modelId : rest;
	const providerRouting =
		config.modelProviders?.[wireModel] ??
		config.modelProviders?.[rest] ??
		config.provider;
	return {
		name: prefix,
		config,
		wireModel,
		...(providerRouting ? { providerRouting } : {}),
	};
}

/** Resolve per-model OpenRouter routing even when called without a custom-provider prefix (e.g. bare slug). */
export function matchOpenRouterModelRouting(
	baseUrl: string | undefined,
	wireModel: string,
	home?: string,
): Record<string, unknown> | undefined {
	if (!baseUrl || !/^https:\/\/openrouter\.ai\//i.test(baseUrl.trim())) {
		return undefined;
	}
	const { providers } = loadCustomProviders(home);
	for (const entry of Object.values(providers)) {
		if (!/^https:\/\/openrouter\.ai\//i.test(entry.baseUrl)) continue;
		const routing = entry.modelProviders?.[wireModel];
		if (routing) return routing;
	}
	return undefined;
}

function readKeystoreCustomKeys(name: string, home: string): string[] {
	const paths = [
		join(home, ".nakata", "keys.json"),
		join(home, "keys.json"),
		join(home, ".svelka", "keys.json"),
	];
	for (const p of paths) {
		if (!existsSync(p)) continue;
		try {
			const parsed = JSON.parse(readFileSync(p, "utf8")) as {
				providers?: Record<string, unknown>;
			};
			const raw = parsed?.providers?.[name];
			if (Array.isArray(raw)) {
				const keys = raw
					.filter((k): k is string => typeof k === "string")
					.map((k) => k.trim())
					.filter(Boolean);
				if (keys.length > 0) return [...new Set(keys)];
			}
		} catch {
			// Ignore malformed keystore candidate and try next path.
		}
	}
	return [];
}

export function resolveCustomProviderKeys(
	name: string,
	config: CustomProviderEntry,
	env: NodeJS.ProcessEnv = process.env,
	home: string = runtimeHome(),
): string[] {
	const keys: string[] = [];
	if (config.apiKeyEnv) {
		const val = env[config.apiKeyEnv]?.trim();
		if (val) keys.push(val);
	}
	if (config.apiKey?.trim()) keys.push(config.apiKey.trim());
	keys.push(...readKeystoreCustomKeys(name, home));
	return [...new Set(keys)];
}

export function resetCustomProvidersCacheForTest(): void {
	cached = null;
}
