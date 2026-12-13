import { assertEnterpriseUninspectedEgressAllowed } from "../security/enterprise-policy.ts";
/**
 * Free image teaser (NOT kie.ai).
 *
 * Providers (open / free internet endpoints):
 *   1. huggingface  — FLUX.1-schnell via HF Inference (needs HF_TOKEN)
 *   2. pollinations — image.pollinations.ai Flux (no key)
 *
 * Default strategy `auto`:
 *   HF if token present → on failure fall back to Pollinations.
 *   No HF token → Pollinations only.
 *
 * Override: SVELKA_FREE_IMAGE_PROVIDER=auto|huggingface|pollinations
 */

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AspectRatio, Resolution } from "./studio.ts";

const HF_MODEL = "black-forest-labs/FLUX.1-schnell";
const HF_URL =
	process.env.SVELKA_FLUX_HF_URL ??
	`https://router.huggingface.co/hf-inference/models/${HF_MODEL}`;

const POLLINATIONS_BASE =
	process.env.SVELKA_POLLINATIONS_URL ?? "https://image.pollinations.ai/prompt";

export type FreeImageProvider = "huggingface" | "pollinations";
export type FreeImageStrategy = FreeImageProvider | "auto";

export function hfToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return (
		env.HF_TOKEN?.trim() ||
		env.HUGGINGFACE_HUB_TOKEN?.trim() ||
		env.HUGGING_FACE_HUB_TOKEN?.trim() ||
		undefined
	);
}

export function freeImageStrategy(env: NodeJS.ProcessEnv = process.env): FreeImageStrategy {
	const raw = (env.SVELKA_FREE_IMAGE_PROVIDER ?? "auto").trim().toLowerCase();
	if (raw === "huggingface" || raw === "hf") return "huggingface";
	if (raw === "pollinations" || raw === "poll") return "pollinations";
	return "auto";
}

/** Map studio aspect + res to pixel size (free-friendly caps). */
export function sizeForAspect(
	aspect: AspectRatio,
	resolution: Resolution = "1K",
): { width: number; height: number } {
	const long = resolution === "2K" || resolution === "4K" ? 1536 : 1024;
	const map: Record<AspectRatio, [number, number]> = {
		"16:9": [16, 9],
		"9:16": [9, 16],
		"4:3": [4, 3],
		"3:4": [3, 4],
	};
	const [aw, ah] = map[aspect] ?? [16, 9];
	if (aw >= ah) {
		const width = long;
		const height = Math.round((long * ah) / aw / 8) * 8;
		return { width, height };
	}
	const height = long;
	const width = Math.round((long * aw) / ah / 8) * 8;
	return { width, height };
}

export interface FreeFluxOptions {
	prompt: string;
	aspect?: AspectRatio;
	resolution?: Resolution;
	token?: string;
	/** Force one provider; default from env / auto. */
	provider?: FreeImageStrategy;
	fetchImpl?: typeof fetch;
	outDir?: string;
	open?: boolean;
	onStatus?: (msg: string) => void;
}

export interface FreeFluxResult {
	path: string;
	modelLabel: string;
	realModel: string;
	provider: FreeImageProvider;
}

async function saveImage(
	buffer: Buffer,
	ext: string,
	outDir: string | undefined,
	openFile: boolean,
	prefix: string,
): Promise<string> {
	const dir = outDir ?? path.join(os.homedir(), "Desktop", "svelka_images");
	await fs.mkdir(dir, { recursive: true });
	const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const outPath = path.join(dir, `${prefix}_${ts}.${ext}`);
	await fs.writeFile(outPath, buffer);
	if (openFile !== false) {
		spawn("open", [outPath], { detached: true, stdio: "ignore" }).unref();
	}
	return outPath;
}

/** Build Pollinations GET URL (pure; testable). */
export function pollinationsUrl(
	prompt: string,
	width: number,
	height: number,
	model = "flux",
): string {
	const q = encodeURIComponent(prompt);
	// nologo=true when available; seed random to avoid cache collisions.
	const seed = Math.floor(Math.random() * 1_000_000_000);
	return (
		`${POLLINATIONS_BASE}/${q}` +
		`?width=${width}&height=${height}&nologo=true&model=${encodeURIComponent(model)}&seed=${seed}`
	);
}

