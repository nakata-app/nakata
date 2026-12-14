/**
 * Local Ollama model list (/api/tags) for the Models panel.
 *
 * Same contract philosophy as vision.ts's capability probe: NEVER THROWS —
 * any failure (daemon down, bad JSON, timeout) resolves to null so the panel
 * degrades to an "offline" status line instead of crashing the input loop.
 * Injectable fetch + env keep it unit-testable without a live daemon.
 */

import { localOllamaBase } from "./vision.ts";

export interface OllamaTagModel {
	name: string;
	sizeBytes: number;
	quantization?: string;
	family?: string;
	modified?: string;
}

export interface OllamaTagsResult {
	base: string;
	models: OllamaTagModel[];
}

/** Injectable fetch for the probe (same shape as vision.ts's TagsFetchLike). */
export type TagsFetchLike = (
	url: string,
	init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; text(): Promise<string> }>;

// A local daemon that is mid-load (reading a 2.5–5 GB GGUF from an external
// drive or allocating Metal buffers) routinely takes 3–12s to answer /api/tags
// (live 2026-11-21: 2_000ms aborted every request with broken pipe and made the
// Models panel's Ollama tab show "down / 0 models"). 15s covers cold loads
// while still bounding an actually hung socket.
const DEFAULT_TIMEOUT_MS = 15_000;

/** List the local Ollama daemon's pulled models. Returns null when the daemon
 *  is unreachable, non-200, or the payload is malformed — never throws. */
export async function fetchOllamaTags(
	opts: {
		base?: string;
		env?: Record<string, string | undefined>;
		fetchImpl?: TagsFetchLike;
		signal?: AbortSignal;
		timeoutMs?: number;
	} = {},
): Promise<OllamaTagsResult | null> {
	const base = (opts.base ?? localOllamaBase(opts.env)).replace(/\/$/, "");
	const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as TagsFetchLike);
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const signal = opts.signal
		? AbortSignal.any([opts.signal, timeout.signal])
		: timeout.signal;
	try {
		const res = await fetchImpl(`${base}/api/tags`, { signal });
		if (!res.ok) return null;
		const data = JSON.parse(await res.text()) as {
			models?: Array<{
				model?: string;
				name?: string;
				size?: number;
				modified_at?: string;
				details?: {
					quantization_level?: string;
					families?: string[] | null;
				};
			}>;
		};
		const models = (data.models ?? [])
			.map((m) => ({
				name: m.name ?? m.model ?? "",
				sizeBytes: m.size ?? 0,
				quantization: m.details?.quantization_level,
				family: m.details?.families?.[0] ?? undefined,
				modified: m.modified_at,
			}))
			.filter((m) => m.name.length > 0)
			.sort((a, b) => a.name.localeCompare(b.name));
		return { base, models };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
