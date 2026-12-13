import { assertEnterpriseImagePayloadAllowed, assertEnterpriseImageReferenceUploadAllowed, assertEnterpriseUninspectedEgressAllowed } from "../security/enterprise-policy.ts";
/**
 * Image Studio backend, the engine behind `/image`.
 *
 * Four user-facing models (display names hide the real backend ON PURPOSE ,
 * chosen naming; do not change paid names):
 *   1. Nakata Pro → nano-banana-pro          (paid)
 *   2. Nakata     → nano-banana-2 / edit     (paid)
 *   3. GPT-2      → gpt-image-2              (paid)
 *   4. GPT 2.5 Flare    → gpt-image-2-5-flare    (paid, speed-first)
 *   5. GPT 2.5 Sunburst → gpt-image-2-5-sunburst (paid, precision-first)
 *   6. Flux       → free open-weight FLUX.1-schnell via Hugging Face
 *                   (NOT kie.ai; see flux-free.ts)
 *
 * Paid models use kie.ai's unified jobs API. Flux never hits KIE.
 * For image-to-image kie.ai wants public URLs, so local files are uploaded to
 * kie.ai's file-stream-upload first and the returned URLs passed to createTask.
 *
 * Messages anglicized, output dir → svelka_images. The AI prompt-assist pass (Vercel `ai`)
 * is deferred to a later wave. Testability seams added (fetchImpl / pollIntervalMs
 * / pollAttempts / outDir / open) so generate+uploadImage run against a mock fetch
 * with no network/credits, the live kie.ai call is gated on approval.
 */

import { spawn, spawnSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImageContent } from "../types/core.ts";
import { gatewayBaseUrl } from "../provider/index.ts";
import { readStoredAccessToken } from "../auth/store.ts";

const KIE_CREATE = "https://api.kie.ai/api/v1/jobs/createTask";
const KIE_RECORD = "https://api.kie.ai/api/v1/jobs/recordInfo";
const KIE_UPLOAD = "https://kieai.redpandaai.co/api/file-stream-upload";
const KIE_RESPONSES = "https://api.kie.ai/codex/v1/responses";

export type StudioModel = "nakata-pro" | "nakata" | "gpt-2" | "gpt-2-5-flare" | "gpt-2-5-sunburst" | "flux";
export type StudioMode = "t2i" | "i2i";
export type AspectRatio = "3:4" | "4:3" | "16:9" | "9:16";
export type Resolution = "1K" | "2K" | "4K";

export const STUDIO_MODEL_LABELS: Record<StudioModel, string> = {
	"nakata-pro": "Nakata Pro",
	nakata: "Nakata",
	"gpt-2": "GPT-2",
	"gpt-2-5-flare": "GPT 2.5 Flare",
	"gpt-2-5-sunburst": "GPT 2.5 Sunburst",
	flux: "Flux",
};
export const ASPECT_RATIOS: AspectRatio[] = ["3:4", "4:3", "16:9", "9:16"];
export const RESOLUTIONS: Resolution[] = ["1K", "2K", "4K"];

interface ModelSpec {
	t2i: string;
	i2i: string;
	imageParam: "image_input" | "image_urls" | "input_urls";
	maxImages: number;
	maxFileBytes: number;
}

const MODELS: Record<StudioModel, ModelSpec> = {
	"nakata-pro": { t2i: "nano-banana-pro", i2i: "nano-banana-pro", imageParam: "image_input", maxImages: 8, maxFileBytes: 5 * 1024 * 1024 },
	nakata: { t2i: "nano-banana-2-1", i2i: "nano-banana-2-1", imageParam: "image_input", maxImages: 10, maxFileBytes: 5 * 1024 * 1024 },
	"gpt-2": { t2i: "gpt-image-2-text-to-image", i2i: "gpt-image-2-image-to-image", imageParam: "input_urls", maxImages: 10, maxFileBytes: 10 * 1024 * 1024 },
	"gpt-2-5-flare": { t2i: "gpt-image-2-5-flare-text-to-image", i2i: "gpt-image-2-5-flare-image-to-image", imageParam: "input_urls", maxImages: 10, maxFileBytes: 10 * 1024 * 1024 },
	"gpt-2-5-sunburst": { t2i: "gpt-image-2-5-sunburst-text-to-image", i2i: "gpt-image-2-5-sunburst-image-to-image", imageParam: "input_urls", maxImages: 10, maxFileBytes: 10 * 1024 * 1024 },
	// Placeholder spec for validation only. Runtime routes to flux-free.ts (HF).
	flux: {
		t2i: "huggingface/FLUX.1-schnell",
		i2i: "huggingface/FLUX.1-schnell",
		imageParam: "input_urls",
		maxImages: 1,
		maxFileBytes: 10 * 1024 * 1024,
	},
};

const TOTAL_BUDGET_BYTES = 200 * 1024 * 1024; // 200MB total local budget; managed uploads enforce 5MB/image
const ALLOWED_EXT = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const MIME_BY_EXT: Record<string, string> = {
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
};

export interface ValidatedFile {
	path: string;
	bytes: number;
}

