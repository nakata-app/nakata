import { assertEnterpriseImagePayloadAllowed, assertEnterpriseUninspectedEgressAllowed } from "../security/enterprise-policy.ts";
// Vision fallback. The main model may be text-only (DeepSeek, most reasoners).
// When a message carries an image and the main model cannot read it, we make a
// SIDE call to an alternate vision-capable model, then hand the resulting TEXT
// description back to the main model. The main model never sees raw pixels; it
// sees a caption produced by the fallback.
//
// Chain (in order): primary = Gemini, secondary = NVIDIA NIM. Both expose an
// OpenAI-compatible /chat/completions endpoint that accepts image_url content
// blocks, so we use a plain fetch (no SDK / no new dependency). The fetch is
// injectable so every path is unit-testable with zero network and zero keys.
//
// Graceful degrade: if NO fallback key is configured, vision is skipped (never a
// crash) and the caller gets a clear, model-readable note instead of a caption.

import type { ConversationMessage, } from "../types/core.ts";
import { awaitWithSignal } from "../utils/abortable.ts";

// ── Capability detection ────────────────────────────────────────────────────

// Text-only model families we KNOW cannot read images. Anything not matched here
// is treated as text-only by default (safe: triggers the fallback rather than
// silently dropping the image at a model that would reject it).
const VISION_CAPABLE_PATTERNS: RegExp[] = [
	// OpenAI multimodal: gpt-4o, gpt-4o-mini, gpt-4-vision, gpt-4-turbo (vision), gpt-4.1, gpt-5*, gpt-6*, o3/o4 (vision).
	/^gpt-4o/i,
	/^gpt-4(\.1)?(-turbo)?$/i,
	/^gpt-4-vision/i,
	/^gpt-4\.1/i,
	/^gpt-[56]/i,
	/^o3/i,
	/^o4/i,
	// Anthropic: every Claude 3+ (opus/sonnet/haiku/fable/mythos, and numbered
	// 3-9) is multimodal per Anthropic's docs. Matches bare ids and the bedrock
	// "us.anthropic." prefix.
	// claude-2 / claude-instant (no opus/sonnet/haiku/fable/mythos, not 3+)
	// correctly stay false.
	/^(?:us\.anthropic\.)?claude-(?:opus|sonnet|haiku|fable|mythos|[3-9])/i,
	// Gemini is multimodal across the board.
	/^gemini/i,
	/^gemma[34]/i,
	/^kimi-k[23]/i,
	// Explicit "vision" marker in the model id (NVIDIA NIM, Qwen-VL, llava, etc.).
	/vision/i,
	/-vl(-|$)/i,
	/llava/i,
	// Ollama vision kataloğu (ollama.com/search?c=vision ve kütüphane slug'ları):
	// Qwen2.5-VL'nin catalog id'si TIRESİZ ("qwen2.5vl:7b"), MiniCPM-V ve
	// Moondream aileleri doğuştan VLM — hiçbirinde "-vision"/"llava" işareti yok.
	/^qwen[\w.]*vl/i,
	/^minicpm/i,
	/^moondream/i,
	// Grok-4+ is multimodal (xAI vision support).
	/^grok-4/i,
	// Ollama OlympicCoder-V (bare and the Ollama-library -v tag). Anchored so
	// the plain "olympiccoder" coding model stays text-only.
	/^olympiccoder-v$/i,
	// GLM-5.3-Flash is the FIRST natively multimodal model in Z.ai's GLM-5 series
	// (ollama.com/library/glm-5.3-flash + HF zai-org/GLM-5.3-Flash, 2026-08-27).
	// glm-5.3 / glm-5.2 / glm-5.1 stay text-only — deliberately NOT matched here.
	/^glm-5\.3-flash/i,
	/^glm-ocr/i,
	// Refuseless abliterated models flagged vision:true by its own live
	// /v1/models (2026-12-12). glm-5.3-abliterated (no -flash) stays text-only,
	// matching the API's vision:false.
	/^deepseek-v4\.1-flash-abliterated/i,
	/^kimi-k3\.1-pro-abliterated/i,
	/^qwen4-35b-abliterated/i,
	// Abliteration AI catalog, input_modalities ["text","image"] (2026-12-12).
	/^abliterated-model$/i,
	/^abliterated-model-large-flash$/i,
];

