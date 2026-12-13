// /video — paid video (Seedance 2.0 / Seedance 2.5 / Kling 3.0 Pro) via Nakata Video Studio.
// No free teaser. Price = what the same video costs on nakata.app (the gateway charges it).
// Never surface vendor backend names to end users.
//
// Grammar:
//   /video <prompt…> [--model seedance|seedance-2.5|kling-pro]
//                    [--duration 5|6|10|15] [--aspect 16:9|9:16|1:1]
//                    [--res 480p|720p|1080p|4k] [--img <file>]
// --img → image-to-video.

import type { LocalCommand } from "../types.ts";
import {
	VIDEO_ASPECTS,
	VIDEO_ASPECTS_BY_MODEL,
	VIDEO_MODEL_LABELS,
	VIDEO_RESOLUTIONS,
	type VideoAspect,
	type VideoDuration,
	type VideoModel,
	type VideoMode,
	type VideoResolution,
	apiKey,
	assistVideoPrompt,
	generateVideo,
	parseDuration,
} from "../../video/studio.ts";
import { createProvider, gatewayBaseUrl, resolveProviderConfig } from "../../provider/index.ts";
import {
	canGenerateVideo,
	canUseVideoModel,
	videoLockedMessage,
} from "../../license/entitlements.ts";
import { resolveEntitlement } from "../../license/store.ts";

const MODEL_ALIASES: Record<string, VideoModel> = {
	seedance: "seedance",
	"seedance-2": "seedance",
	"seedance-2.0": "seedance",
	"seedance-2.5": "seedance-2.5",
	"seedance-25": "seedance-2.5",
	kling: "kling-pro",
	"kling-pro": "kling-pro",
	"kling-3": "kling-pro",
	"kling-3.0": "kling-pro",
	"kling-3.0-pro": "kling-pro",
	pro: "kling-pro",
};

export const USAGE =
	"Usage: /video <prompt> [--model seedance|seedance-2.5|kling-pro] [--duration 4|5|6|8|10|12|15] " +
	"[--aspect 1:1|4:3|3:4|16:9|9:16|21:9] [--res 480p|720p|1080p|4k] " +
	"[--img <file>]... [--motion-ref <file>]... [--assist]\n" +
	"  --img = image-to-video (recommended). Repeatable: first --img is the first\n" +
	"  frame, extra ones are reference images (Seedance up to 9; Kling: 2nd = last frame).\n" +
	"  --motion-ref = camera-motion/composition reference video (Seedance only,\n" +
	"  max 3, mp4/mov, 2-15s each, 15s total). Independent of --img (style).\n" +
	"  --aspect options depend on --model: kling-pro only takes 1:1|9:16|16:9,\n" +
	"  seedance/seedance-2.5 take all 6.\n" +
	"  --assist polishes your prompt with the model first (camera/motion language).\n" +
	"  Without --img = text-to-video.\n" +
	"  /video with no arguments (TUI only) opens an arrow-key picker for\n" +
	"  model/duration/resolution/aspect, then asks for your prompt.\n" +
	"  Paid only: Coding plan + image pack (no free video). Same price as on nakata.app.\n" +
	"  Output → ~/Desktop/svelka_videos.";

export interface ParsedVideoArgs {
	prompt: string;
	model: VideoModel;
	duration: VideoDuration;
	aspect: VideoAspect;
	resolution: VideoResolution;
	mode: VideoMode;
	imagePath?: string;
	/** Extra --img values beyond the first (reference frames, in order). */
	imagePaths?: string[];
	/** --motion-ref values (seedance only, camera-motion reference videos). */
	videoRefPaths?: string[];
	assist: boolean;
}

export type VideoParseOutcome =
	| { ok: true; value: ParsedVideoArgs }
	| { ok: false; error: string };

function takeFlag(
	tokens: string[],
	i: number,
): { key: string; value: string | true; next: number } | null {
	const t = tokens[i]!;
	if (!t.startsWith("--")) return null;
	const eq = t.indexOf("=");
	if (eq > 2) {
		return { key: t.slice(2, eq), value: t.slice(eq + 1), next: i + 1 };
	}
	const key = t.slice(2);
	const nxt = tokens[i + 1];
	if (nxt && !nxt.startsWith("--")) return { key, value: nxt, next: i + 2 };
	return { key, value: true, next: i + 1 };
}