export interface ValidationResult {
	ok: boolean;
	files: ValidatedFile[];
	errors: string[];
}

/** kie.ai bearer token from the environment. */
export function apiKey(): string | undefined {
	return process.env.KIE_API_KEY;
}

/** True only when this install can use the managed, plan-metered image gateway. */
export function hasImageGateway(): boolean {
	return Boolean(gatewayBaseUrl() && readStoredAccessToken());
}

export function modelSpec(model: StudioModel): ModelSpec {
	return MODELS[model];
}

/** Minimal LLM surface for prompt assist (production: the provider layer).
 *  `images` carries the user's reference drops so a vision-capable model can see
 *  them while polishing; text-only completers simply ignore the extra arg. */
export type PromptCompleter = (
	systemPrompt: string,
	userText: string,
	images?: ImageContent[],
) => Promise<string>;

export const PROMPT_SYSTEM =
	"You are an expert image-generation prompt engineer. Turn the user's rough idea into ONE single, " +
	"vivid English image-generation prompt. Include subject, composition, lighting (e.g. studio hard light, " +
	"golden hour), color palette, mood, and lens/quality cues. Output ONLY the final prompt text, no " +
	"preamble, no quotes, no explanation, no markdown.";

/**
 * Polish a rough idea into a vivid English image prompt via the LLM. When the
 * caller supplies reference images (and the chosen model can see them) they are
 * forwarded to the completer so the model grounds the prompt in what the user
 * dropped. An empty list is sent as `undefined` so text-only turns stay
 * text-only. The completer is injected so this is unit-testable without a
 * network/model call.
 */
export async function assistPrompt(
	rough: string,
	completer: PromptCompleter,
	refImages?: ImageContent[],
): Promise<string> {
	const images = refImages && refImages.length > 0 ? refImages : undefined;
	const text = await completer(
		PROMPT_SYSTEM,
		rough?.trim() || "Write a detailed image generation prompt.",
		images,
	);
	return text.trim();
}

// ── Image genius layer: deterministic quality boost ─────────────────────────
// A pure, model-aware pass that appends the quality axes a prompt is MISSING
// (lighting, lens/focus, detail fidelity, composition). If the user already
// wrote about an axis, it is left untouched so pose/style variety is preserved
// (a fixed block on every prompt would flatten variety). No LLM, no network:
// this is the deterministic half of the deha layer, fully unit-testable. The
// caller decides whether to apply the result (the wizard asks the user first).

export interface QualityAxis {
	name: string;
	/** If any keyword is already in the prompt, the axis is considered covered. */
	keywords: string[];
	/** The cue appended when the axis is missing, tuned per backend model. */
	cue: Record<StudioModel, string>;
}

export const QUALITY_AXES: QualityAxis[] = [
	{
		name: "lighting",
		keywords: ["light", "lit", "lighting", "shadow", "sunlight", "golden hour", "backlit", "glow", "neon", "candle"],
		cue: {
			"nakata-pro": "cinematic studio lighting with a soft directional key light",
			nakata: "soft natural lighting",
			"gpt-2": "bold stylized lighting",
			"gpt-2-5-flare": "bold stylized lighting",
			"gpt-2-5-sunburst": "bold stylized lighting",
			flux: "soft natural lighting",
		},
	},
	{
		name: "lens",
		keywords: ["lens", "mm", "focus", "bokeh", "depth of field", "aperture", "macro", "telephoto", "wide angle"],
		cue: {
			"nakata-pro": "shot on an 85mm lens, shallow depth of field, crisp bokeh",
			nakata: "50mm lens with gentle background blur",
			"gpt-2": "wide expressive framing",
			"gpt-2-5-flare": "wide expressive framing",
			"gpt-2-5-sunburst": "wide expressive framing",
			flux: "50mm lens with gentle background blur",
		},
	},
	{
		name: "detail",
		keywords: ["detail", "detailed", "photorealistic", "realistic", "hyperreal", "sharp", "crisp", "high resolution", "hi-res", "8k"],
		cue: {
			"nakata-pro": "ultra-detailed, photorealistic, razor-sharp focus",
			nakata: "clean detail, sharp focus",
			"gpt-2": "richly stylized detail",
			"gpt-2-5-flare": "richly stylized detail",
			"gpt-2-5-sunburst": "richly stylized detail",
			flux: "clean detail, sharp focus",
		},
	},
	{
		name: "composition",
		keywords: ["composition", "framing", "framed", "rule of thirds", "centered", "symmetry", "symmetrical", "angle", "close-up", "wide shot"],
		cue: {
			"nakata-pro": "balanced rule-of-thirds composition",
			nakata: "well-framed composition",
			"gpt-2": "dynamic asymmetric composition",
			"gpt-2-5-flare": "dynamic asymmetric composition",
			"gpt-2-5-sunburst": "dynamic asymmetric composition",
			flux: "well-framed composition",
		},
	},
];

export interface EnhanceResult {
	/** The prompt with missing-axis cues appended (equals input when nothing added). */
	enhanced: string;
	/** The cues that were added, in axis order. Empty when the prompt was already rich. */
	added: string[];
	/** True when at least one cue was added (the wizard only asks the user then). */
	changed: boolean;
}