async function generateViaPollinations(
	opts: FreeFluxOptions,
	width: number,
	height: number,
): Promise<FreeFluxResult> {
	const prompt = opts.prompt.trim();
	const doFetch = opts.fetchImpl ?? fetch;
	const url = pollinationsUrl(prompt, width, height, "flux");
	opts.onStatus?.("Generating free Flux (Pollinations, no key)…");

	const res = await doFetch(url, {
		method: "GET",
		headers: { "User-Agent": "svelka/1.0", Accept: "image/jpeg" },
		signal: AbortSignal.timeout(120_000),
		redirect: "follow",
	});
	if (!res.ok) {
		let detail = "";
		try {
			detail = (await res.text()).slice(0, 200);
		} catch {
			/* ignore */
		}
		throw new Error(`Pollinations HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
	}
	const ct = res.headers.get("content-type") || "";
	if (ct.includes("application/json") || ct.includes("text/html")) {
		const t = (await res.text()).slice(0, 200);
		throw new Error(`Pollinations returned non-image (${ct}): ${t}`);
	}
	const buffer = Buffer.from(await res.arrayBuffer());
	if (buffer.length < 100) throw new Error("Pollinations returned empty image");
	const ext = ct.includes("png") ? "png" : "jpg";
	const outPath = await saveImage(buffer, ext, opts.outDir, opts.open !== false, "flux-pollinations");
	return {
		path: outPath,
		modelLabel: "Flux (free · Pollinations)",
		realModel: "pollinations/flux",
		provider: "pollinations",
	};
}

async function generateViaHf(
	opts: FreeFluxOptions,
	width: number,
	height: number,
): Promise<FreeFluxResult> {
	const prompt = opts.prompt.trim();
	const token = opts.token ?? hfToken();
	if (!token) {
		throw new Error(
			"HF_TOKEN is not set (Hugging Face Flux). " +
				"export HF_TOKEN=hf_… or use Pollinations (no key).",
		);
	}
	const doFetch = opts.fetchImpl ?? fetch;
	opts.onStatus?.("Generating free Flux (Hugging Face FLUX.1-schnell)…");

	const res = await doFetch(HF_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			Accept: "image/jpeg",
		},
		body: JSON.stringify({
			inputs: prompt,
			parameters: { width, height, num_inference_steps: 4 },
		}),
		signal: AbortSignal.timeout(120_000),
	});

	const ct = res.headers.get("content-type") || "";
	if (!res.ok) {
		let detail = "";
		try {
			detail = (await res.text()).slice(0, 300);
		} catch {
			/* ignore */
		}
		throw new Error(`Hugging Face Flux HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
	}
	if (ct.includes("application/json")) {
		const j = (await res.json()) as { error?: string; estimated_time?: number };
		if (j.error) {
			if (typeof j.estimated_time === "number") {
				throw new Error(
					`Hugging Face model loading (retry in ~${Math.ceil(j.estimated_time)}s): ${j.error}`,
				);
			}
			throw new Error(`Hugging Face Flux: ${j.error}`);
		}
		throw new Error("Hugging Face returned JSON instead of an image");
	}

	const buffer = Buffer.from(await res.arrayBuffer());
	if (buffer.length < 100) throw new Error("Hugging Face returned empty image");
	const ext = ct.includes("png") ? "png" : "jpg";
	const outPath = await saveImage(buffer, ext, opts.outDir, opts.open !== false, "flux-hf");
	return {
		path: outPath,
		modelLabel: "Flux (free · Hugging Face)",
		realModel: HF_MODEL,
		provider: "huggingface",
	};
}

/**
 * Free text-to-image. Tries providers per strategy. Throws if all fail.
 * Consumes one daily free slot (default 100/day); refunds on total failure.
 */
export async function generateFreeFlux(opts: FreeFluxOptions): Promise<FreeFluxResult> {
	const prompt = opts.prompt?.trim();
	if (!prompt || prompt.length < 3) throw new Error("prompt required (min 3 chars)");

	const { tryConsumeFreeImageSlot, refundFreeImageSlot } = await import("./free-quota.ts");
	const slot = tryConsumeFreeImageSlot();
	if (!slot.ok) throw new Error(slot.message);

	const aspect = opts.aspect ?? "16:9";
	const resolution = opts.resolution === "4K" ? "2K" : (opts.resolution ?? "1K");
	const { width, height } = sizeForAspect(aspect, resolution);
	const strategy = opts.provider ?? freeImageStrategy();
	const hasHf = !!(opts.token ?? hfToken());
	const endpoints = strategy === "huggingface"
		? [HF_URL]
		: strategy === "pollinations"
			? [POLLINATIONS_BASE]
			: hasHf ? [HF_URL, POLLINATIONS_BASE] : [POLLINATIONS_BASE];
	assertEnterpriseUninspectedEgressAllowed("free image generation", endpoints, opts.prompt);

	const errors: string[] = [];

	const tryHf = async (): Promise<FreeFluxResult> => generateViaHf(opts, width, height);
	const tryPoll = async (): Promise<FreeFluxResult> =>
		generateViaPollinations(opts, width, height);

	const withQuotaNote = (r: FreeFluxResult): FreeFluxResult => {
		opts.onStatus?.(
			`Free quota ${slot.status.used}/${slot.status.limit} today (${slot.status.remaining} left)`,
		);
		return r;
	};

	try {
		if (strategy === "huggingface") return withQuotaNote(await tryHf());
		if (strategy === "pollinations") return withQuotaNote(await tryPoll());

		// auto
		if (hasHf) {
			try {
				return withQuotaNote(await tryHf());
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				errors.push(`huggingface: ${msg}`);
				opts.onStatus?.(`HF failed, falling back to Pollinations…`);
			}
		}
		try {
			return withQuotaNote(await tryPoll());
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			errors.push(`pollinations: ${msg}`);
		}
		throw new Error(`Free image failed (all providers):\n  - ${errors.join("\n  - ")}`);
	} catch (e) {
		refundFreeImageSlot();
		throw e;
	}
}
