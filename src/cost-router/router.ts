// Task-aware model router: picks the cheapest adequate model for the job.
// Uses heuristics (turn count, tool usage, token volume) rather than an LLM
// eval — every model call to evaluate costs money, defeating the purpose.

import {
	type ModelPrice,
	estimateModelCost,
	lookupModelPrice,
	modelTier,
} from "./pricing.ts";

export type TaskPromptType = "code" | "chat" | "tool-heavy" | "vision" | "structured";

export interface TaskProfile {
	/** Total user+system tokens in the prompt */ promptTokens: number;
	/** Expected output tokens (estimated from prompt ratio) */ outputTokens: number;
	/** Whether image/vision input is involved */ hasVision: boolean;
	/** Whether heavy tool use is expected (many Write/Edit/Bash) */ heavyTools: boolean;
	/** Whether the task requires structured/JSON output */ needsStructured: boolean;
	/** Turn number within the session (1 = first turn) */ turn: number;
}

export function modelsForProvider(
	models: string[],
	provider: string,
): string[] {
	return models.filter((model) => lookupModelPrice(model, provider)?.provider === provider);
}

export interface RouterChoice {
	model: string;
	provider: string;
	price: ModelPrice | undefined;
	estimatedCost: number;
	tier: "free" | "cheap" | "mid" | "premium";
	reason: string;
}

/**
 * Baseline cost for the same work, priced against a flagship model.
 * Uses Sonnet 5 pricing as the comparator (a common flagship baseline).
 */
/** Label shown next to the baseline price. Names the model we price against,
 *  never a competing product. */
export const COST_BASELINE_LABEL = "Sonnet 5";

export function baselineModelCost(
	inputTokens: number,
	outputTokens: number,
): number {
	return estimateModelCost("claude-sonnet-5", inputTokens, outputTokens);
}

/** Vision-capability heuristics must inspect the model slug, not just its gateway. */
export function isVisionCapableModel(model: string, price: ModelPrice): boolean {
	const slug = model.toLowerCase();
	// Explicit multimodal variants override their otherwise text-only families.
	if (slug.includes("vision") || slug.includes("-vl")) return true;

	const visionBlocklist = ["deepseek", "minimax", "moonshot", "glm"];
	if (visionBlocklist.includes(price.provider)) return false;

	// Vendor names are often hidden behind a provider gateway such as Evren,
	// Ollama, Refuseless, NVIDIA NIM or OpenRouter.
	return !/(?:^|\/)(?:deepseek|minimax|glm|kimi|ministral|mistral-large-3|nemotron|laguna|qwen3\.5-122b|qwen3\.8-flash|hy3)(?:[-_.:]|$)/i.test(slug);
}

/** Rank models by cost and return the cheapest adequate one. */
export function pickCheapestAdequate(
	profile: TaskProfile,
	availableModels: string[],
): RouterChoice | null {
	if (availableModels.length === 0) return null;

	const scored: Array<{
		model: string;
		price: ModelPrice | undefined;
		cost: number;
		adequate: boolean;
		index: number;
	}> = [];

	for (const [index, model] of availableModels.entries()) {
		const price = lookupModelPrice(model);
		if (!price) continue;
		const cost = estimateModelCost(
			model,
			profile.promptTokens,
			profile.outputTokens,
		);

		// Adequacy filters
		let adequate = true;
		const tier = modelTier(price);

		// Simple tasks (low tokens, no tools) → cheap models only
		if (
			profile.promptTokens < 2000 &&
			!profile.heavyTools &&
			!profile.needsStructured
		) {
			if (tier === "premium" || tier === "mid") adequate = false;
		}

		// Vision tasks require a model with image understanding, irrespective
		// of which gateway exposes its API.
		if (profile.hasVision && !isVisionCapableModel(model, price)) adequate = false;

		// Tools, schema-constrained output and long multi-turn contexts should
		// avoid rate-limited free-tier routes when paid alternatives exist.
		if (
			tier === "free" &&
			(profile.heavyTools || profile.needsStructured ||
				(profile.turn >= 5 && profile.promptTokens >= 8_000))
		) adequate = false;

		scored.push({ model, price, cost, adequate, index });
	}

	// Stable tie-break: output price (when no input tokens), active model at
	// index zero, then original catalog order. Both paths share the comparator.
	const compareScored = (a: (typeof scored)[number], b: (typeof scored)[number]): number => {
		if (Math.abs(a.cost - b.cost) >= 1e-12) return a.cost - b.cost;
		if (profile.promptTokens === 0 && a.price && b.price && a.price.output !== b.price.output) {
			return a.price.output - b.price.output;
		}
		if (a.index === 0 && b.index !== 0) return -1;
		if (b.index === 0 && a.index !== 0) return 1;
		return a.index - b.index;
	};

	// Filter to adequate models, sort by cost ascending
	const adequate = scored.filter((s) => s.adequate);
	if (adequate.length === 0) {
		// Fallback: pick the cheapest available regardless
		scored.sort(compareScored);
		const fallback = scored[0];
		if (!fallback) return null;
		return {
			model: fallback.model,
			provider: fallback.price?.provider ?? "unknown",
			price: fallback.price,
			estimatedCost: fallback.cost,
			tier: modelTier(fallback.price),
			reason: "fallback (no adequate found, picked cheapest)",
		};
	}

	adequate.sort(compareScored);
	const best = adequate[0];
	return {
		model: best.model,
		provider: best.price?.provider ?? "unknown",
		price: best.price,
		estimatedCost: best.cost,
		tier: modelTier(best.price),
		reason: "cheapest adequate",
	};
}

/** Estimate task profile from conversation context. */
export function estimateTaskProfile(
	promptTokens: number,
	turn: number,
	promptType: TaskPromptType,
): TaskProfile {
	const outputRatio =
		promptType === "chat" ? 1.5 : promptType === "code" ? 0.8 : 1.0;
	return {
		promptTokens,
		outputTokens: Math.round(promptTokens * outputRatio),
		hasVision: promptType === "vision",
		heavyTools: promptType === "tool-heavy" || promptType === "code",
		needsStructured: promptType === "structured",
		turn,
	};
}

/** Human-readable comparison: "$X (Flash) · Sonnet 5 would cost ~$Y".
 *  Names the BASELINE MODEL, not any vendor's product: the number comes from
 *  claude-sonnet-5 token pricing, so the model name is the accurate label and
 *  the product comparison was never what we were actually measuring. */
export function formatCostComparison(
	actualCost: number,
	inputTokens: number,
	outputTokens: number,
	modelLabel: string,
): string {
	const baselineCost = baselineModelCost(inputTokens, outputTokens);
	const actual = formatCostForLabel(actualCost);
	const baselineLabel = formatCostForLabel(baselineCost);
	const saving =
		baselineCost > 0 && actualCost > 0
			? Math.round((1 - actualCost / baselineCost) * 100)
			: 0;
	let line = `${actual} (${modelLabel})`;
	if (saving > 0) {
		line += ` · ${COST_BASELINE_LABEL} would cost ${baselineLabel} (${saving}% more)`;
	} else if (baselineCost > 0) {
		line += ` · ${COST_BASELINE_LABEL} would cost ${baselineLabel}`;
	}
	return line;
}

function formatCostForLabel(usd: number): string {
	if (usd <= 0) return "free";
	if (usd < 0.001) return "<$0.001";
	return `$${usd.toFixed(usd < 0.01 ? 4 : usd < 0.1 ? 3 : 2)}`;
}