/**
 * Append the quality cues a prompt is missing, model-aware. Case-insensitive,
 * whole-word-ish keyword match (substring, guarded by word boundaries so "lit"
 * does not fire on "quality"). An empty prompt gets every axis. Never mutates
 * an axis the user already covered.
 */
export function enhancePrompt(prompt: string, model: StudioModel): EnhanceResult {
	const base = prompt.trim();
	const hay = base.toLowerCase();
	const has = (kw: string): boolean => {
		const k = kw.toLowerCase();
		// Letter-boundary match: a digit counts as a boundary so "mm" fires on
		// "85mm", while "lit" still does not fire inside "abolition" (bounded by
		// letters on both sides).
		const re = new RegExp(`(?:^|[^a-z])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z])`);
		return re.test(hay);
	};
	const added: string[] = [];
	for (const axis of QUALITY_AXES) {
		if (!axis.keywords.some(has)) added.push(axis.cue[model]);
	}
	if (added.length === 0) return { enhanced: base, added, changed: false };
	// Strip a trailing comma/period so we never produce ", ," or ". ,".
	const stem = base.replace(/[\s,.;]+$/, "");
	const enhanced = stem ? `${stem}, ${added.join(", ")}` : added.join(", ");
	return { enhanced, added, changed: true };
}

/** Extensions the vision layer accepts, mapped to MIME. Mirrors at-mention.ts;
 *  kept local so the image domain owns its decoding (no cli/ back-dependency). */
const REF_IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
};
/** Per-reference cap; oversize images are dropped, never streamed whole. */
const REF_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Read reference-image file paths into base64 ImageContent for a vision turn.
 * Edge-case-first: a non-image extension, missing/oversize/unreadable path or a
 * directory is dropped silently rather than throwing, so one bad drop never
 * sinks the assist (it just runs on whatever survives, down to text-only).
 */
export function loadReferenceImages(
	paths: string[],
	maxBytes: number = REF_IMAGE_MAX_BYTES,
): ImageContent[] {
	const out: ImageContent[] = [];
	for (const p of paths) {
		const mediaType = REF_IMAGE_MIME[path.extname(p).toLowerCase()];
		if (!mediaType) continue; // not an image we can encode
		try {
			const buf = readFileSync(p); // missing / dir (EISDIR) -> throws -> skipped
			if (buf.length > maxBytes) continue;
			out.push({ mediaType, data: buf.toString("base64") });
		} catch {
			continue; // unreadable -> skip, never fatal
		}
	}
	return out;
}

type FetchImpl = typeof fetch;

/** kie.ai returned 401/402/403 on createTask: likely account/credits exhausted. */
export class CreditsError extends Error {
	constructor(public status: number) {
		super(`createTask HTTP ${status}`);
		this.name = "CreditsError";
	}
}

/** kie.ai accepted the task but the render itself came back state=fail /
 *  failCode: the model did not produce an image. kie.ai does not bill a failed
 *  render, so a caller metering paid credits can safely refund on this. This is
 *  DISTINCT from a timeout or a post-success download failure (image was made,
 *  budget spent), which are plain Errors and must NOT be refunded. */
export class RenderFailedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RenderFailedError";
	}
}

/**
 * Validate local image paths against the selected model's limits and the 60MB
 * total budget. Edge-case-first: bad count, oversize, wrong format and missing
 * files are all reported rather than silently dropped.
 */
export async function validateImages(model: StudioModel, paths: string[]): Promise<ValidationResult> {
	const spec = MODELS[model];
	const errors: string[] = [];
	const files: ValidatedFile[] = [];

	if (paths.length === 0) return { ok: false, files, errors: ["No images given."] };
	if (paths.length > spec.maxImages)
		errors.push(`${STUDIO_MODEL_LABELS[model]} accepts at most ${spec.maxImages} images (you gave ${paths.length}).`);

	let total = 0;
	for (const p of paths.slice(0, spec.maxImages)) {
		const ext = path.extname(p).toLowerCase();
		if (!ALLOWED_EXT.has(ext)) {
			errors.push(`${path.basename(p)}: unsupported format (must be jpg/png/webp).`);
			continue;
		}
		let stat: Awaited<ReturnType<typeof fs.stat>>;
		try {
			stat = await fs.stat(p);
		} catch {
			errors.push(`${path.basename(p)}: file not found (${p}).`);
			continue;
		}
		if (!stat.isFile()) {
			errors.push(`${path.basename(p)}: not a file.`);
			continue;
		}
		if (stat.size > spec.maxFileBytes) {
			errors.push(
				`${path.basename(p)}: ${(stat.size / 1024 / 1024).toFixed(1)}MB, ${STUDIO_MODEL_LABELS[model]} allows at most ${spec.maxFileBytes / 1024 / 1024}MB per file.`,
			);
			continue;
		}
		total += stat.size;
		files.push({ path: p, bytes: stat.size });
	}

	if (total > TOTAL_BUDGET_BYTES)
		errors.push(`Total ${(total / 1024 / 1024).toFixed(1)}MB, at most ${TOTAL_BUDGET_BYTES / 1024 / 1024}MB.`);

	return { ok: errors.length === 0 && files.length > 0, files, errors };
}

