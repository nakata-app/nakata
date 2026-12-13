// Client side of the bundled-LLM plan. Exchanges a signed license token for a
// spend-capped runtime key and stores only that customer-scoped key locally.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_KEY_FILE_BYTES = 128 * 1024;
const MAX_KEY_CHARS = 64 * 1024;
const MAX_MODEL_CHARS = 512;

export interface BundledLlmKey {
	key: string;
	limit: number;
	model: string;
	fetchedAt: string;
}

function keyPath(): string {
	return join(homedir(), ".svelka", "llm-key.json");
}

function parseBundledKey(value: unknown): BundledLlmKey | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (
		typeof raw.key !== "string" ||
		!raw.key ||
		raw.key.length > MAX_KEY_CHARS ||
		typeof raw.limit !== "number" ||
		!Number.isFinite(raw.limit) ||
		raw.limit <= 0 ||
		typeof raw.model !== "string" ||
		!raw.model ||
		raw.model.length > MAX_MODEL_CHARS ||
		typeof raw.fetchedAt !== "string" ||
		!Number.isFinite(Date.parse(raw.fetchedAt))
	) {
		return null;
	}
	return {
		key: raw.key,
		limit: raw.limit,
		model: raw.model,
		fetchedAt: raw.fetchedAt,
	};
}

export function loadBundledKey(): BundledLlmKey | null {
	try {
		const text = readFileSync(keyPath(), "utf8");
		if (Buffer.byteLength(text, "utf8") > MAX_KEY_FILE_BYTES) return null;
		return parseBundledKey(JSON.parse(text) as unknown);
	} catch {
		return null;
	}
}

export interface KeyUsage {
	usage: number;
	limit: number | null;
	limitRemaining: number | null;
}

/** Live spend/cap for an OpenRouter runtime key. */
export async function fetchKeyUsage(
	key: string,
	fetchImpl: typeof fetch = fetch,
): Promise<KeyUsage | null> {
	if (!key || key.length > MAX_KEY_CHARS) return null;
	try {
		const response = await fetchImpl("https://openrouter.ai/api/v1/key", {
			headers: { Authorization: `Bearer ${key}` },
			signal: AbortSignal.timeout(8_000),
		});
		if (!response.ok) return null;
		const body = (await response.json()) as { data?: unknown };
		if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
			return null;
		}
		const data = body.data as Record<string, unknown>;
		const usage =
			typeof data.usage === "number" && Number.isFinite(data.usage) && data.usage >= 0
				? data.usage
				: null;
		if (usage === null) return null;
		const limit =
			typeof data.limit === "number" && Number.isFinite(data.limit) && data.limit >= 0
				? data.limit
				: null;
		const limitRemaining =
			typeof data.limit_remaining === "number" &&
			Number.isFinite(data.limit_remaining) &&
			data.limit_remaining >= 0
				? data.limit_remaining
				: limit !== null
					? Math.max(0, limit - usage)
					: null;
		return { usage, limit, limitRemaining };
	} catch {
		return null;
	}
}
