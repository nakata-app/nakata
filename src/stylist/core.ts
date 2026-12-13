import type { ImageContent } from "../types/core.ts";
import type {
	AspectRatio,
	GenerateResult,
	Resolution,
	StudioModel,
} from "../image/studio.ts";

export type StylistEngine = "nano" | "gpt-image-2" | "auto";

export interface StylistRequest {
	personPath: string;
	garmentPath: string;
	brief: string;
	engine: StylistEngine;
	aspect: AspectRatio;
	resolution: Resolution;
	/** Total generation attempts, including the first pass. Default 2. */
	maxAttempts?: number;
}

export interface StylingPlan {
	title: string;
	direction: string;
	palette: string[];
	supportingItems: string[];
	pose: string;
	set: string;
	mustPreserve: string[];
	negativeConstraints: string[];
	generationPrompt: string;
}

export interface StylistEvaluation {
	garmentFidelity: number;
	identityConsistency: number;
	anatomy: number;
	stylingCoherence: number;
	imageQuality: number;
	instructionCompliance: number;
	backgroundCompliance: number;
	overall: number;
	verdict: "PASS" | "FAIL";
	evidence: string[];
}

export interface StylistResult {
	engine: StylistEngine;
	studioModel: StudioModel;
	plan: StylingPlan;
	generation: GenerateResult;
	evaluation: StylistEvaluation;
	attempts: number;
}

export type VisionCompleter = (
	system: string,
	user: string,
	images: ImageContent[],
) => Promise<string>;

export interface StylistDeps {
	complete: VisionCompleter;
	loadImages(paths: string[]): ImageContent[];
	validate(
		model: StudioModel,
		paths: string[],
	): Promise<{ ok: boolean; files: { path: string }[]; errors: string[] }>;
	upload(path: string, key: string): Promise<string>;
	generate(input: {
		model: StudioModel;
		prompt: string;
		imageUrls: string[];
		aspect: AspectRatio;
		resolution: Resolution;
		key: string;
		outputFormat: "jpg";
	}): Promise<GenerateResult>;
	apiKey(): string | undefined;
}

const DIRECTOR_SYSTEM = `You are an elite fashion director and commercial styling planner.
Analyze the first image as the person/model and the second image as the hero garment.
Design one production-ready look that preserves both identity and garment construction.
The hero garment must remain fully visible and unobstructed: no hands in its pockets,
no added belt unless present in the garment reference, and no top covering its waistband.
Preserve the exact rise, leg width/taper, length, hem treatment, pockets, seams,
material, color variation and hardware. Never crop or restyle the garment silhouette.
Return ONLY valid JSON with these exact keys:
title, direction, palette, supportingItems, pose, set, mustPreserve,
negativeConstraints, generationPrompt.
All list fields are arrays of strings. generationPrompt must be detailed English
instructions for an image-to-image fashion generator. Never redesign the hero garment.`;

const EVALUATOR_SYSTEM = `You are an independent fashion-image quality evaluator.
Image 1 is the original person, image 2 the original garment, image 3 the generated result.
Return ONLY valid JSON with integer scores from 0 to 100 for:
garmentFidelity, identityConsistency, anatomy, stylingCoherence, imageQuality,
instructionCompliance, backgroundCompliance, overall; verdict must be PASS or FAIL;
evidence is an array of short factual strings. backgroundCompliance requires a flat,
empty, cool-neutral light gray/white seamless e-commerce background with no beige cast,
texture, room, horizon, floor-wall seam or architecture. PASS requires
garmentFidelity>=85, identityConsistency>=80, anatomy>=80,
instructionCompliance>=90, backgroundCompliance>=90, and overall>=84.`;

function parseJsonObject(raw: string): Record<string, unknown> {
	const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
	const parsed: unknown = JSON.parse(text);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("model returned a non-object JSON value");
	}
	return parsed as Record<string, unknown>;
}

function stringField(obj: Record<string, unknown>, key: string): string {
	const value = obj[key];
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`model JSON is missing string field '${key}'`);
	}
	return value.trim();
}

function stringList(obj: Record<string, unknown>, key: string): string[] {
	const value = obj[key];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`model JSON is missing string-array field '${key}'`);
	}
	return value.flatMap((item) => {
		const trimmed = item.trim();
		return trimmed ? [trimmed] : [];
	});
}

function score(obj: Record<string, unknown>, key: string): number {
	const value = obj[key];
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`evaluator JSON is missing numeric field '${key}'`);
	}
	return Math.max(0, Math.min(100, Math.round(value)));
}

export function parseStylingPlan(raw: string): StylingPlan {
	const obj = parseJsonObject(raw);
	return {
		title: stringField(obj, "title"),
		direction: stringField(obj, "direction"),
		palette: stringList(obj, "palette"),
		supportingItems: stringList(obj, "supportingItems"),
		pose: stringField(obj, "pose"),
		set: stringField(obj, "set"),
		mustPreserve: stringList(obj, "mustPreserve"),
		negativeConstraints: stringList(obj, "negativeConstraints"),
		generationPrompt: stringField(obj, "generationPrompt"),
	};
}

