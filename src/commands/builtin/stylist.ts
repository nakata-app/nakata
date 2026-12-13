import type { LocalCommand } from "../types.ts";
import { createProvider, resolveProviderConfig } from "../../provider/index.ts";
import {
	apiKey,
	generate,
	loadReferenceImages,
	uploadImage,
	validateImages,
} from "../../image/studio.ts";
import {
	runStylist,
	type StylistEngine,
	type StylistRequest,
} from "../../stylist/core.ts";
import { completeWithOAuthCli } from "../../stylist/oauth-cli.ts";

export const STYLIST_USAGE =
	"Usage: /director --person <image> --garment <image> [--brief <text>] " +
	"[--engine nano|gpt-image-2|auto] [--aspect 3:4|4:3|16:9|9:16] " +
	"[--res 1K|2K|4K] [--attempts 1|2]\n" +
	"  /stylist is accepted as an alias of /director.";

export function parseStylistArgs(args: string[]): StylistRequest {
	const values = new Map<string, string>();
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (!token.startsWith("--")) continue;
		const name = token.slice(2);
		const next = args[i + 1];
		if (!next || next.startsWith("--")) throw new Error(`--${name} needs a value`);
		values.set(name, next);
		i++;
	}
	const personPath = values.get("person");
	const garmentPath = values.get("garment");
	if (!personPath || !garmentPath) throw new Error(STYLIST_USAGE);
	const engine = (values.get("engine") ?? "auto") as StylistEngine;
	if (!["nano", "gpt-image-2", "auto"].includes(engine)) {
		throw new Error("Unknown engine. Use nano, gpt-image-2, or auto.");
	}
	const aspect = values.get("aspect") ?? "3:4";
	if (!["3:4", "4:3", "16:9", "9:16"].includes(aspect)) {
		throw new Error("Unknown aspect ratio.");
	}
	const resolution = values.get("res") ?? "2K";
	if (!["1K", "2K", "4K"].includes(resolution)) {
		throw new Error("Unknown resolution.");
	}
	const maxAttempts = Number.parseInt(values.get("attempts") ?? "2", 10);
	if (maxAttempts !== 1 && maxAttempts !== 2) {
		throw new Error("--attempts must be 1 or 2.");
	}
	return {
		personPath,
		garmentPath,
		brief: values.get("brief") ?? "",
		engine,
		aspect: aspect as StylistRequest["aspect"],
		resolution: resolution as StylistRequest["resolution"],
		maxAttempts,
	};
}

export const stylistCommand: LocalCommand = {
	type: "local",
	name: "stylist",
	description:
		"AI Director: plan, generate, and evaluate a fashion look from person + garment references.",
	async execute(input) {
		let request: StylistRequest;
		try {
			request = parseStylistArgs(input.args);
		} catch (error) {
			return { content: error instanceof Error ? error.message : String(error), isError: true };
		}
		const directorModel = process.env.SVELKA_STYLIST_DIRECTOR_MODEL ?? "gpt-5.5";
		let completionIndex = 0;
		let generatedPath: string | undefined;
		try {
			// Provider resolution/creation can fail before the first completion
			// (invalid model/provider config, missing runtime dependency, etc.). Keep
			// those setup failures inside the command result contract so TUI callers
			// do not receive a rejected fire-and-forget promise.
			const config = resolveProviderConfig(directorModel);
			const provider = createProvider(config);
			const useOAuthCli =
				process.env.SVELKA_STYLIST_DIRECTOR === "oauth-cli" ||
				(process.env.SVELKA_STYLIST_DIRECTOR !== "api" &&
					(!config.apiKey || config.apiKey === "proxy-noop"));
			const result = await runStylist(request, {
				apiKey,
				// Generated 4K fashion images can exceed the prompt-assist module's
				// conservative 5 MB cap; evaluator inputs are allowed up to 30 MB.
				loadImages: (paths) => loadReferenceImages(paths, 30 * 1024 * 1024),
				validate: validateImages,
				upload: uploadImage,
				generate: async (opts) => {
					const result = await generate({
						...opts,
						mode: "i2i",
						outputFormat: "jpg",
					});
					generatedPath = result.path;
					return result;
				},
				complete: (system, user, images) => {
					if (useOAuthCli) {
						const phase = completionIndex++ === 0 ? "plan" : "evaluation";
						return completeWithOAuthCli({
							phase,
							system,
							user,
							imagePaths:
								phase === "plan"
									? [request.personPath, request.garmentPath]
									: [request.personPath, request.garmentPath, generatedPath!],
							model: directorModel,
						});
					}
					return provider.completeSync({
						model: directorModel,
						systemPrompt: system,
						messages: [{ type: "user", content: user, images }],
						tools: [],
						maxTokens: 4096,
						reasoningEffort: "high",
					});
				},
			});
			const e = result.evaluation;
			return {
				content: [
					`✓ ${result.plan.title}`,
					`  engine: ${result.engine} (${result.generation.realModel})`,
					`  director: ${useOAuthCli ? `${directorModel} via OAuth` : directorModel}`,
					`  saved: ${result.generation.path}`,
					`  quality: ${e.overall}/100 · ${e.verdict}`,
					`  attempts: ${result.attempts}`,
					`  garment ${e.garmentFidelity} · identity ${e.identityConsistency} · anatomy ${e.anatomy}`,
					`  background ${e.backgroundCompliance}`,
					...e.evidence.map((line) => `  - ${line}`),
				].join("\n"),
				isError: e.verdict === "FAIL",
			};
		} catch (error) {
			return {
				content: `AI Director failed: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
	},
};
