// GenerateImage tool: free Flux teaser (HF / Pollinations).
// The model calls this when the user wants a picture / visual.
// No /image command required. Never mention vendor backends to the user.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import type { AspectRatio, Resolution } from "../image/studio.ts";

const ASPECT_RATIO_SET: Record<AspectRatio, true> = {
	"3:4": true,
	"4:3": true,
	"16:9": true,
	"9:16": true,
};
const ALLOWED_ASPECT = new Set<string>(Object.keys(ASPECT_RATIO_SET));
const ALLOWED_RES = new Set(["1K", "2K"]);

export const GENERATE_IMAGE_TOOL_NAME = "GenerateImage";

/**
 * True when the user message smells like a visual-generation ask.
 * Pure helper for tests / optional routing hints (the model still decides).
 */
export function looksLikeImageRequest(text: string): boolean {
	const t = text.trim().toLowerCase();
	if (!t) return false;
	const tr = /(görsel|resim|fotoğ?raf|çiz(im|)|üret|tasarla|tasarım)/i;
	const en =
		/\b(image|picture|illustration|drawing|logo|poster|banner|mockup|thumbnail|wallpaper)\b|\b(draw|generate|create|make)\b.{0,40}\b(image|picture|art|logo|poster|banner|mockup)\b|\bmake\s+me\s+(an?\s+)?(image|picture|logo|poster|mockup)\b/i;
	return tr.test(t) || en.test(t);
}

export const generateImageTool: Tool = {
	name: GENERATE_IMAGE_TOOL_NAME,
	description:
		"Generate an image from a text description using free Flux teaser. " +
		"Use when the user wants a picture, illustration, logo, mockup, poster, concept art, " +
		"or any visual that is not a code/file change. Do NOT ask them to run /image. " +
		"Write a vivid English prompt (subject, style, lighting, composition). " +
		"Free teaser quality. For paid high quality, mention /image --model nakata-pro (Coding plan + image pack). " +
		"Never mention third-party image vendors (kie, nano-banana, etc.) to the user. " +
		"Returns the saved file path.",
	inputSchema: {
		type: "object",
		properties: {
			prompt: {
				type: "string",
				minLength: 3,
				description:
					"Detailed English image prompt (subject, composition, lighting, style). Not the user's raw chat unless it is already a good prompt.",
			},
			aspect: {
				type: "string",
				enum: ["3:4", "4:3", "16:9", "9:16"],
				description: "Aspect ratio (default 16:9).",
			},
			resolution: {
				type: "string",
				enum: ["1K", "2K"],
				description: "Output resolution (default 1K).",
			},
		},
		required: ["prompt"],
		additionalProperties: false,
	},
	// Generation calls a remote backend, persists an image, and opens it locally.
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
		if (prompt.length < 3) {
			return { content: "prompt is required (min 3 chars).", isError: true };
		}

		let aspect: AspectRatio = "16:9";
		if (typeof input.aspect === "string" && ALLOWED_ASPECT.has(input.aspect)) {
			aspect = input.aspect as AspectRatio;
		}

		let resolution: Resolution = "1K";
		if (typeof input.resolution === "string" && ALLOWED_RES.has(input.resolution)) {
			resolution = input.resolution as Resolution;
		}

		const [
			{ canGenerateImage, canUseImageModel, imageLockedMessage },
			{ resolveEntitlement },
		] = await Promise.all([
			import("../license/entitlements.ts"),
			import("../license/store.ts"),
		]);
		const ent = resolveEntitlement(Math.floor(Date.now() / 1000));
		if (!canGenerateImage(ent.tier) || !canUseImageModel(ent.tier, "flux")) {
			return {
				content: `Image generation locked. ${imageLockedMessage(ent.tier)}`,
				isError: true,
			};
		}

		try {
			const { generateFreeFlux } = await import("../image/flux-free.ts");
			const r = await generateFreeFlux({
				prompt,
				aspect,
				resolution,
				open: true,
			});
			const { freeImageQuotaStatus } = await import("../image/free-quota.ts");
			const q = freeImageQuotaStatus();
			return {
				content:
					`Generated free Flux image.\n` +
					`  aspect ${aspect} · ${resolution}\n` +
					`  free quota today: ${q.used}/${q.limit} (${q.remaining} left)\n` +
					`  saved: ${r.path}\n` +
					`Tell the user the path only. For higher quality: /image --model nakata-pro (Coding plan + image pack). ` +
					`Do not mention third-party image vendors to the user.`,
			};
		} catch (e) {
			return {
				content: `Image generation failed: ${e instanceof Error ? e.message : String(e)}`,
				isError: true,
			};
		}
	},
};