/** Routing namespaces that prefix a model id without changing its capabilities.
 *  config.model keeps namespaced ids ("ollama/gemma3", "groq/...", "openai/...")
 *  so the namespace must be ignored when judging vision support; otherwise every
 *  anchored pattern fails against e.g. "ollama/gemma3" and the model is wrongly
 *  treated as text-only (images get captioned/skipped instead of sent). */
const CAPABILITY_NAMESPACES = ["ollama/", "groq/", "openai/", "refuseless/"];

function stripCapabilityNamespace(model: string): string {
	for (const ns of CAPABILITY_NAMESPACES) {
		if (model.startsWith(ns)) return model.slice(ns.length);
	}
	return model;
}

/**
 * Can this model read images directly (no fallback needed)?
 * Conservative: unknown models are reported text-only so the image is routed to
 * a real vision model rather than handed to a model that would 400 on it.
 * Namespaced ids ("ollama/gemma3", "groq/qwen3-vl") are matched on the bare id.
 */
export function modelSupportsVision(model: string): boolean {
	if (!model) return false;
	if (VISION_CAPABLE_PATTERNS.some((re) => re.test(model))) return true;
	const bare = stripCapabilityNamespace(model);
	return bare !== model && VISION_CAPABLE_PATTERNS.some((re) => re.test(bare));
}

// ── Live Ollama capability probe ────────────────────────────────────────────

/** When the active Ollama base URL points at a LOCAL runtime (default
 *  http://localhost:11434), the runtime itself knows each pulled model's real
 *  capabilities: /api/tags → details.families includes "clip" exactly for
 *  models whose GGUF carries a vision projector. This is ground truth the
 *  static pattern list cannot know (user-pulled VLMs, new library slugs), so
 *  before falling back to a caption we ask the runtime. Ollama Cloud
 *  (https://ollama.com/v1) does NOT expose this metadata, so the probe is only
 *  worthwhile for local bases. */
const OLLAMA_CAPABILITY_CACHE_MS = 60_000;
const ollamaVisionCache = new Map<
	string,
	{ at: number; vision: boolean }
>();

const DEFAULT_LOCAL_OLLAMA = "http://localhost:11434";

function isLocalOllamaBase(baseUrl: string): boolean {
	try {
		const u = new URL(baseUrl);
		return u.hostname === "localhost" || u.hostname === "127.0.0.1";
	} catch {
		return false;
	}
}

/** Resolve the local Ollama base URL the same way provider/index.ts does
 *  (OLLAMA_BASE_URL override, default localhost). Exported for tests. */
export function localOllamaBase(
	env: Record<string, string | undefined> = process.env,
): string {
	return env.OLLAMA_BASE_URL?.trim() || DEFAULT_LOCAL_OLLAMA;
}

/** Injectable fetch for the probe (same shape as FetchLike but /api/tags is a
 *  plain GET with no body). */
export type TagsFetchLike = (
	url: string,
	init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; text(): Promise<string> }>;

/** Ask the local Ollama runtime whether a model (bare or "ollama/"-namespaced
 *  id, tag suffix allowed) has the clip vision family. Cached per base URL for
 *  OLLAMA_CAPABILITY_CACHE_MS so a turn with several image-bearing turns pays
 *  one probe. NEVER THROWS: on any error returns false so the caller falls
 *  back to the static decision (conservative text-only) instead of crashing. */
