import { assertEnterpriseImageReferenceUploadAllowed, assertEnterpriseUninspectedEgressAllowed } from "../security/enterprise-policy.ts";
/**
 * Video Studio backend for `/video`.
 *
 * User-facing models (paid, customer price = KIE cost × 4):
 *   1. seedance     → bytedance/seedance-2
 *   2. seedance-2.5 → bytedance/seedance-2-5 (30s / 4K)
 *   3. kling-pro    → kling-3.0/video (mode=pro)
 *
 * Same kie.ai jobs API as Image Studio (createTask → poll recordInfo → download).
 * Default path is image-to-video when --img is given; plain prompt is t2v.
 */

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { apiKey as imageApiKey, uploadImage, CreditsError, type PromptCompleter } from "../image/studio.ts";
import { gatewayBaseUrl } from "../provider/index.ts";
import { readStoredAccessToken } from "../auth/store.ts";

const KIE_CREATE = "https://api.kie.ai/api/v1/jobs/createTask";
const KIE_RECORD = "https://api.kie.ai/api/v1/jobs/recordInfo";

export type VideoModel = "seedance" | "seedance-2.5" | "kling-pro";
export type VideoMode = "t2v" | "i2v";
export type VideoAspect = "1:1" | "4:3" | "3:4" | "16:9" | "9:16" | "21:9";
export type VideoResolution = "480p" | "720p" | "1080p" | "4k";

export const VIDEO_MODEL_LABELS: Record<VideoModel, string> = {
	seedance: "Seedance 2.0",
	"seedance-2.5": "Seedance 2.5",
	"kling-pro": "Kling 3.0 Pro",
};

/** kie.ai accepts different aspect sets per model (docs.kie.ai, 2026-07-21):
 *  seedance-2 also takes "adaptive" (matches the reference image/video's own
 *  ratio) but that's dropped here — a value with no fixed ratio read as
 *  confusing next to concrete ones like 16:9 in the picker (2026-07-22).
 *  seedance-2-5 takes the same 6 fixed ratios (plus adaptive, dropped).
 *  kling-3.0/video only takes 1:1|9:16|16:9. */
export const VIDEO_ASPECTS_BY_MODEL: Record<VideoModel, VideoAspect[]> = {
	seedance: ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9"],
	"seedance-2.5": ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9"],
	"kling-pro": ["1:1", "9:16", "16:9"],
};
/** Union of every aspect accepted by any model — used for the initial token
 *  parse before the model flag is resolved; the final per-model check happens
 *  after the full argument list is parsed. */
export const VIDEO_ASPECTS: VideoAspect[] = ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9"];
export const VIDEO_RESOLUTIONS: VideoResolution[] = ["480p", "720p", "1080p", "4k"];
export const VIDEO_DURATIONS = [4, 5, 6, 8, 10, 12, 15] as const;
export type VideoDuration = (typeof VIDEO_DURATIONS)[number];

/** Backend model id on kie createTask. */
export function realVideoModel(model: VideoModel): string {
	switch (model) {
		case "seedance":
			return "bytedance/seedance-2";
		case "seedance-2.5":
			return "bytedance/seedance-2-5";
		default:
			return "kling-3.0/video";
	}
}

export function apiKey(): string | undefined {
	return imageApiKey();
}

type FetchImpl = typeof fetch;

export interface GenerateVideoOptions {
	model: VideoModel;
	mode: VideoMode;
	prompt: string;
	/** Local path or already-uploaded public URL for i2v first frame. */
	imagePath?: string;
	/** Optional already-public URL (skips upload). */
	imageUrl?: string;
	/** Additional local reference frames (repeatable --img). Uploaded in order;
	 *  first image = first frame, the rest are reference images (seedance
	 *  reference_image_urls max 9, kling image_urls max 2 = first+last frame). */
	imagePaths?: string[];
	/** Additional already-public reference URLs (skips upload). */
	imageUrls?: string[];
	/** Seedance only: local video files for camera-motion reference (max 3,
	 *  mp4/mov, 2-15s each, kie reference_video_urls). */
	videoRefPaths?: string[];
	/** Seedance only: already-public video reference URLs (skips upload). */
	videoRefUrls?: string[];
	duration: VideoDuration;
	aspect: VideoAspect;
	/** Seedance only. */
	resolution?: VideoResolution;
	key: string;
	onStatus?: (msg: string) => void;
	fetchImpl?: FetchImpl;
	pollIntervalMs?: number;
	pollAttempts?: number;
	outDir?: string;
	open?: boolean;
}

