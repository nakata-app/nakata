// BYOK keystore: user's provider API keys, stored locally in
// <runtimeHome>/.svelka/keys.json. Missing means empty; malformed existing state
// is never overwritten by a later /key mutation.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import type { ProviderType } from "../types/core.ts";

export type { ProviderType };

interface KeystoreFile {
	providers: Partial<Record<ProviderType, string[]>>;
}

const KNOWN_PROVIDERS: readonly ProviderType[] = [
	"deepseek",
	"minimax",
	"anthropic",
	"glm",
	"evren",
	"experiential",
	"refuseless",
	"gemini",
	"openrouter",
	"moonshot",
	"ollama",
	"nvidia",
	"cloudflare",
	"zenith",
	"xai",
	"groq",
	"tokenlab",
	"openai",
];
const MAX_KEYSTORE_BYTES = 2 * 1024 * 1024;
const MAX_KEYS_PER_PROVIDER = 1_000;
const MAX_KEY_CHARS = 64 * 1024;

function keystorePath(home: string): string {
	return join(home, ".svelka", "keys.json");
}

function normalizeKeys(keys: string[]): string[] {
	return [
		...new Set(
			keys
				.map((key) => key.trim())
				.filter((key) => key.length > 0 && key.length <= MAX_KEY_CHARS),
		),
	];
}

function parseKeystore(value: unknown): KeystoreFile | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const root = value as Record<string, unknown>;
	if (!root.providers || typeof root.providers !== "object" || Array.isArray(root.providers)) {
		return null;
	}
	const providers: Partial<Record<ProviderType, string[]>> = {};
	for (const [name, rawKeys] of Object.entries(root.providers as Record<string, unknown>)) {
		if (!isKnownProvider(name)) return null;
		if (!Array.isArray(rawKeys) || rawKeys.length > MAX_KEYS_PER_PROVIDER) return null;
		if (
			!rawKeys.every(
				(key) => typeof key === "string" && key.trim().length > 0 && key.length <= MAX_KEY_CHARS,
			)
		) {
			return null;
		}
		providers[name] = normalizeKeys(rawKeys as string[]);
	}
	return { providers };
}

function readKeystore(home: string, strict: boolean): KeystoreFile {
	const path = keystorePath(home);
	if (!existsSync(path)) return { providers: {} };
	try {
		const text = readFileSync(path, "utf8");
		if (Buffer.byteLength(text, "utf8") > MAX_KEYSTORE_BYTES) {
			throw new Error("keystore exceeds size limit");
		}
		const parsed = parseKeystore(JSON.parse(text) as unknown);
		if (!parsed) throw new Error("keystore schema invalid");
		return parsed;
	} catch (error) {
		if (strict) {
			throw new Error(
				`BYOK keystore is unreadable/corrupt; refusing to overwrite it: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		// Reads fail closed to "no usable local key" without destroying the file.
		return { providers: {} };
	}
}

function writeKeystore(store: KeystoreFile, home: string): void {
	const path = keystorePath(home);
	const validated = parseKeystore(store);
	if (!validated) throw new Error("refusing to persist invalid BYOK keystore state");
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteFile(path, `${JSON.stringify(validated, null, 2)}\n`);
}

function mutateKeystore<T>(
	home: string,
	fn: (store: KeystoreFile) => T,
): T {
	const path = keystorePath(home);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	return withDirLock(`${path}.lock`, () => {
		const store = readKeystore(home, true);
		const result = fn(store);
		if (Object.keys(store.providers).length === 0) {
			rmSync(path, { force: true });
		} else {
			writeKeystore(store, home);
		}
		return result;
	});
}

export function isKnownProvider(name: string): name is ProviderType {
	return (KNOWN_PROVIDERS as readonly string[]).includes(name);
}

export function listKeystoreProviders(home: string = runtimeHome()): string[] {
	return Object.keys(readKeystore(home, false).providers).sort();
}

export function keystoreKeys(
	provider: ProviderType,
	home: string = runtimeHome(),
): string[] {
	return normalizeKeys(readKeystore(home, false).providers[provider] ?? []);
}

export function hasByokKey(
	provider: ProviderType,
	home: string = runtimeHome(),
): boolean {
	return keystoreKeys(provider, home).length > 0;
}

export function saveKeystoreKey(
	provider: ProviderType,
	key: string,
	home: string = runtimeHome(),
): void {
	const normalized = key.trim();
	if (!normalized || normalized.length > MAX_KEY_CHARS) {
		throw new Error("invalid provider API key");
	}
	mutateKeystore(home, (store) => {
		store.providers[provider] = normalizeKeys([
			...(store.providers[provider] ?? []),
			normalized,
		]);
	});
}

export function removeKeystoreProvider(
	provider: ProviderType,
	home: string = runtimeHome(),
): boolean {
	const path = keystorePath(home);
	if (!existsSync(path)) return false;
	return mutateKeystore(home, (store) => {
		if (!store.providers[provider]) return false;
		delete store.providers[provider];
		return true;
	});
}

export function customBaseUrlSet(env: NodeJS.ProcessEnv): boolean {
	return Boolean(
		env.OPENAI_BASE_URL?.trim() || env.SVELKA_GATEWAY_BASE_URL?.trim(),
	);
}

export { KNOWN_PROVIDERS };