/**
 * Upload one local image to kie.ai and return its public fileUrl (temporary,
 * auto-deleted after ~3 days). Uses the same KIE_API_KEY bearer token.
 */
export async function uploadImage(localPath: string, key: string, fetchImpl: FetchImpl = fetch): Promise<string> {
	assertEnterpriseImageReferenceUploadAllowed();
	assertEnterpriseImagePayloadAllowed();
	assertEnterpriseUninspectedEgressAllowed("image reference upload", [KIE_UPLOAD]);
	const data = await fs.readFile(localPath);
	const ext = path.extname(localPath).toLowerCase();
	const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
	const form = new FormData();
	form.append("file", new Blob([new Uint8Array(data)], { type: mime }), path.basename(localPath));
	form.append("uploadPath", "images/svelka-i2i");
	form.append("fileName", path.basename(localPath));

	const res = await fetchImpl(KIE_UPLOAD, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}` },
		body: form,
		signal: AbortSignal.timeout(120_000),
	});
	if (!res.ok) throw new Error(`upload HTTP ${res.status}`);
	const j = (await res.json()) as Record<string, any>;
	// kie.ai returns { success, code, msg, data: { downloadUrl, filePath, ... } }.
	const url = j?.data?.downloadUrl ?? j?.data?.fileUrl ?? j?.data?.url ?? j?.fileUrl ?? j?.url;
	if (!url) throw new Error(j?.msg || j?.message || "upload returned no url");
	return url as string;
}

export interface GenerateOptions {
	model: StudioModel;
	mode: StudioMode;
	prompt: string;
	imageUrls?: string[]; // public URLs for i2i (BYOK)
	imagePaths?: string[]; // local files uploaded through the authenticated Nakata gateway
	aspect: AspectRatio;
	resolution: Resolution;
	key: string;
	onStatus?: (msg: string) => void;
	// ── testability / control seams ──
	fetchImpl?: FetchImpl;
	pollIntervalMs?: number;
	pollAttempts?: number;
	outDir?: string;
	/** Open the result with `open` when done (default true; tests pass false). */
	open?: boolean;
	/** Normalize the downloaded artifact to a real JPEG file. */
	outputFormat?: "source" | "jpg";
}

export interface GenerateResult {
	path: string;
	modelLabel: string;
	realModel: string;
	/** Images left this month on the paid plan. Only set on the gateway path
	 *  (BYOK/kie.ai-direct has no concept of our quota). */
	creditsRemaining?: number;
}

/** kie.ai returned 401/402/403 on the gateway /images call: plan/credits issue.
 *  Carries the backend's own message (e.g. "insufficient image credits (have
 *  X, need Y)") instead of a generic status string. */
export class GatewayCreditsError extends Error {
	constructor(public status: number, message: string) {
		super(message);
		this.name = "GatewayCreditsError";
	}
}

/** Download a finished image URL and write it to disk (shared by both the
 *  direct kie.ai poll path and the single-shot gateway path). */
async function downloadAndSave(
	imageUrl: string,
	model: StudioModel,
	realModel: string,
	doFetch: FetchImpl,
	opts: Pick<GenerateOptions, "outDir" | "open" | "outputFormat" | "onStatus">,
): Promise<Omit<GenerateResult, "creditsRemaining">> {
	opts.onStatus?.("Downloading…");
	assertEnterpriseUninspectedEgressAllowed("image generation", [imageUrl]);
	const imgRes = await doFetch(imageUrl, { signal: AbortSignal.timeout(60_000) });
	if (!imgRes.ok) throw new Error(`download HTTP ${imgRes.status}`);
	const buffer = Buffer.from(await imgRes.arrayBuffer());

	// Pick extension from the content-type so a PNG result isn't mislabeled .jpg.
	const ct = imgRes.headers.get("content-type") || "";
	const sourceExt = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
	const ext = opts.outputFormat === "jpg" ? "jpg" : sourceExt;
	const outDir = opts.outDir ?? path.join(os.homedir(), "Desktop", "svelka_images");
	await fs.mkdir(outDir, { recursive: true });
	const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const outPath = path.join(outDir, `${model}_${ts}.${ext}`);
	if (opts.outputFormat === "jpg" && sourceExt !== "jpg") {
		const sourcePath = path.join(outDir, `${model}_${ts}.source.${sourceExt}`);
		await fs.writeFile(sourcePath, buffer);
		const converted = spawnSync(
			"sips",
			[
				"-s", "format", "jpeg",
				"-s", "formatOptions", "95",
				sourcePath,
				"--out", outPath,
			],
			{ stdio: "ignore" },
		);
		await fs.rm(sourcePath, { force: true });
		if (converted.status !== 0) {
			await fs.rm(outPath, { force: true });
			throw new Error("JPEG conversion failed (macOS sips is required)");
		}
	} else {
		await fs.writeFile(outPath, buffer);
	}
	if (opts.open !== false) spawn("open", [outPath], { detached: true, stdio: "ignore" }).unref();

	return { path: outPath, modelLabel: STUDIO_MODEL_LABELS[model], realModel };
}

/**
 * Single-shot generation through our metered gateway (cli-gateway.js
 * POST /images): billed to us, deducts the plan's img credits, enforces the
 * monthly quota server-side. Nakata Pro is managed-plan-only; the other paid
 * models use this gateway when configured and direct KIE (BYOK) otherwise.
 */
async function generateViaGateway(
	opts: GenerateOptions,
	base: string,
	token: string,
): Promise<GenerateResult> {
	const doFetch = opts.fetchImpl ?? fetch;
	const spec = MODELS[opts.model];
	const realModel = opts.mode === "i2i" ? spec.i2i : spec.t2i;

	const body: Record<string, unknown> = {
		prompt: opts.prompt,
		aspect_ratio: opts.aspect,
		resolution: opts.resolution,
		model: realModel,
	};
	if (opts.mode === "i2i" && !opts.imageUrls?.length && !opts.imagePaths?.length)
		throw new Error("image-to-image needs at least one input image");
	if (opts.mode === "i2i" && opts.imageUrls?.length) body.image_urls = opts.imageUrls;

	let requestBody: BodyInit = JSON.stringify(body);
	if (opts.mode === "i2i" && opts.imagePaths?.length) {
		const form = new FormData();
		form.append("metadata", JSON.stringify(body));
		for (const [index, filePath] of opts.imagePaths.entries()) {
			const bytes = await fs.readFile(filePath);
			const ext = path.extname(filePath).toLowerCase();
			const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
			form.append("image_" + index, new Blob([new Uint8Array(bytes)], { type: mime }), path.basename(filePath));
		}
		requestBody = form;
	}

	opts.onStatus?.("Sending request…");
	const res = await doFetch(`${base}/images`, {
		method: "POST",
		headers: { Authorization: "Bearer " + token, ...(requestBody instanceof FormData ? {} : { "Content-Type": "application/json" }) },
		body: requestBody,
		// Server-side pollTask budgets 75x8s = 600s for the kie.ai job
		// (generate.js). This must exceed that or a slow-but-successful
		// generation gets killed client-side while the server keeps working.
		signal: AbortSignal.timeout(640_000),
	});
	const j = (await res.json().catch(() => ({}))) as Record<string, any>;
	if (!res.ok) {
		const message = j?.error?.message || `gateway HTTP ${res.status}`;
		if (res.status === 401 || res.status === 402 || res.status === 403)
			throw new GatewayCreditsError(res.status, message);
		throw new Error(message);
	}
	if (!j?.image_url) throw new Error("gateway returned no image_url");

	const saved = await downloadAndSave(j.image_url, opts.model, realModel, doFetch, opts);
	return { ...saved, creditsRemaining: typeof j.credits_remaining === "number" ? j.credits_remaining : undefined };
}

/**
 * Run a generation end to end: createTask → poll recordInfo → download the
 * result into the output dir (and open it). Throws a clear error on any failure.
 */
export async function generate(opts: GenerateOptions): Promise<GenerateResult> {
	if (opts.mode === "i2i") assertEnterpriseImageReferenceUploadAllowed();
	// Free Flux is Hugging Face, never kie.ai.
	if (opts.model === "flux") {
		if (opts.mode === "i2i") {
			throw new Error(
				"Free Flux is text-to-image only (Hugging Face FLUX.1-schnell). " +
					"For image-to-image use --model nakata or nakata-pro (KIE, paid).",
			);
		}
		const { generateFreeFlux } = await import("./flux-free.ts");
		const r = await generateFreeFlux({
			prompt: opts.prompt,
			aspect: opts.aspect,
			resolution: opts.resolution === "4K" ? "2K" : opts.resolution,
			fetchImpl: opts.fetchImpl,
			outDir: opts.outDir,
			open: opts.open,
			onStatus: opts.onStatus,
		});
		return { path: r.path, modelLabel: r.modelLabel, realModel: r.realModel };
	}

	// Nakata Pro is managed-plan-only. Its rejection must reach the caller:
	// falling through to a local KIE key would bypass the plan gate. BYOK below
	// is only for the non-Pro paid models when no gateway is active.
	const base = gatewayBaseUrl();
	const gatewayToken = base ? readStoredAccessToken() : null;
	if (opts.model === "nakata-pro" && !(base && gatewayToken)) {
		throw new Error("Nakata Pro requires an active Nakata plan. Run /activate and check /credits.");
	}
	if (base && gatewayToken) {
		assertEnterpriseUninspectedEgressAllowed("image generation", [`${base}/images`], opts.prompt);
		return generateViaGateway(opts, base, gatewayToken);
	}
	assertEnterpriseUninspectedEgressAllowed("image generation", [KIE_CREATE, KIE_RECORD], opts.prompt);

	const doFetch = opts.fetchImpl ?? fetch;
	const spec = MODELS[opts.model];
	const realModel = opts.mode === "i2i" ? spec.i2i : spec.t2i;
	const auth = { Authorization: `Bearer ${opts.key}` };
	const resolution = opts.resolution;

	const input: Record<string, unknown> = {
		prompt: opts.prompt,
		aspect_ratio: opts.aspect,
		resolution,
	};
	if (opts.mode === "i2i") {
		if (!opts.imageUrls || opts.imageUrls.length === 0)
			throw new Error("image-to-image needs at least one input image");
		input[spec.imageParam] = opts.imageUrls;
	}

	opts.onStatus?.("Sending request…");
	// kie.ai occasionally returns a transient 5xx (502/503/504 gateway hiccup) on
	// createTask; retry a few times with backoff before giving up. 4xx is a real
	// client error (bad payload/auth) and is NOT retried.
	let cr: Awaited<ReturnType<FetchImpl>> | null = null;
	const createBackoffs = [2000, 5000, 10000];
	for (let attempt = 0; ; attempt++) {
		try {
			cr = await doFetch(KIE_CREATE, {
				method: "POST",
				headers: { ...auth, "Content-Type": "application/json" },
				body: JSON.stringify({ model: realModel, input }),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (e) {
			// network/timeout error: treat like a transient failure
			if (attempt >= createBackoffs.length) throw e;
			opts.onStatus?.(`Retrying (network)…`);
			await new Promise((r) => setTimeout(r, createBackoffs[attempt]));
			continue;
		}
		if (cr.ok) break;
		if (cr.status === 401 || cr.status === 402 || cr.status === 403)
			throw new CreditsError(cr.status);
		const retriable = cr.status >= 500 && cr.status < 600;
		if (!retriable || attempt >= createBackoffs.length)
			throw new Error(`createTask HTTP ${cr.status}`);
		opts.onStatus?.(`Retrying (HTTP ${cr.status})…`);
		await new Promise((r) => setTimeout(r, createBackoffs[attempt]));
	}
	const cj = (await cr!.json()) as Record<string, any>;
	const taskId = cj?.data?.taskId;
	if (!taskId) throw new Error(cj?.msg || cj?.message || "no taskId");

	opts.onStatus?.("Generating image…");
	const interval = opts.pollIntervalMs ?? 3000;
	const attempts = opts.pollAttempts ?? 80;
	let imageUrl: string | null = null;
	for (let i = 0; i < attempts; i++) {
		await new Promise((r) => setTimeout(r, interval));
		const pr = await doFetch(`${KIE_RECORD}?taskId=${encodeURIComponent(taskId)}`, { headers: auth, signal: AbortSignal.timeout(15_000) });
		if (!pr.ok) continue;
		const d = ((await pr.json()) as Record<string, any>)?.data;
		if (!d) continue;
		if (d.state === "success") {
			const rj = JSON.parse(d.resultJson || "{}");
			imageUrl = rj?.resultUrls?.[0] ?? null;
			break;
		}
		if (d.failCode || d.state === "fail") throw new RenderFailedError(d.failMsg || "image generation failed");
	}
	if (!imageUrl) throw new Error("timed out waiting for image");

	return downloadAndSave(imageUrl, opts.model, realModel, doFetch, opts);
}

// ── AI Director: gpt-5.5 fashion director + identity-locked render ───────────
// The proven fashion flow (fashion_director_pipeline/run.py, live-verified):
// reference images (first = the model/subject, rest = garments/products,
// optional pose ref) + a short user brief → gpt-5.5 (kie Responses API)
// writes the FINAL 4-part render prompt → nano-banana-pro renders with the
// image_input field (the field that actually locks identity; image_urls was
// the historical identity-drift bug). The user's brief WINS over every
// default: framing, camera angle, pose, lighting and background written by
// the user are applied verbatim; defaults only fill what the brief leaves out.

/** Hard-earned director recipe. {brief} and {roleMap} are substituted. */
export const STYLIST_DIRECTOR_INSTRUCTION =
	"You are a senior fashion creative director writing the FINAL render prompt for an image model " +
	"that receives ALL reference images as image_input. {roleMap} " +
	"Write ONE complete render prompt using this 4-part structure:\n" +
	"PART 1 REFERENCE ROLE LOCK: Image 1 = subject identity only; copy the exact face, hair, skin tone " +
	"and proportions faithfully; do NOT beautify, symmetrize, smooth or swap in a different model; keep " +
	"the real asymmetry. Each garment image = that garment only; preserve its exact colour, fabric, " +
	"construction, volume and length; add nothing that is not shown. Do not blend roles between images. " +
	"PRODUCT INSPECTION: before writing, inspect every garment image and describe ONLY features you can " +
	"actually see (pockets, buttons, zips, collar, belt loops, seams, print). NEVER invent a feature, " +
	"colour, accessory or extra product that is not visibly in the references; when unsure whether a " +
	"feature exists, leave it out.\n" +
	"PART 2 STYLING + POSE + FRAMING: the user's request is: \"{brief}\". Follow the user's requested " +
	"framing, camera angle, pose, lighting and background EXACTLY when given, they override every " +
	"default below. Complete the look only where the user left gaps. Default pose when unspecified: a " +
	"varied, confident editorial stance (for this render lean toward: {poseHint}), NOT a stiff " +
	"catalogue stand. WALKING RULE: never write a walking or mid-stride pose on your own; walking is " +
	"allowed ONLY when the user's request explicitly asks for it. POCKET RULE: hands in pockets are allowed " +
	"ONLY when a referenced garment visibly has pockets, and even then use it sparingly as one option " +
	"among many, never as the default stance; if no garment shows pockets, do not write any hand in a " +
	"pocket. STYLING MINIMALISM: keep added styling quiet and minimal; every added piece exists only to " +
	"make the REFERENCED garment(s) the hero of the shot, never to compete with them. Default framing " +
	"when unspecified: pick from full body head-to-toe / knees-to-head / waist-up, choosing the tightest " +
	"frame that still keeps EVERY referenced garment fully and clearly visible (a skirt or shoes force " +
	"a wider frame).\n" +
	"PART 3 BACKGROUND + LIGHT: only if the user did not specify them, default to a pure bright WHITE " +
	"high-key seamless studio (#FFFFFF infinity cove), no grey/cream/beige, no walls, no props, soft " +
	"shadow under the feet only.\n" +
	"PART 4 NEGATIVES: altered/beautified/symmetrized face, different model, wrong garment colour, " +
	"redesigned garment, bad hands, bad anatomy, extra limbs; plus the opposites of whatever background/" +
	"framing the user asked for.\n" +
	"Avoid the words elegant/timeless/refined/polished/sophisticated (they push it toward cheap " +
	"catalogue). Output ONLY the final prompt text, no preamble, no markdown.";

/**
 * Default pose families rotated across renders (the direction:
 * contrapposto-weighted, arms-bent-back variants; NO hand-in-pocket here, that
 * is governed solely by the POCKET RULE). Only steers the DEFAULT: a pose
 * written in the user's brief always wins.
 */
export const POSE_HINTS: string[] = [
	"classic contrapposto, weight on one leg, arms relaxed and bent back at the elbows, hands loosely behind the hips",
	"contrapposto with the shoulder line countering the hips, both arms swept behind, elbows softly bent",
	"contrapposto, one arm bent back behind the waist, the other hand lightly adjusting a sleeve or collar",
	"relaxed contrapposto lean, hands clasped low behind the back, chin slightly lifted",
	"contrapposto with a gentle torso twist, one hand at the hip, the other arm bent back at the elbow",
	"weight shifted onto the back leg, arms angled behind the body from the elbows, open chest, calm gaze",
];

/** Pick the pose hint for this render (index seam for deterministic tests). */
export function pickPoseHint(index?: number): string {
	const i = index ?? Math.floor(Math.random() * POSE_HINTS.length);
	return POSE_HINTS[((i % POSE_HINTS.length) + POSE_HINTS.length) % POSE_HINTS.length]!;
}

/** Role map line for N reference images (1 subject + garments [+ pose ref]). */
export function stylistRoleMap(refCount: number): string {
	if (refCount <= 1) return "Image 1 = the EXCLUSIVE subject identity (the model).";
	const garments = refCount - 1;
	const garmentPart =
		garments === 1
			? "Image 2 = the EXCLUSIVE hero garment that must be worn."
			: `Images 2-${refCount} = the EXCLUSIVE garments/products that must all be worn or carried.`;
	return `Image 1 = the EXCLUSIVE subject identity (the model). ${garmentPart}`;
}

export interface DirectorResult {
	prompt: string;
	credits: number;
}

/**
 * Ask gpt-5.5 (kie Responses API) to write the final render prompt.
 * Vision over the reference urls, medium effort (proven cost/quality point;
 * high is ~32x the cost for no visible gain). Throws on HTTP/parse failure or
 * an empty answer, the caller decides the fallback.
 */
export async function directorPrompt(opts: {
	brief: string;
	imageUrls: string[];
	key: string;
	effort?: "low" | "medium" | "high";
	fetchImpl?: FetchImpl;
	/** Deterministic pose-family pick for tests; production rotates randomly. */
	poseHintIndex?: number;
}): Promise<DirectorResult> {
	assertEnterpriseImagePayloadAllowed();
	assertEnterpriseUninspectedEgressAllowed("AI Director prompt generation", [KIE_RESPONSES], opts.brief);
	const doFetch = opts.fetchImpl ?? fetch;
	const instruction = STYLIST_DIRECTOR_INSTRUCTION
		.replace("{roleMap}", stylistRoleMap(opts.imageUrls.length))
		.replace("{brief}", opts.brief.replace(/"/g, "'"))
		.replace("{poseHint}", pickPoseHint(opts.poseHintIndex));
	const content: Record<string, unknown>[] = [{ type: "input_text", text: instruction }];
	for (const u of opts.imageUrls) content.push({ type: "input_image", image_url: u });
	const res = await doFetch(KIE_RESPONSES, {
		method: "POST",
		headers: { Authorization: `Bearer ${opts.key}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "gpt-5-5",
			stream: false,
			reasoning: { effort: opts.effort ?? "medium" },
			input: [{ role: "user", content }],
		}),
		signal: AbortSignal.timeout(300_000),
	});
	if (!res.ok) throw new Error(`director HTTP ${res.status}`);
	const d = (await res.json()) as Record<string, any>;
	let text = "";
	for (const item of d?.output ?? []) {
		for (const c of item?.content ?? []) {
			if (c?.type === "output_text") text += c?.text ?? "";
		}
	}
	text = text.trim();
	if (!text) throw new Error("director returned an empty prompt");
	return { prompt: text, credits: Number(d?.credits_consumed) || 0 };
}