export interface GenerateVideoResult {
	path: string;
	modelLabel: string;
	realModel: string;
	duration: number;
	/** Credits this video cost and credits left, as the gateway reports them.
	 *  Only set on the gateway path; the pool is shared with /image. */
	creditsUsed?: number;
	creditsRemaining?: number;
}

export const VIDEO_PROMPT_SYSTEM =
	"You are an expert video-generation prompt engineer. Turn the user's rough idea into ONE single, " +
	"vivid English video-generation prompt. Include subject and action, camera movement (e.g. slow " +
	"push-in, static shot, handheld pan), shot composition, lighting, and mood. If a reference frame " +
	"is provided, describe the motion that should happen TO that scene, not a new scene. Output ONLY " +
	"the final prompt text, no preamble, no quotes, no explanation, no markdown.";

/** Polish a rough idea into a vivid video-motion prompt via the LLM. Mirrors
 *  image/studio.ts assistPrompt, with a video-specific system prompt (motion/
 *  camera language instead of static composition). */
export async function assistVideoPrompt(
	rough: string,
	completer: PromptCompleter,
): Promise<string> {
	const text = await completer(VIDEO_PROMPT_SYSTEM, rough?.trim() || "Write a detailed video generation prompt.");
	return text.trim();
}

function clampDuration(n: number): VideoDuration {
	const allowed = VIDEO_DURATIONS as readonly number[];
	if (allowed.includes(n)) return n as VideoDuration;
	// nearest
	let best: VideoDuration = 5;
	let bestDist = Infinity;
	for (const d of VIDEO_DURATIONS) {
		const dist = Math.abs(d - n);
		if (dist < bestDist) {
			best = d;
			bestDist = dist;
		}
	}
	return best;
}

export function parseDuration(raw: string): VideoDuration | null {
	const n = Number(raw.replace(/s$/i, ""));
	if (!Number.isFinite(n) || n <= 0) return null;
	return clampDuration(Math.round(n));
}

/**
 * Build the kie `input` object for the chosen model. Pure helper for tests.
 */
export function buildVideoInput(opts: {
	model: VideoModel;
	mode: VideoMode;
	prompt: string;
	imageUrl?: string;
	/** Multi-ref (docs.kie.ai 2026-07-19): seedance takes first_frame_url +
	 *  reference_image_urls (max 9); kling image_urls holds max 2
	 *  (index 0 = first frame, index 1 = last frame). */
	imageUrls?: string[];
	/** Seedance only (docs.kie.ai 2026-07-21): reference_video_urls, max 3,
	 *  mp4/mov, 2-15s each (15s total). Camera-motion/composition reference,
	 *  independent of first_frame_url/reference_image_urls (style). Not
	 *  supported by kling-3.0/video — thrown if passed with that model. */
	videoUrls?: string[];
	duration: VideoDuration;
	aspect: VideoAspect;
	resolution?: VideoResolution;
}): Record<string, unknown> {
	const urls = [...(opts.imageUrl ? [opts.imageUrl] : []), ...(opts.imageUrls ?? [])];
	if (opts.model === "seedance" || opts.model === "seedance-2.5") {
		const input: Record<string, unknown> = {
			prompt: opts.prompt,
			aspect_ratio: opts.aspect,
			duration: opts.duration,
			resolution: opts.resolution ?? "720p",
			generate_audio: false,
			nsfw_checker: true,
		};
		if (opts.mode === "i2v") {
			if (urls.length === 0) throw new Error(`${opts.model} i2v needs first_frame_url`);
			input.first_frame_url = urls[0];
			if (urls.length > 1) input.reference_image_urls = urls.slice(1, 10);
		}
		if (opts.videoUrls && opts.videoUrls.length > 0) {
			input.reference_video_urls = opts.videoUrls.slice(0, 3);
		}
		return input;
	}
	if (opts.videoUrls && opts.videoUrls.length > 0) {
		throw new Error("--motion-ref is only supported by seedance (kie.ai has no video-reference input for kling-3.0/video)");
	}
	// kling-3.0/video
	const input: Record<string, unknown> = {
		prompt: opts.prompt,
		duration: String(opts.duration),
		aspect_ratio: opts.aspect,
		mode: "pro",
		multi_shots: false,
		sound: false,
	};
	if (opts.mode === "i2v") {
		if (urls.length === 0) throw new Error("kling i2v needs image_urls");
		input.image_urls = urls.slice(0, 2);
	}
	return input;
}

