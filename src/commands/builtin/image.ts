// /image, generate or transform an image with Nakata Image Studio.
// A LOCAL command: parses flags, then runs the generation and returns where the
// file landed. Paid models spend studio credits only when the user invokes.
//
// Grammar:  /image <prompt…> [--model nakata-pro|nakata|gpt-2|gpt-2-5-flare|gpt-2-5-sunburst|flux]
//                            [--aspect 3:4|4:3|16:9|9:16] [--res 1K|2K|4K] [--img <file>]…
// --img makes it image-to-image (repeatable). Everything not a flag is the prompt.
// flux = free open-weight Flux (HF / Pollinations). Never mention vendor backends to users.

import type { LocalCommand } from "../types.ts";
import os from "node:os";
import path from "node:path";
import { createProvider, resolveProviderConfig } from "../../provider/index.ts";
import {
	ASPECT_RATIOS,
	type AspectRatio,
	RESOLUTIONS,
	type Resolution,
	type StudioModel,
	STUDIO_MODEL_LABELS,
	apiKey,
	assistPrompt,
	generate,
	hasImageGateway,
	uploadImage,
	validateImages,
} from "../../image/studio.ts";
import {
	canGenerateImage,
	canUseImageModel,
	imageLockedMessage,
	resolutionAllowed,
} from "../../license/entitlements.ts";
import { resolveEntitlement } from "../../license/store.ts";

const MODEL_ALIASES: Record<string, StudioModel> = {
	"nakata-pro": "nakata-pro",
	pro: "nakata-pro",
	nakata: "nakata",
	"gpt-2": "gpt-2",
	gpt2: "gpt-2",
	"gpt-2-5-flare": "gpt-2-5-flare",
	flare: "gpt-2-5-flare",
	"gpt-2-5-sunburst": "gpt-2-5-sunburst",
	sunburst: "gpt-2-5-sunburst",
	flux: "flux",
	"flux-2": "flux",
	"flux-flex": "flux",
	free: "flux",
};

export const USAGE =
	"Usage: /image <prompt> [--model nakata-pro|nakata|gpt-2|gpt-2-5-flare|gpt-2-5-sunburst|flux] [--aspect 3:4|4:3|16:9|9:16] [--res 1K|2K|4K] [--img <file>]… [--assist] [--director]\n" +
	"  --img makes it image-to-image (repeatable). --assist polishes your prompt with the model first.\n" +
	"  --director runs the AI Director: first --img = the model/subject, the rest = garments;\n" +
	"  your prompt is the brief (framing/angle/pose/lighting/background you write are applied exactly).\n" +
	"  --stylist is accepted as an alias of --director.\n" +
  "  flux = free teaser. Paid models (nakata / nakata-pro / gpt-2 / gpt-2-5-flare / gpt-2-5-sunburst) need the Coding plan and an image pack.\n" +
	"  Output → ~/Desktop/svelka_images.";

export interface ParsedImageArgs {
	prompt: string;
	model: StudioModel;
	aspect: AspectRatio;
	resolution: Resolution;
	mode: "t2i" | "i2i";
	imagePaths: string[];
	/** Run the rough prompt through the model's prompt-assist first. */
	assist: boolean;
	/** AI Director: gpt-5.5 fashion director + identity-locked render. */
	stylist: boolean;
}

export type ImageParseOutcome =
	| { ok: true; value: ParsedImageArgs }
	| { ok: false; error: string };

