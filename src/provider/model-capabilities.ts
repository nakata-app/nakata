// One table per model family: everything the OpenAI-compatible wire needs to
// know about a family lives here.
//
// Before this file the same prefix lists were written out four times — once for
// the reasoning_effort gate, once for the retained-reasoning allow-list, once
// for max_tokens vs max_completion_tokens, and once for the effort tiers. Adding
// a model family meant remembering all four, and missing one produced silent
// breakage (glm-5.3 reasoning streamed into the visible answer). Every rule
// below carries the measurement that justifies it.

export type WireEffort = "low" | "medium" | "high" | "max" | "none";

// Model ids can be namespaced by OpenRouter/NIM (vendor/model), while Ollama
// ids are stripped at the request boundary. Match the actual model tail so the
// same reasoning model gets the same wire treatment on every route.
export function modelTail(model: string): string {
	const m = model.toLowerCase();
	return m.slice(m.lastIndexOf("/") + 1);
}

export interface FamilyCapabilities {
	/** Accepts the `reasoning_effort` field; others 400 on unknown params. */
	effort: boolean;
	/** Round-trips assistant `reasoning_content` on follow-up turns. */
	retainedReasoning: boolean;
	/** Rejects `max_tokens`; requires `max_completion_tokens`. */
	maxCompletionTokens: boolean;
	/** Provider-native top tier: "max" keeps it, "high" flattens svelka's top tiers. */
	topTier: "max" | "high";
	/** What a "medium" selection becomes on this family. */
	medium: WireEffort;
	/**
	 * Whether a host may rewrite "low" into "none". False when "none" closes the
	 * reasoning channel WITHOUT stopping the model.
	 */
	lowDowngradable: boolean;
}

interface FamilyRule {
	test: (tail: string) => boolean;
	caps: FamilyCapabilities;
}

// Order matters: first match wins, so specific families precede their parents.
const FAMILIES: FamilyRule[] = [
	{
		// DeepSeek accepts low/high/max (server maps medium→high) and documents
		// that assistant reasoning_content MUST be passed back on the next turn.
		test: (t) => t.startsWith("deepseek-"),
		caps: {
			effort: true,
			retainedReasoning: true,
			maxCompletionTokens: false,
			topTier: "max",
			medium: "high",
			lowDowngradable: true,
		},
	},
	{
		// GLM-5.3/5.3-flash (and ~z-ai/glm-latest aliases, which redirect to
		// the latest GLM flagship — currently glm-5.3) accept low|high|max only
		// (live 2026-08-30: medium → 400 code 1210) and keep "max" natively.
		// "none" does not stop reasoning on ollama.com, it only closes the
		// reasoning channel and the thinking then streams INLINE in content
		// (live 2026-11-03, glm-5.3-flash), so the family opts out of the host
		// downgrade.
		test: (t) => t.startsWith("glm-5.3") || t.startsWith("glm-latest"),
		caps: {
			effort: true,
			retainedReasoning: false,
			maxCompletionTokens: false,
			topTier: "max",
			medium: "low",
			lowDowngradable: false,
		},
	},
	{
		// Older GLMs (5.2 and back) accept the full low|medium|high|max set.
		test: (t) => t.startsWith("glm-"),
		caps: {
			effort: true,
			retainedReasoning: false,
			maxCompletionTokens: false,
			topTier: "max",
			medium: "medium",
			lowDowngradable: true,
		},
	},
	{
		// OpenAI o-series / gpt-5.6: reasoning_effort yes, reasoning_content never
		// re-enters context (stateless), and max_tokens is rejected.
		test: (t) => t.startsWith("o1") || t.startsWith("o3") || t.startsWith("gpt-5.6-"),
		caps: {
			effort: true,
			retainedReasoning: false,
			maxCompletionTokens: true,
			topTier: "high",
			medium: "medium",
			lowDowngradable: true,
		},
	},
	{
		// "qwen" prefix, not "qwen-": Ollama hosts qwen WITHOUT a dash (qwen3.8,
		// qwen3-coder…), so an anchored match would silently skip their
		// reasoning round-trip. They do not take reasoning_effort.
		test: (t) => t.startsWith("qwen"),
		caps: {
			effort: false,
			retainedReasoning: true,
			maxCompletionTokens: false,
			topTier: "high",
			medium: "medium",
			lowDowngradable: true,
		},
	},
];

const DEFAULT_CAPS: FamilyCapabilities = {
	effort: false,
	retainedReasoning: false,
	maxCompletionTokens: false,
	topTier: "high",
	medium: "medium",
	lowDowngradable: true,
};

export function capabilitiesOf(model: string): FamilyCapabilities {
	const tail = modelTail(model);
	return FAMILIES.find((rule) => rule.test(tail))?.caps ?? DEFAULT_CAPS;
}