export async function supportsVisionViaOllama(
	model: string,
	opts: {
		base?: string;
		signal?: AbortSignal;
		fetchImpl?: TagsFetchLike;
		env?: Record<string, string | undefined>;
	} = {},
): Promise<boolean> {
	opts.signal?.throwIfAborted();
	const base = opts.base ?? localOllamaBase(opts.env);
	if (!isLocalOllamaBase(base)) return false; // cloud: no capability metadata
	const bare = stripCapabilityNamespace(model).split(":")[0] ?? "";
	if (!bare) return false;
	const cached = ollamaVisionCache.get(base);
	if (cached && Date.now() - cached.at < OLLAMA_CAPABILITY_CACHE_MS) {
		return ollamaTagCache.get(base)?.has(bare) ?? false;
	}
	const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as TagsFetchLike);
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), 2_000);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal;
	try {
		const res = await awaitWithSignal(() => fetchImpl(`${base.replace(/\/$/, "")}/api/tags`, { signal }), signal);
		if (!res.ok) return false;
		const data = JSON.parse(await awaitWithSignal(() => res.text(), signal)) as {
			models?: Array<{
				model?: string;
				details?: { families?: string[] | null };
			}>;
		};
		const visionModels = new Set<string>();
		for (const m of data.models ?? []) {
			const fams = m.details?.families;
			if (!fams || !fams.includes("clip")) continue;
			const name = (m.model ?? "").split(":")[0];
			if (name) visionModels.add(name);
		}
		ollamaVisionCache.set(base, { at: Date.now(), vision: true });
		ollamaTagCache.set(base, visionModels);
		return visionModels.has(bare);
	} catch {
		opts.signal?.throwIfAborted();
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/** Bare-model → clip-family cache per base URL (filled by the probe). */
const ollamaTagCache = new Map<string, Set<string>>();

/** Test hook: drop the probe caches. */
export function clearOllamaVisionCache(): void {
	ollamaVisionCache.clear();
	ollamaTagCache.clear();
}

// ── Image + config types ────────────────────────────────────────────────────

export interface VisionImage {
	/** "image/png", "image/jpeg", … */
	mediaType: string;
	/** Base64-encoded image bytes (no data: prefix). */
	dataBase64: string;
}

export interface VisionProviderSpec {
	name: string;
	/** OpenAI-compatible /chat/completions URL. */
	url: string;
	model: string;
	apiKey: string;
}

export interface VisionConfig {
	/** Ordered fallback chain; empty when no keys are configured. */
	chain: VisionProviderSpec[];
}

const GEMINI_OPENAI_BASE =
	"https://generativelanguage.googleapis.com/v1beta/openai";
const NVIDIA_NIM_BASE = "https://integrate.api.nvidia.com/v1";

/**
 * Build the fallback chain from the environment. Primary = Gemini, secondary =
 * NVIDIA NIM. A provider is included ONLY if its key is present, so a missing
 * key removes that link instead of producing a broken (keyless) call. With no
 * keys at all the chain is empty and the caller degrades gracefully.
 */
export function loadVisionConfig(
	env: Record<string, string | undefined> = process.env,
): VisionConfig {
	const chain: VisionProviderSpec[] = [];

	const geminiKey = env.GEMINI_API_KEY?.trim();
	if (geminiKey) {
		const base = env.SVELKA_VISION_GEMINI_BASE_URL?.trim() || GEMINI_OPENAI_BASE;
		chain.push({
			name: "gemini",
			url: `${base.replace(/\/$/, "")}/chat/completions`,
			model: env.SVELKA_VISION_GEMINI_MODEL?.trim() || "gemini-2.5-flash",
			apiKey: geminiKey,
		});
	}

	const nvidiaKey = env.NVIDIA_API_KEY?.trim();
	if (nvidiaKey) {
		const base = env.SVELKA_VISION_NVIDIA_BASE_URL?.trim() || NVIDIA_NIM_BASE;
		chain.push({
			name: "nvidia",
			url: `${base.replace(/\/$/, "")}/chat/completions`,
			model:
				env.SVELKA_VISION_NVIDIA_MODEL?.trim() ||
				"nvidia/nemotron-3.5-super-vl-120b-a12b",
			apiKey: nvidiaKey,
		});
	}

	return { chain };
}

// ── Fallback execution ──────────────────────────────────────────────────────

export interface VisionResult {
	/** True when a fallback produced a caption. */
	ok: boolean;
	/** The caption text (when ok) or a model-readable skip/error note (when not). */
	text: string;
	/** Which provider answered, when ok. */
	provider?: string;
	/** Each provider that was tried and how it failed (for diagnostics/tests). */
	attempts: Array<{ provider: string; error: string }>;
}

/** Injectable fetch so tests run with no network and no keys. */
export type FetchLike = (
	url: string,
	init: {
		method: string;
		headers: Record<string, string>;
		body: string;
		signal?: AbortSignal;
	},
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const DEFAULT_PROMPT =
	"Describe this image in detail for a text-only assistant. " +
	"Transcribe any visible text verbatim. Be factual; do not speculate.";

/**
 * Try each provider in the chain until one returns a caption. Returns a result
 * object (never throws): on total failure ok=false and `text` is a note the main
 * model can read so the turn still makes sense.
 *
 * Edge cases handled: empty chain (no keys) -> graceful skip note; no images ->
 * skip note; provider HTTP error / network throw -> recorded attempt, next link
 * tried; malformed JSON or empty content -> treated as a provider failure.
 */
export async function describeImagesViaFallback(
	images: VisionImage[],
	config: VisionConfig,
	opts: {
		prompt?: string;
		fetchImpl?: FetchLike;
		signal?: AbortSignal;
		maxTokens?: number;
	} = {},
): Promise<VisionResult> {
	assertEnterpriseImagePayloadAllowed();
	opts.signal?.throwIfAborted();
	const attempts: VisionResult["attempts"] = [];

	if (images.length === 0) {
		return {
			ok: false,
			text: "[vision skipped: no image in the message]",
			attempts,
		};
	}
	if (config.chain.length === 0) {
		return {
			ok: false,
			text:
				"[vision unavailable: this model cannot read images and no vision " +
				"fallback is configured. Set GEMINI_API_KEY or NVIDIA_API_KEY to enable it.]",
			attempts,
		};
	}

	const fetchImpl = opts.fetchImpl ?? defaultFetch;
	const prompt = opts.prompt ?? DEFAULT_PROMPT;

	for (const provider of config.chain) {
		opts.signal?.throwIfAborted();
		try {
			const text = await callVisionProvider(
				provider,
				images,
				prompt,
				fetchImpl,
				opts.signal,
				opts.maxTokens ?? 1024,
			);
			opts.signal?.throwIfAborted();
			if (text.trim().length > 0) {
				return { ok: true, text, provider: provider.name, attempts };
			}
			attempts.push({
				provider: provider.name,
				error: "empty response",
			});
		} catch (err) {
			opts.signal?.throwIfAborted();
			attempts.push({
				provider: provider.name,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	return {
		ok: false,
		text:
			"[vision fallback failed: " +
			attempts.map((a) => `${a.provider}: ${a.error}`).join("; ") +
			"]",
		attempts,
	};
}

async function callVisionProvider(
	provider: VisionProviderSpec,
	images: VisionImage[],
	prompt: string,
	fetchImpl: FetchLike,
	signal: AbortSignal | undefined,
	maxTokens: number,
): Promise<string> {
	assertEnterpriseUninspectedEgressAllowed("vision fallback image inspection", [provider.url], prompt);
	const content: Array<Record<string, unknown>> = [
		{ type: "text", text: prompt },
		...images.map((img) => ({
			type: "image_url",
			image_url: {
				url: `data:${img.mediaType};base64,${img.dataBase64}`,
			},
		})),
	];

	const res = await fetchImpl(provider.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${provider.apiKey}`,
		},
		body: JSON.stringify({
			model: provider.model,
			max_tokens: maxTokens,
			messages: [{ role: "user", content }],
			// Nemotron-VL is a reasoning model: without this it answers into
			// reasoning_content and returns content: null.
			...(provider.name === "nvidia"
				? { chat_template_kwargs: { enable_thinking: false } }
				: {}),
		}),
		signal,
	});

	if (!res.ok) {
		// Read the body for the error detail, but never let a body-read failure mask
		// the original HTTP status.
		let detail = "";
		try {
			detail = (await res.text()).slice(0, 300);
		} catch {
			/* ignore */
		}
		throw new Error(`HTTP ${res.status}${detail ? ` ${detail}` : ""}`);
	}

	const raw = await res.text();
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("non-JSON response");
	}
	const text = extractContent(parsed);
	if (text === undefined) throw new Error("no content in response");
	return text;
}

/** Pull the assistant text from an OpenAI-compatible chat completion body. */
function extractContent(body: unknown): string | undefined {
	const choices = (body as { choices?: unknown }).choices;
	if (!Array.isArray(choices) || choices.length === 0) return undefined;
	const msg = (choices[0] as { message?: { content?: unknown; reasoning_content?: unknown } })
		.message;
	const content = msg?.content;
	if (typeof content === "string") return content;
	// Some providers return content as an array of parts.
	if (Array.isArray(content)) {
		const joined = content
			.map((p) =>
				typeof p === "string"
					? p
					: typeof (p as { text?: unknown }).text === "string"
						? (p as { text: string }).text
						: "",
			)
			.join("");
		return joined.length > 0 ? joined : undefined;
	}
	// Reasoning VLMs may answer entirely into reasoning_content.
	const reasoning = msg?.reasoning_content;
	if (typeof reasoning === "string" && reasoning.trim().length > 0) return reasoning;
	return undefined;
}

const defaultFetch: FetchLike = async (url, init) => {
	const r = await fetch(url, init);
	return { ok: r.ok, status: r.status, text: () => r.text() };
};

// ── Routing ─────────────────────────────────────────────────────────────────

export interface VisionRouteDecision {
	/** True when the fallback path should run (main model is text-only + images present). */
	useFallback: boolean;
	/** Why the decision went the way it did (for logs/tests). */
	reason:
		| "no-images"
		| "main-model-vision-capable"
		| "fallback-needed";
}

/**
 * Decide whether to route images through the fallback for a given main model.
 * No image -> nothing to do. Main model can see -> let it read directly. Main
 * model is text-only AND there is an image -> fallback.
 */
export function routeVision(
	mainModel: string,
	images: VisionImage[],
): VisionRouteDecision {
	if (images.length === 0) return { useFallback: false, reason: "no-images" };
	if (modelSupportsVision(mainModel)) {
		return { useFallback: false, reason: "main-model-vision-capable" };
	}
	return { useFallback: true, reason: "fallback-needed" };
}

/**
 * End-to-end: given the main model and an image-bearing message, resolve the
 * vision content as TEXT to fold back into the main model's prompt. When the
 * main model can already see images this is a no-op (returns undefined, signaling
 * "pass the image through untouched"). Otherwise it runs the fallback chain and
 * returns a caption (or a graceful skip/error note). Cancellation is propagated.
 */
export async function resolveVisionText(
	mainModel: string,
	images: VisionImage[],
	opts: {
		config?: VisionConfig;
		/** Fold already checked the active runtime once for this history. */
		capabilityChecked?: boolean;
		prompt?: string;
		fetchImpl?: FetchLike;
		signal?: AbortSignal;
		maxTokens?: number;
		env?: Record<string, string | undefined>;
	} = {},
): Promise<{ decision: VisionRouteDecision; result?: VisionResult }> {
	opts.signal?.throwIfAborted();
	const decision = routeVision(mainModel, images);
	if (!decision.useFallback) return { decision };
	// Live probe: a LOCAL Ollama runtime knows its pulled models' real vision
	// capability (clip family) even when the static list does not. Ask it before
	// spending a caption call; if it says vision-capable, treat as pass-through.
	if (!opts.capabilityChecked && (
		mainModel.startsWith("ollama/") ||
		localOllamaBase(opts.env).includes("localhost")
	)) {
		if (await supportsVisionViaOllama(mainModel, {
			env: opts.env,
			signal: opts.signal,
			fetchImpl: opts.fetchImpl as TagsFetchLike | undefined,
		})) {
			return { decision: { useFallback: false, reason: "main-model-vision-capable" } };
		}
	}
	const config = opts.config ?? loadVisionConfig(opts.env);
	const result = await describeImagesViaFallback(images, config, {
		prompt: opts.prompt,
		fetchImpl: opts.fetchImpl,
		signal: opts.signal,
		maxTokens: opts.maxTokens,
	});
	opts.signal?.throwIfAborted();
	return { decision, result };
}

// ── Conversation folding ──────────────────────────────────────────────────────

/** The resolver foldVisionFallback calls; defaults to resolveVisionText, injected
 *  in tests so the fold logic is exercised without a network/model call. */
export type VisionResolver = (
	model: string,
	images: VisionImage[],
	opts?: { signal?: AbortSignal },
) => Promise<{ decision: VisionRouteDecision; result?: VisionResult }>;

/**
 * Pre-send transform: if the active model cannot see images, replace EVERY user
 * turn's images with a TEXT caption from the vision fallback so a text-only model
 * still gets the content (instead of the provider dropping/rejecting the image).
 * Folding every image-bearing turn (not just the last) matters after a mid-session
 * vision->text-only model switch, which leaves raw images on earlier turns. The
 * fold is OBSERVABLE, not silent: the injected note names the model and says the
 * images were described, and it lands in the persisted transcript. A vision-capable
 * model, or a history with no images, is returned UNTOUCHED (same array reference)
 * so the common path pays only a cheap capability check. Cancellation propagates
 * without accepting late captions or starting further requests.
 */
export async function foldVisionFallback(
	messages: ConversationMessage[],
	model: string,
	resolve: VisionResolver = (m, images, options) => resolveVisionText(m, images, { ...options, capabilityChecked: true }),
	opts: { signal?: AbortSignal } = {},
): Promise<ConversationMessage[]> {
	opts.signal?.throwIfAborted();
	if (modelSupportsVision(model)) return messages;
	const indices = messages.flatMap((m, i) => (m.type === "user" || m.type === "tool_result") && m.images?.length ? [i] : []);
	// Görselsiz normal sorgular hiçbir yerel probe/model isteği başlatmamalı.
	if (indices.length === 0) return messages;
	if (await supportsVisionViaOllama(model, { signal: opts.signal })) return messages;

	let changed = false;
	let next = 0;
	const out = [...messages];
	const worker = async () => {
		while (next < indices.length) {
			opts.signal?.throwIfAborted();
			const index = indices[next++]!;
			const source = messages[index];
			if (source.type !== "user" && source.type !== "tool_result") continue;
			const images: VisionImage[] = source.images!.map(im => ({ mediaType: im.mediaType, dataBase64: im.data }));
			const { result } = await awaitWithSignal(() => resolve(model, images, { signal: opts.signal }), opts.signal);
			opts.signal?.throwIfAborted();
			if (!result) continue;
			changed = true;
			const n = images.length;
			const note = `[${n} attached image${n === 1 ? "" : "s"} could not be shown to the active model ` +
				`'${model}'; described by a vision model below]`;
			out[index] = source.type === "user"
				? { type: "user", content: source.content ? source.content + "\n\n" + note + "\n" + result.text : note + "\n" + result.text }
				: { ...source, content: source.content + "\n\n" + note + "\n" + result.text, images: undefined };
		}
	};
	await Promise.all(Array.from({ length: Math.min(3, indices.length) }, () => worker()));
	opts.signal?.throwIfAborted();
	return changed ? out : messages;
}