function extractResultUrl(resultJson: string): string | null {
	try {
		const rj = JSON.parse(resultJson || "{}") as Record<string, unknown>;
		const urls = rj.resultUrls as string[] | undefined;
		if (urls?.[0]) return urls[0];
		// some models return resultUrl / videoUrl
		const single =
			(rj.resultUrl as string | undefined) ??
			(rj.videoUrl as string | undefined) ??
			(rj.url as string | undefined);
		return single ?? null;
	} catch {
		return null;
	}
}

/** Download a finished video URL and write it to disk (shared by the direct
 *  kie.ai poll path and the gateway path). */
async function downloadAndSaveVideo(
	videoUrl: string,
	model: VideoModel,
	realModel: string,
	duration: number,
	doFetch: FetchImpl,
	opts: Pick<GenerateVideoOptions, "outDir" | "open" | "onStatus">,
): Promise<Omit<GenerateVideoResult, "creditsRemaining">> {
	opts.onStatus?.("Downloading…");
	assertEnterpriseUninspectedEgressAllowed("video generation", [videoUrl]);
	const vr = await doFetch(videoUrl, { signal: AbortSignal.timeout(180_000) });
	if (!vr.ok) throw new Error(`download HTTP ${vr.status}`);
	const buffer = Buffer.from(await vr.arrayBuffer());

	const outDir = opts.outDir ?? path.join(os.homedir(), "Desktop", "svelka_videos");
	await fs.mkdir(outDir, { recursive: true });
	const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const outPath = path.join(outDir, `${model}_${ts}.mp4`);
	await fs.writeFile(outPath, buffer);
	if (opts.open !== false) spawn("open", [outPath], { detached: true, stdio: "ignore" }).unref();

	return { path: outPath, modelLabel: VIDEO_MODEL_LABELS[model], realModel, duration };
}

/** Collect every reference into ordered public URLs: explicit URLs first-frame
 *  first, then local paths uploaded in order. Shared by both generate paths. */
async function resolveReferenceUrls(
	opts: GenerateVideoOptions,
	doFetch: FetchImpl,
): Promise<string[]> {
	const urls: string[] = [];
	if (opts.imageUrl) urls.push(opts.imageUrl);
	if (opts.imageUrls) urls.push(...opts.imageUrls);
	const paths = [...(opts.imagePath ? [opts.imagePath] : []), ...(opts.imagePaths ?? [])];
	for (const p of paths) {
		opts.onStatus?.(urls.length === 0 ? "Uploading frame…" : `Uploading reference ${urls.length + 1}…`);
		urls.push(await uploadImage(p, opts.key, doFetch));
	}
	if (opts.mode === "i2v" && urls.length === 0)
		throw new Error("image-to-video needs --img <file>");
	return urls;
}

/** Collect --motion-ref video references into public URLs (seedance only).
 *  uploadImage is format-agnostic (studio.ts sets Content-Type from the file
 *  extension, no image-only check) so it doubles as the video uploader. */
async function resolveVideoRefUrls(opts: GenerateVideoOptions, doFetch: FetchImpl): Promise<string[]> {
	const urls: string[] = [...(opts.videoRefUrls ?? [])];
	for (const p of opts.videoRefPaths ?? []) {
		opts.onStatus?.(`Uploading motion reference ${urls.length + 1}…`);
		urls.push(await uploadImage(p, opts.key, doFetch));
	}
	if (urls.length > 3) throw new Error("--motion-ref accepts at most 3 videos (kie reference_video_urls max)");
	return urls;
}

/** kie.ai returned 401/402/403 on the gateway /video call: plan/credits issue.
 *  Carries the backend's own message instead of a generic status string. */
export class VideoGatewayCreditsError extends Error {
	constructor(public status: number, message: string) {
		super(message);
		this.name = "VideoGatewayCreditsError";
	}
}

/**
 * Single-shot generation through our metered gateway (cli-gateway.js
 * POST /video): billed to us, deducts from the same img credit pool as
 * images. Used whenever a paid gateway is configured; falls back to direct
 * kie.ai (BYOK) otherwise.
 */