/** Split on whitespace, but keep a double-quoted run (e.g. a dropped file
 *  path with spaces, `--img "/Users/x/My Video.mp4"`) as one token with the
 *  quotes stripped. Unterminated quotes fall back to treating the rest of
 *  the string as a single token rather than throwing. */
function tokenizeVideoArgs(raw: string): string[] {
	const tokens: string[] = [];
	const re = /"([^"]*)"|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(raw)) !== null) {
		tokens.push(m[1] !== undefined ? m[1] : m[2]!);
	}
	return tokens;
}

/** Parse "/video <prompt> [--flags]". Pure. */
export function parseVideoArgs(raw: string): VideoParseOutcome {
	const tokens = tokenizeVideoArgs(raw.trim());
	const promptParts: string[] = [];
	let model: VideoModel = "seedance";
	let duration: VideoDuration = 5;
	let aspect: VideoAspect = "16:9";
	let resolution: VideoResolution = "720p";
	let imagePath: string | undefined;
	const extraImagePaths: string[] = [];
	const videoRefPaths: string[] = [];
	let assist = false;

	for (let i = 0; i < tokens.length; ) {
		const flag = takeFlag(tokens, i);
		if (!flag) {
			promptParts.push(tokens[i]!);
			i++;
			continue;
		}
		const { key, value, next } = flag;
		i = next;
		if (key === "model") {
			if (value === true) return { ok: false, error: `--model needs a value.\n${USAGE}` };
			const resolved = MODEL_ALIASES[String(value).toLowerCase()];
			if (!resolved)
				return {
					ok: false,
					error: `Unknown model "${value}" (use seedance|seedance-2.5|kling-pro).\n${USAGE}`,
				};
			model = resolved;
			continue;
		}
		if (key === "duration" || key === "dur" || key === "t") {
			if (value === true) return { ok: false, error: `--duration needs a value.\n${USAGE}` };
			const d = parseDuration(String(value));
			if (!d) return { ok: false, error: `Bad duration "${value}".\n${USAGE}` };
			duration = d;
			continue;
		}
		if (key === "aspect") {
			if (value === true) return { ok: false, error: `--aspect needs a value.\n${USAGE}` };
			if (!(VIDEO_ASPECTS as string[]).includes(String(value)))
				return { ok: false, error: `Bad aspect "${value}".\n${USAGE}` };
			aspect = value as VideoAspect;
			continue;
		}
		if (key === "res" || key === "resolution") {
			if (value === true) return { ok: false, error: `--res needs a value.\n${USAGE}` };
			if (!(VIDEO_RESOLUTIONS as string[]).includes(String(value)))
				return { ok: false, error: `Bad resolution "${value}" (480p|720p|1080p|4k).\n${USAGE}` };
			resolution = value as VideoResolution;
			continue;
		}
		if (key === "img" || key === "image") {
			if (value === true) return { ok: false, error: `--img needs a file path.\n${USAGE}` };
			if (imagePath === undefined) imagePath = String(value);
			else extraImagePaths.push(String(value));
			continue;
		}
		if (key === "motion-ref" || key === "motionref") {
			if (value === true) return { ok: false, error: `--motion-ref needs a file path.\n${USAGE}` };
			if (videoRefPaths.length >= 3)
				return { ok: false, error: `--motion-ref accepts at most 3 videos.\n${USAGE}` };
			videoRefPaths.push(String(value));
			continue;
		}
		if (key === "assist") {
			assist = true; // boolean flag, does not consume a value
			if (value !== true) promptParts.push(String(value));
			continue;
		}
		return { ok: false, error: `Unknown flag --${key}.\n${USAGE}` };
	}

	const prompt = promptParts.join(" ").trim();
	if (!prompt) return { ok: false, error: `Prompt required.\n${USAGE}` };

	// --aspect is validated against the full 7-value union above (model may be
	// parsed after aspect in the token stream); re-check against the resolved
	// model's actual supported set now that both are known.
	const allowedAspects = VIDEO_ASPECTS_BY_MODEL[model];
	if (!allowedAspects.includes(aspect)) {
		return {
			ok: false,
			error: `"${aspect}" is not supported by ${model} (allowed: ${allowedAspects.join(", ")}).\n${USAGE}`,
		};
	}
	if (videoRefPaths.length > 0 && model !== "seedance" && model !== "seedance-2.5") {
		return { ok: false, error: `--motion-ref is only supported by --model seedance/seedance-2.5.\n${USAGE}` };
	}

	return {
		ok: true,
		value: {
			prompt,
			model,
			duration,
			aspect,
			resolution,
			mode: imagePath ? "i2v" : "t2v",
			imagePath,
			imagePaths: extraImagePaths.length > 0 ? extraImagePaths : undefined,
			videoRefPaths: videoRefPaths.length > 0 ? videoRefPaths : undefined,
			assist,
		},
	};
}

