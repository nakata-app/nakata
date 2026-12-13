import { homedir } from "node:os";
import { resolve as pathResolve } from "node:path";
import {
	type AspectRatio,
	apiKey,
	assistPrompt,
	generate,
	generateStylist,
	hasImageGateway,
	type Resolution,
	type StudioModel,
	uploadImage,
	validateImages,
} from "../image/studio.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { createProviderChain, resolveProviderConfig } from "../provider/index.ts";
import { handleImageWizardKey as handleImageWizardKeyPure, parseDroppedPaths } from "./image-wizard.ts";
import { type DiffViewerView, diffViewerMaxScroll, type ImageWizardView } from "./view.ts";

export interface ImageWizardControllerDeps {
	getWizard: () => ImageWizardView | null;
	setWizard: (wizard: ImageWizardView | null) => void;
	clearDragAnchor: () => void;
	mouseExit: () => void;
	requestRender: () => void;
	turnState: TurnState;
}

export interface ImageWizardController {
	diffViewerMax: (dv: DiffViewerView) => number;
	handleImageWizardKey: (key: string) => void;
}

/**
 * Image Studio overlay controller (AI assist / generate). The wizard object
 * and the drag anchor stay in the caller and are reached through accessor
 * deps; the pure key handling lives in ./image-wizard.ts.
 */
export function createImageWizardController(deps: ImageWizardControllerDeps): ImageWizardController {
	const diffViewerMax = (dv: DiffViewerView): number =>
		diffViewerMaxScroll(dv.diff, process.stdout.rows ?? 24, process.stdout.columns ?? 80);

	const doImageAssist = async () => {
		const w = deps.getWizard();
		if (!w || w.enhancing) return;
		w.assistErr = "";
		w.enhancing = true;
		deps.requestRender();
		try {
			const improved = await assistPrompt(w.prompt, async (system, user) => {
				const cfg = resolveProviderConfig();
				const provider = createProviderChain(cfg);
				return provider.completeSync({
					model: cfg.model,
					systemPrompt: system,
					messages: [{ type: "user", content: user }],
					tools: [],
					maxTokens: cfg.maxTokens ?? 4096,
				});
			});
			if (improved?.trim()) {
				const t = improved.trim().slice(0, 64_000);
				w.prompt = t;
				w.promptCursor = t.length;
				w.promptSel = null;
			} else {
				w.assistErr = "AI returned an empty response, try again.";
			}
		} catch (e) {
			w.assistErr = `AI error: ${e instanceof Error ? e.message : String(e)}`;
		} finally {
			w.enhancing = false;
			deps.requestRender();
		}
	};

	const runImageGenerate = async () => {
		const w = deps.getWizard();
		if (!w) return;
		if (!w.prompt.trim()) {
			w.error = "Prompt is empty.";
			w.errorReturn = "prompt";
			w.step = "error";
			deps.requestRender();
			return;
		}
		w.step = "running";
		w.status = "Working...";
		deps.requestRender();
		try {
			const key = apiKey();
			const managedGateway = hasImageGateway();
			if (w.model === "nakata-pro" && !managedGateway) {
				throw new Error("Nakata Pro requires an active Nakata plan. Run /activate and check /credits.");
			}
			if (w.stylist) {
				throw new Error("AI Director is unavailable until its managed gateway upload route is ready.");
			}
			if (w.model === "nakata-pro" && w.mode === "i2i") {
				throw new Error("Nakata Pro image-to-image is unavailable until the managed gateway upload route is ready.");
			}
			if (w.mode === "i2i" && !key) {
				throw new Error("Image transform needs a local KIE_API_KEY until the managed gateway upload route is ready.");
			}
			if (!key && !managedGateway) throw new Error("Image Studio is not configured (missing studio credentials).");
			if (w.saveDefault) {
				try {
					const dir = pathResolve(homedir(), ".svelka");
					const { mkdirSync, writeFileSync } = await import("node:fs");
					mkdirSync(dir, { recursive: true });
					writeFileSync(
						pathResolve(dir, "image-defaults.json"),
						JSON.stringify({ model: w.model, aspect: w.aspect, resolution: w.resolution }, null, 2),
						"utf8",
					);
				} catch {
					/* best-effort */
				}
			}
			if (w.stylist) {
				const r = await generateStylist({
					brief: w.prompt,
					imagePaths: w.paths,
					aspect: w.aspect as AspectRatio,
					resolution: w.resolution as Resolution,
					key: key!,
					onStatus: (s) => {
						const cur = deps.getWizard();
						if (cur) {
							cur.status = s;
							deps.requestRender();
						}
					},
				});
				deps.turnState.apply({
					type: "system",
					content: `[director] ${r.usedFallback ? "yerlesik sablon (director erisilemedi)" : `gpt-5.5 director, ${r.directorCredits.toFixed(2)} kredi`} - image ready: ${r.path}`,
					isError: false,
				});
			} else {
				let imageUrls: string[] | undefined;
				if (w.mode === "i2i") {
					const v = await validateImages(w.model as StudioModel, w.paths);
					if (!v.ok) {
						w.error = v.errors.join("\n");
						w.errorReturn = "drop";
						w.step = "error";
						deps.requestRender();
						return;
					}
					imageUrls = [];
					for (let i = 0; i < v.files.length; i++) {
						const cur = deps.getWizard();
						if (cur) {
							cur.status = `Uploading image ${i + 1}/${v.files.length}...`;
							deps.requestRender();
						}
						imageUrls.push(await uploadImage(v.files[i]!.path, key!));
					}
				}
				const r = await generate({
					model: w.model as StudioModel,
					mode: w.mode,
					prompt: w.prompt,
					imageUrls,
					aspect: w.aspect as AspectRatio,
					resolution: w.resolution as Resolution,
					key: key ?? "",
					onStatus: (s) => {
						const cur = deps.getWizard();
						if (cur) {
							cur.status = s;
							deps.requestRender();
						}
					},
				});
				deps.turnState.apply({
					type: "system",
					content: `[image] ${r.modelLabel} - image ready: ${r.path}`,
					isError: false,
				});
			}
			deps.setWizard(null);
			deps.clearDragAnchor();
			deps.mouseExit();
			deps.requestRender();
		} catch (e) {
			const cur = deps.getWizard();
			if (cur) {
				cur.error = e instanceof Error ? e.message : String(e);
				cur.errorReturn = "settings";
				cur.step = "error";
				deps.requestRender();
			}
		}
	};

	const handleImageWizardKey = (key: string) => {
		const w = deps.getWizard();
		if (!w) return;
		deps.clearDragAnchor();
		const result = handleImageWizardKeyPure(w, key, parseDroppedPaths);
		for (const effect of result.effects) {
			if (effect.type === "close") {
				deps.setWizard(null);
				deps.clearDragAnchor();
				deps.mouseExit();
			} else if (effect.type === "assist") void doImageAssist();
			else if (effect.type === "generate") void runImageGenerate();
			else if (effect.type === "render") deps.requestRender();
		}
	};

	return { diffViewerMax, handleImageWizardKey };
}