/**
 * Deterministic fallback when the director is unreachable/empty: a compact,
 * generic 4-part prompt built from the brief alone. Weaker than gpt-5.5 (no
 * per-garment detail) but the run still produces an image instead of dying.
 */
export function fallbackStylistPrompt(brief: string, refCount: number): string {
	return (
		`${stylistRoleMap(refCount)} Reproduce the subject's exact face, hair, skin tone and proportions ` +
		"without beautifying, symmetrizing or replacing them; reproduce each referenced garment's exact " +
		"colour, fabric and construction, adding nothing not shown. " +
		`Fulfill this request exactly, including any framing, camera angle, pose, lighting or background ` +
		`it specifies: ${brief}. ` +
		"Where the request is silent: full body head-to-toe editorial frame, confident contrapposto pose, " +
		"pure bright WHITE seamless studio background (#FFFFFF), high-key soft light, soft contact shadow " +
		"under the feet only. NEGATIVES: altered or beautified face, different model, wrong garment colour, " +
		"redesigned garment, stiff catalogue pose, grey or beige background, bad hands, bad anatomy, extra limbs."
	);
}

export interface StylistOptions {
	/** Short user request; may carry framing/angle/pose/lighting/background. */
	brief: string;
	/** Local reference paths. FIRST = the model/subject, the rest = garments. */
	imagePaths: string[];
	aspect: AspectRatio;
	resolution: Resolution;
	key: string;
	onStatus?: (msg: string) => void;
	// testability seams (mirror GenerateOptions)
	fetchImpl?: FetchImpl;
	pollIntervalMs?: number;
	pollAttempts?: number;
	outDir?: string;
	open?: boolean;
}

