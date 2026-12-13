// Single source of truth for "which reasoning tier actually goes on the wire".
//
// Three forces decide it, and they used to live in three separate places —
// which is how glm-5.3 ended up thinking inside the visible message: the model
// layer produced "low", the host layer rewrote it to "none", and nothing
// recorded that "none" means something different for that family. Keeping the
// decision in one table makes the interaction visible and diffable:
//
//   1. the operator's tier (svelka's /effort: low|medium|high|max|ultra|…)
//   2. what the model family accepts (glm-5.3 rejects "medium", deepseek has
//      no "medium", provider-native "max" is preserved where it exists)
//   3. what the host does with "low" (ollama.com turns it into "none")
//
// Evidence for every rule below is a live measurement, noted inline.

import { capabilitiesOf, modelTail, type WireEffort } from "./model-capabilities.ts";

// svelka's top tiers collapse into one "highest" notion before the family
// decides whether that means "max" (GLM, DeepSeek) or "high" (everyone else).
const TOP_TIERS = new Set(["max", "ultra", "ultracode", "xhigh"]);

interface FamilyPolicy {
	/** Provider-native top tier: "max" keeps it, "high" flattens it. */
	topTier: "max" | "high";
	/** What a "medium" selection becomes on this family. */
	medium: WireEffort;
	/**
	 * Whether a host may rewrite "low" into "none" for this family. False when
	 * "none" closes the reasoning channel WITHOUT stopping the model.
	 */
	lowDowngradable: boolean;
}

export function familyPolicy(model: string): FamilyPolicy {
	const caps = capabilitiesOf(model);
	return { topTier: caps.topTier, medium: caps.medium, lowDowngradable: caps.lowDowngradable };
}

// Unknown tiers ("none", "minimal", "" and typos) mean "svelka's default".
function baseWireEffort(effort: string): "low" | "medium" | "high" {
	if (TOP_TIERS.has(effort)) return "high";
	if (effort === "low" || effort === "medium" || effort === "high") return effort;
	return "medium";
}

/** The family-level tier, before any host policy is applied. */
export function resolveModelEffort(effort: string, model: string): WireEffort {
	const policy = familyPolicy(model);
	if (TOP_TIERS.has(effort)) return policy.topTier;
	const base = baseWireEffort(effort);
	return base === "medium" ? policy.medium : base;
}

/**
 * Hosts where "low" is not actually a bounded tier and the only way to bound
 * reasoning is "none".
 *
 *  ollama.com/v1 — measured live 2026-10-21 on deepseek-v4.1-flash, same
 *  30k-char prompt, max_tokens 4096: low → 16.8k chars of thinking,
 *  finish=length, 0 text; "none" → 0 thinking, finish=stop, full answer (2/2).
 *  Local Ollama daemons were not measured and keep "low".
 *
 *  GLM-5.3 is the exception on ollama.com: "none" does NOT stop reasoning, it
 *  only closes the separate reasoning channel, and the model then streams its
 *  thinking INLINE in content (measured live 2026-11-03, glm-5.3-flash,
 *  "17*23 kac?": none → 523 chars of reasoning prose inside content with an
 *  empty reasoning field; low/high/max → clean split). That leak lands in
 *  visible messages and session records, so the family opts out of the
 *  downgrade via FamilyPolicy.lowDowngradable.
 *
 *  evren-llmapi.ssyz.org.tr — measured live 2026-10-30 on deepseek-v4.1-flash,
 *  max_tokens 512, "17*23 kac?": no param → 23 reasoning tokens, low → 37,
 *  none → 0 (3/3 runs, the answer "391" correct in every mode). Restricted to
 *  the deepseek family: on GLM at the same host "none" also returned 0
 *  reasoning in 5.5 s while one "low" sample produced no byte in 90 s, but a
 *  single failed sample is not proof, so GLM keeps its own tiers there.
 */
export function hostWithoutLowTier(host: string, model: string): boolean {
	if (host === "ollama.com") return true;
	if (host === "evren-llmapi.ssyz.org.tr") return modelTail(model).startsWith("deepseek-");
	return false;
}

function isUnboundedOnLowEndpoint(baseUrl: string, model: string): boolean {
	try {
		return hostWithoutLowTier(new URL(baseUrl).hostname, model);
	} catch {
		return false;
	}
}

/** The tier actually sent as `reasoning_effort`, host policy included. */
export function resolveWireEffort(effort: string, model: string, baseUrl: string): WireEffort {
	const wire = resolveModelEffort(effort, model);
	if (wire !== "low" || !familyPolicy(model).lowDowngradable) return wire;
	return isUnboundedOnLowEndpoint(baseUrl, model) ? "none" : "low";
}