export function parseStylistEvaluation(raw: string): StylistEvaluation {
	const obj = parseJsonObject(raw);
	const claimedVerdict = obj.verdict;
	if (claimedVerdict !== "PASS" && claimedVerdict !== "FAIL") {
		throw new Error("evaluator JSON has an invalid verdict");
	}
	const scores = {
		garmentFidelity: score(obj, "garmentFidelity"),
		identityConsistency: score(obj, "identityConsistency"),
		anatomy: score(obj, "anatomy"),
		stylingCoherence: score(obj, "stylingCoherence"),
		imageQuality: score(obj, "imageQuality"),
		instructionCompliance: score(obj, "instructionCompliance"),
		backgroundCompliance: score(obj, "backgroundCompliance"),
		overall: score(obj, "overall"),
	};
	const passed =
		scores.garmentFidelity >= 85 &&
		scores.identityConsistency >= 80 &&
		scores.anatomy >= 80 &&
		scores.instructionCompliance >= 90 &&
		scores.backgroundCompliance >= 90 &&
		scores.overall >= 84;
	return {
		...scores,
		// The gate is code, not model opinion. A contradictory model verdict cannot
		// accidentally approve a low-quality commercial image.
		verdict: passed ? "PASS" : "FAIL",
		evidence: stringList(obj, "evidence"),
	};
}

export function resolveStylistModel(engine: StylistEngine): StudioModel {
	if (engine === "gpt-image-2") return "gpt-2";
	// Stylist work requires the high-fidelity Nano Banana Pro route. The standard
	// edit model returned sub-2K 864×1184 artifacts and visibly changed identity.
	return "nakata-pro";
}

export async function runStylist(
	request: StylistRequest,
	deps: StylistDeps,
): Promise<StylistResult> {
	const key = deps.apiKey();
	if (!key) throw new Error("Image Studio is not configured (missing studio credentials)");

	const refs = deps.loadImages([request.personPath, request.garmentPath]);
	if (refs.length !== 2) {
		throw new Error("person and garment must both be readable supported images");
	}

	const planRaw = await deps.complete(
		DIRECTOR_SYSTEM,
		`User brief: ${request.brief || "Create a commercially strong complete look."}`,
		refs,
	);
	const plan = parseStylingPlan(planRaw);
	const model = resolveStylistModel(request.engine);
	const validation = await deps.validate(model, [
		request.personPath,
		request.garmentPath,
	]);
	if (!validation.ok) throw new Error(validation.errors.join("\n"));

	const imageUrls: string[] = [];
	for (const file of validation.files) imageUrls.push(await deps.upload(file.path, key));
	const maxAttempts = Math.max(1, Math.min(2, request.maxAttempts ?? 2));
	let prompt = plan.generationPrompt;
	const backgroundContract = [
		"NON-NEGOTIABLE BACKGROUND:",
		"Use a flat seamless cool-neutral very-light gray or clean white e-commerce studio backdrop.",
		"No warm beige, cream, yellow cast, plaster, texture, room, architecture, baseboard,",
		"floor-wall horizon line, corner, shadow gradient, or visible set construction.",
		"Keep the background visually empty and consistent edge to edge.",
	].join(" ");
	prompt = `${prompt}\n\n${backgroundContract}`;
	let generation!: GenerateResult;
	let evaluation!: StylistEvaluation;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		generation = await deps.generate({
			model,
			prompt,
			imageUrls,
			aspect: request.aspect,
			resolution: request.resolution,
			key,
			outputFormat: "jpg",
		});
		const evalImages = deps.loadImages([
			request.personPath,
			request.garmentPath,
			generation.path,
		]);
		if (evalImages.length !== 3) {
			throw new Error("generated image could not be loaded for evaluation");
		}
		const evaluationRaw = await deps.complete(
			EVALUATOR_SYSTEM,
			`Styling direction: ${plan.direction}\nMust preserve: ${plan.mustPreserve.join("; ")}`,
			evalImages,
		);
		evaluation = parseStylistEvaluation(evaluationRaw);
		if (evaluation.verdict === "PASS" || attempt === maxAttempts) {
			return {
				engine: request.engine,
				studioModel: model,
				plan,
				generation,
				evaluation,
				attempts: attempt,
			};
		}
		prompt = [
			plan.generationPrompt,
			"",
			"CORRECTION PASS, fix every evaluator finding while preserving all correct details:",
			...evaluation.evidence.map((finding) => `- ${finding}`),
			"- Keep the hero garment completely unobstructed; hands outside pockets.",
			"- No added belt; keep the waistband visible.",
			"- Match the reference silhouette, leg width, taper, rise, and full hem length exactly.",
			`- ${backgroundContract}`,
		].join("\n");
	}
	throw new Error("stylist attempt loop ended unexpectedly");
}