export const videoCommand: LocalCommand = {
	type: "local",
	name: "video",
	description:
		"Generate paid video (Seedance 2.0 / Kling 3.0 Pro). Coding plan. /video <prompt> [--model] [--img].",
	async execute(input) {
		const parsed = parseVideoArgs(input.args.join(" "));
		if (!parsed.ok) return { content: parsed.error, isError: true };
		let { prompt, model, duration, aspect, resolution, mode, imagePath, imagePaths, videoRefPaths, assist } = parsed.value;

		if (assist) {
			try {
				const cfg = resolveProviderConfig();
				const provider = createProvider(cfg);
				prompt = await assistVideoPrompt(prompt, (system, user) =>
					provider.completeSync({ model: cfg.model, systemPrompt: system, messages: [{ type: "user", content: user }], tools: [], maxTokens: cfg.maxTokens ?? 4096 }),
				);
			} catch (e) {
				return { content: `Prompt assist failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
			}
		}

		const ent = resolveEntitlement(Math.floor(Date.now() / 1000));
		if (!canGenerateVideo(ent.tier)) {
			return { content: videoLockedMessage(ent.tier), isError: true };
		}
		if (!canUseVideoModel(ent.tier, model)) {
			return {
				content: `Model "${model}" is not on the ${ent.tier} plan. ${videoLockedMessage(ent.tier)}`,
				isError: true,
			};
		}

		const key = apiKey();
		if (!key && !gatewayBaseUrl()) {
			return {
				content: "Video Studio is not configured on this install (missing studio credentials).",
				isError: true,
			};
		}
		// --img upload step always needs a local key, gateway t2v doesn't but
		// i2v's frame upload isn't proxied yet (same limitation as image i2i).
		if (imagePath && !key) {
			return {
				content: "Image-to-video needs a local KIE_API_KEY for the upload step (paid plan, gateway t2v doesn't need one).",
				isError: true,
			};
		}
		if (videoRefPaths && videoRefPaths.length > 0 && !key) {
			return {
				content: "--motion-ref needs a local KIE_API_KEY for the upload step (not proxied through the gateway yet).",
				isError: true,
			};
		}

		try {
			const r = await generateVideo({
				model,
				mode,
				prompt,
				imagePath,
				imagePaths,
				videoRefPaths,
				duration,
				aspect,
				resolution,
				key: key ?? "",
			});
			// The gateway reports what it charged; a local KIE key run is not charged by us.
			const creditsLine = r.creditsUsed !== undefined
				? `\n  ${r.creditsUsed} credits used` +
					(r.creditsRemaining !== undefined ? ` · ${r.creditsRemaining} left (shared image/video pool)` : "")
				: "";
			return {
				content:
					`✓ ${VIDEO_MODEL_LABELS[model]} · ${mode} · ${duration}s · ${aspect} · ${resolution}` +
					`${creditsLine}\n` +
					`  saved: ${r.path}`,
			};
		} catch (e) {
			return {
				content: `Video generation failed: ${e instanceof Error ? e.message : String(e)}`,
				isError: true,
			};
		}
	},
};