export interface StylistResult extends GenerateResult {
	/** The final render prompt that was sent (director's or the fallback). */
	promptUsed: string;
	/** gpt-5.5 credits reported by kie (0 when the fallback was used). */
	directorCredits: number;
	/** True when the director failed and the deterministic fallback ran. */
	usedFallback: boolean;
}

/**
 * Full AI Director run: validate refs → upload → gpt-5.5 director (fallback on
 * failure, the run never dies at that step) → identity-locked nano-banana-pro
 * render. Model is pinned to nakata-pro: it is the only backend wired to
 * image_input, the field the identity lock depends on.
 */
export async function generateStylist(opts: StylistOptions): Promise<StylistResult> {
	assertEnterpriseImagePayloadAllowed();
	if (opts.imagePaths.length === 0)
		throw new Error("AI Director needs at least one reference image (the first one is the model/subject).");
	const brief = opts.brief.trim() || "contemporary fashion editorial";

	const v = await validateImages("nakata-pro", opts.imagePaths);
	if (!v.ok) throw new Error(`Reference validation failed:\n${v.errors.map((e) => `  - ${e}`).join("\n")}`);

	const urls: string[] = [];
	for (let i = 0; i < v.files.length; i++) {
		opts.onStatus?.(`Uploading reference ${i + 1}/${v.files.length}…`);
		urls.push(await uploadImage(v.files[i]!.path, opts.key, opts.fetchImpl));
	}

	opts.onStatus?.("Fashion director is writing the shot…");
	let promptUsed: string;
	let directorCredits = 0;
	let usedFallback = false;
	try {
		const d = await directorPrompt({ brief, imageUrls: urls, key: opts.key, fetchImpl: opts.fetchImpl });
		promptUsed = d.prompt;
		directorCredits = d.credits;
	} catch {
		// Director down/empty: degrade to the deterministic prompt, keep going.
		promptUsed = fallbackStylistPrompt(brief, urls.length);
		usedFallback = true;
		opts.onStatus?.("Director unavailable, using the built-in shot template…");
	}

	// 4K renders have been measured at 100-230s; give the poll loop headroom
	// beyond generate()'s 240s default so a slow 4K job is not misreported as
	// a timeout.
	const r = await generate({
		model: "nakata-pro",
		mode: "i2i",
		prompt: promptUsed,
		imageUrls: urls,
		aspect: opts.aspect,
		resolution: opts.resolution,
		key: opts.key,
		onStatus: opts.onStatus,
		fetchImpl: opts.fetchImpl,
		pollIntervalMs: opts.pollIntervalMs,
		pollAttempts: opts.pollAttempts ?? 160,
		outDir: opts.outDir,
		open: opts.open,
	});
	return { ...r, promptUsed, directorCredits, usedFallback };
}