async function generateVideoViaGateway(
	opts: GenerateVideoOptions,
	base: string,
	token: string,
): Promise<GenerateVideoResult> {
	const doFetch = opts.fetchImpl ?? fetch;
	const realModel = realVideoModel(opts.model);

	const urls = await resolveReferenceUrls(opts, doFetch);

	const body: Record<string, unknown> = {
		prompt: opts.prompt,
		model: opts.model,
		duration: opts.duration,
		aspect_ratio: opts.aspect,
		resolution: opts.resolution ?? "720p",
	};
	// image_url = first frame (backward compatible with the deployed gateway);
	// image_urls = ONLY the extra references — the gateway concatenates the two,
	// sending the full list in both would duplicate the first frame.
	if (urls.length > 0) body.image_url = urls[0];
	if (urls.length > 1) body.image_urls = urls.slice(1);

	opts.onStatus?.("Sending video job…");
	const res = await doFetch(`${base}/video`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(15 * 60_000),
	});
	const j = (await res.json().catch(() => ({}))) as Record<string, any>;
	if (!res.ok) {
		const message = j?.error?.message || `gateway HTTP ${res.status}`;
		if (res.status === 401 || res.status === 402 || res.status === 403)
			throw new VideoGatewayCreditsError(res.status, message);
		throw new Error(message);
	}
	if (!j?.video_url) throw new Error("gateway returned no video_url");

	const saved = await downloadAndSaveVideo(j.video_url, opts.model, realModel, opts.duration, doFetch, opts);
	return {
		...saved,
		creditsUsed: typeof j.credits_used === "number" ? j.credits_used : undefined,
		creditsRemaining: typeof j.credits_remaining === "number" ? j.credits_remaining : undefined,
	};
}

/**
 * Run video generation end to end. Throws on failure.
 * Does NOT charge a customer wallet yet; caller should quote sellUsd first.
 */
export async function generateVideo(opts: GenerateVideoOptions): Promise<GenerateVideoResult> {
	if (opts.mode === "i2v" || (opts.imagePaths?.length ?? 0) > 0 || (opts.imageUrls?.length ?? 0) > 0 || opts.imageUrl) assertEnterpriseImageReferenceUploadAllowed();
	const base = gatewayBaseUrl();
	const gatewayToken = base ? readStoredAccessToken() : null;
	if (base && gatewayToken) {
		if ((opts.videoRefPaths?.length ?? 0) > 0 || (opts.videoRefUrls?.length ?? 0) > 0) {
			throw new Error("--motion-ref needs a local KIE_API_KEY for now (not proxied through the gateway yet)");
		}
		assertEnterpriseUninspectedEgressAllowed("video generation", [`${base}/video`], opts.prompt);
		return generateVideoViaGateway(opts, base, gatewayToken);
	}
	assertEnterpriseUninspectedEgressAllowed("video generation", [KIE_CREATE, KIE_RECORD], opts.prompt);

	const doFetch = opts.fetchImpl ?? fetch;
	const realModel = realVideoModel(opts.model);
	const auth = { Authorization: `Bearer ${opts.key}` };

	const urls = await resolveReferenceUrls(opts, doFetch);
	const videoUrls = await resolveVideoRefUrls(opts, doFetch);

	const input = buildVideoInput({
		model: opts.model,
		mode: opts.mode,
		prompt: opts.prompt,
		imageUrls: urls,
		videoUrls,
		duration: opts.duration,
		aspect: opts.aspect,
		resolution: opts.resolution,
	});

	opts.onStatus?.("Sending video job…");
	const createBackoffs = [2000, 5000, 10000];
	let cr: Awaited<ReturnType<FetchImpl>> | null = null;
	for (let attempt = 0; ; attempt++) {
		try {
			cr = await doFetch(KIE_CREATE, {
				method: "POST",
				headers: { ...auth, "Content-Type": "application/json" },
				body: JSON.stringify({ model: realModel, input }),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (e) {
			if (attempt >= createBackoffs.length) throw e;
			opts.onStatus?.("Retrying (network)…");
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

	opts.onStatus?.("Generating video (this can take several minutes)…");
	// Video jobs are slow: default ~10 min (120 × 5s).
	const interval = opts.pollIntervalMs ?? 5000;
	const attempts = opts.pollAttempts ?? 120;
	let videoUrl: string | null = null;
	for (let i = 0; i < attempts; i++) {
		await new Promise((r) => setTimeout(r, interval));
		const pr = await doFetch(`${KIE_RECORD}?taskId=${encodeURIComponent(taskId)}`, {
			headers: auth,
			signal: AbortSignal.timeout(20_000),
		});
		if (!pr.ok) continue;
		const d = ((await pr.json()) as Record<string, any>)?.data;
		if (!d) continue;
		if (d.state === "success") {
			videoUrl = extractResultUrl(d.resultJson || "");
			break;
		}
		if (d.failCode || d.state === "fail") throw new Error(d.failMsg || "video generation failed");
		if (i % 6 === 5) opts.onStatus?.(`Still generating… (${Math.round(((i + 1) * interval) / 1000)}s)`);
	}
	if (!videoUrl) throw new Error("timed out waiting for video");

	return downloadAndSaveVideo(videoUrl, opts.model, realModel, opts.duration, doFetch, opts);
}