/** Parse "/image <prompt> [--flags]". Non-flag tokens are the prompt. Pure. */
export function parseImageArgs(raw: string): ImageParseOutcome {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const promptParts: string[] = [];
	const imagePaths: string[] = [];
	// Never surprise a user with a paid render: plain `/image <prompt>` is Flux.
	let model: StudioModel = "flux";
	let aspect: AspectRatio = "16:9";
	let resolution: Resolution = "2K";
	let assist = false;
	let stylist = false;
	let aspectGiven = false;
	let resolutionGiven = false;

	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (!t.startsWith("--")) {
			promptParts.push(t);
			continue;
		}
		const eq = t.indexOf("=");
		const flag = (eq === -1 ? t.slice(2) : t.slice(2, eq)).toLowerCase();
		let value = eq === -1 ? undefined : t.slice(eq + 1);
		const needsValue = (): string | null => {
			if (value !== undefined) return value;
			const next = tokens[i + 1];
			if (next === undefined || next.startsWith("--")) return null;
			i += 1;
			value = next;
			return next;
		};
		switch (flag) {
			case "model":
			case "m": {
				const v = needsValue();
				if (v === null) return { ok: false, error: `--model needs a value.\n${USAGE}` };
				const resolved = MODEL_ALIASES[v.toLowerCase()];
				if (!resolved) return { ok: false, error: `Unknown model "${v}" (use nakata-pro|nakata|gpt-2|gpt-2-5-flare|gpt-2-5-sunburst|flux).\n${USAGE}` };
				model = resolved;
				break;
			}
			case "aspect":
			case "a": {
				const v = needsValue();
				if (v === null) return { ok: false, error: `--aspect needs a value.\n${USAGE}` };
				if (!ASPECT_RATIOS.includes(v as AspectRatio)) return { ok: false, error: `Unknown aspect "${v}" (use ${ASPECT_RATIOS.join("|")}).\n${USAGE}` };
				aspect = v as AspectRatio;
				aspectGiven = true;
				break;
			}
			case "res":
			case "resolution":
			case "r": {
				const v = needsValue();
				if (v === null) return { ok: false, error: `--res needs a value.\n${USAGE}` };
				if (!RESOLUTIONS.includes(v as Resolution)) return { ok: false, error: `Unknown resolution "${v}" (use ${RESOLUTIONS.join("|")}).\n${USAGE}` };
				resolution = v as Resolution;
				resolutionGiven = true;
				break;
			}
			case "img":
			case "image":
			case "i": {
				const v = needsValue();
				if (v === null) return { ok: false, error: `--img needs a file path.\n${USAGE}` };
				imagePaths.push(v);
				break;
			}
			case "assist":
				assist = true; // boolean flag, consumes no value
				break;
			case "director":
			case "stylist": // alias of --director
				stylist = true; // boolean flag, consumes no value
				break;
			default:
				return { ok: false, error: `Unknown flag "--${flag}".\n${USAGE}` };
		}
	}

	const prompt = promptParts.join(" ").trim();
	if (!prompt) return { ok: false, error: `A prompt is required.\n${USAGE}` };
	if (stylist && imagePaths.length === 0)
		return { ok: false, error: `--director needs at least one --img (the first is the model/subject).\n${USAGE}` };
	// AI Director runs on the identity-locked backend; portrait framing and 4K
	// output by default (product standard), flags still override.
	if (stylist) {
		model = "nakata-pro";
		if (!aspectGiven) aspect = "3:4";
		if (!resolutionGiven) resolution = "4K";
	}

	return {
		ok: true,
		value: { prompt, model, aspect, resolution, mode: imagePaths.length > 0 ? "i2i" : "t2i", imagePaths, assist, stylist },
	};
}

export const imageCommand: LocalCommand = {
	type: "local",
	name: "image",
	description: "Generate or transform an image (Nakata Image Studio). /image <prompt> [--model] [--aspect] [--res] [--img file].",
	async execute(input) {
		const parsed = parseImageArgs(input.args.join(" "));
		if (!parsed.ok) return { content: parsed.error, isError: true };
		let model = parsed.value.model;
		const { aspect, resolution, mode, imagePaths, assist, stylist } = parsed.value;
		const localImagePaths = imagePaths.map((p) => p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);
		let prompt = parsed.value.prompt;

		// Free trial: Flux teaser only. Coding (and legacy Pro/Team): full paid set + Flux.
		// Rollback: SVELKA_ENTITLEMENTS_PROFILE=legacy.
		const ent = resolveEntitlement(Math.floor(Date.now() / 1000));
		if (!canGenerateImage(ent.tier)) {
			return { content: imageLockedMessage(ent.tier), isError: true };
		}
		// Default parse is nakata; free tiers only have flux → auto-fallback.
		let fallbackNotice = "";
		if (!canUseImageModel(ent.tier, model) && canUseImageModel(ent.tier, "flux")) {
			fallbackNotice = model !== "flux" ? `  ("${model}" needs the Coding plan — using free Flux instead)\n` : "";
			model = "flux";
		}
		if (!canUseImageModel(ent.tier, model)) {
			return {
				content: `Model "${model}" is not on the ${ent.tier} plan. ${imageLockedMessage(ent.tier)}`,
				isError: true,
			};
		}
		if (!resolutionAllowed(ent.tier, resolution)) {
			return {
				content: `Resolution ${resolution} is above the ${ent.tier} plan cap. ${imageLockedMessage(ent.tier)}`,
				isError: true,
			};
		}

		// Free Flux does not need studio credentials. Paid t2i works via the
		// metered gateway once /activate has run (no local key needed); i2i
		// managed-gateway image uploads use the existing account token and image credits;
		// a local KIE_API_KEY is needed only for direct BYOK mode.
		const key = apiKey();
		const managedGateway = hasImageGateway();
		if (model === "nakata-pro" && !managedGateway) {
			return {
				content: "Nakata Pro requires an active Nakata plan. Run /activate and check /credits.",
				isError: true,
			};
		}
		if (stylist) {
			return {
				content: "AI Director is unavailable until its managed gateway upload route is ready.",
				isError: true,
			};
		}
		if (model !== "flux" && !key && !managedGateway) {
			return {
				content: "Image Studio is not configured on this install (missing studio credentials).",
				isError: true,
			};
		}

		// Optional prompt-assist: polish the rough idea with the model first.
		if (assist) {
			try {
				const cfg = resolveProviderConfig();
				const provider = createProvider(cfg);
				prompt = await assistPrompt(prompt, (system, user) =>
					provider.completeSync({ model: cfg.model, systemPrompt: system, messages: [{ type: "user", content: user }], tools: [], maxTokens: cfg.maxTokens ?? 4096 }),
				);
			} catch (e) {
				return { content: `Prompt assist failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
			}
		}

		let imageUrls: string[] | undefined;
		let gatewayImagePaths: string[] | undefined;
		if (mode === "i2i") {
			if (!key && !managedGateway) {
				return {
					content: "Image transform needs an active Nakata image plan or a local KIE_API_KEY.",
					isError: true,
				};
			}
			const v = await validateImages(model, localImagePaths);
			if (!v.ok) return { content: `Image validation failed:\n${v.errors.map((e) => `  - ${e}`).join("\n")}`, isError: true };
			if (managedGateway) {
				gatewayImagePaths = v.files.map((f) => f.path);
			} else try {
				imageUrls = [];
				for (const f of v.files) imageUrls.push(await uploadImage(f.path, key!));
			} catch (e) {
				return { content: `Image upload failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
			}
		}

		try {
			const r = await generate({
				model,
				mode,
				prompt,
				imageUrls,
				imagePaths: gatewayImagePaths,
				aspect,
				resolution,
				// Flux path ignores key; paid path needs it.
				key: key ?? "",
			});
			// Never surface vendor backend names (kie / nano-banana / etc.) to users.
			const via = model === "flux" ? "free" : "studio";
			let quotaLine = "";
			if (model === "flux") {
				const { freeImageQuotaStatus } = await import("../../image/free-quota.ts");
				const q = freeImageQuotaStatus();
				quotaLine = `\n  free quota today: ${q.used}/${q.limit} (${q.remaining} left)`;
			} else if (r.creditsRemaining !== undefined) {
				quotaLine = `\n  ${r.creditsRemaining} image${r.creditsRemaining === 1 ? "" : "s"} left this month`;
			}
			return {
				content: `${fallbackNotice}✓ ${STUDIO_MODEL_LABELS[model]} · ${via} · ${mode} · ${aspect} ${resolution}${quotaLine}\n  saved: ${r.path}`,
			};
		} catch (e) {
			return { content: `Image generation failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
		}
	},
};
