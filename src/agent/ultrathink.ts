// Reasoning-effort detection + token budget boost.
//
// Two public tiers:
//   overthink, "overthink" or "over think" in prompt → 3x tokens, high effort
//   ultrathink, "ultrathink" or "ultra think" → backwards-compatible alias
//   normal, default budget
//
// Effort levels (low/medium/high/max) control how hard the model reasons.
// "overthink" forces high effort. "ultrathink" is kept as an old alias.
// These are forwarded to the provider's reasoning knob (Anthropic extended-thinking
// budget / OpenAI reasoning_effort).
//
// Workflow/ultracode integration: when a workflow pattern runs, the Director's
// effort level cascades to Zeus/Fleet workers so the whole pipeline thinks at
// the same depth.

const OVERTHINK_RE = /\bover[\s-]?think\b/i;
const ULTRATHINK_RE = /\bultra[\s-]?think\b/i;

export type ThinkTier = "overthink" | "ultrathink" | "normal";

/** Detect which think tier the prompt requests. */
function detectThinkTier(prompt: string): ThinkTier {
	if (OVERTHINK_RE.test(prompt)) return "overthink";
	if (ULTRATHINK_RE.test(prompt)) return "ultrathink";
	return "normal";
}

/** True when the prompt asks for ultrathink (backwards-compat). */
export function detectUltrathink(prompt: string): boolean {
	return ULTRATHINK_RE.test(prompt) || OVERTHINK_RE.test(prompt);
}
/** Token budget multiplier. Overthink = 3x capped at 32k. Ultrathink is an alias. */
export function ultrathinkMaxTokens(base: number, prompt: string): number {
	const tier = detectThinkTier(prompt);
	if (tier === "overthink" || tier === "ultrathink")
		return Math.min(base * 3, 32000);
	return base;
}
// ── Effort → Worker cascade ───────────────────────────────────────────────────

/**
 * Effort level to inject into workflow/ultracode worker tasks.
 * When the Director is running in high-effort mode, workers get a prefix
 * that tells them to also think harder. This keeps the whole pipeline
 * at the same depth without modifying the worker prompt structure.
 */
export function effortWorkerPrefix(prompt: string): string {
	const tier = detectThinkTier(prompt);
	if (tier === "overthink") {
		return (
			"[OVERTHINK MODE] Think deeper than usual. Consider alternatives and edge cases. " +
			"Confidence < 70 means investigate further.\n\n"
		);
	}
	if (tier === "ultrathink") {
		return (
			"[OVERTHINK MODE] Think deeper than usual. Consider alternatives and edge cases. " +
			"Confidence < 70 means investigate further.\n\n"
		);
	}
	return "";
}

// ── /effort command data ──────────────────────────────────────────────────────

export const EFFORT_LEVELS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultracode",
] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isValidEffort(s: string): s is EffortLevel {
	return (EFFORT_LEVELS as readonly string[]).includes(s);
}

export function effortDescription(level: EffortLevel): string {
	switch (level) {
		case "low":
			return "Minimal reasoning, fastest response, lowest token cost";
		case "medium":
			return "Balanced reasoning (default)";
		case "high":
			return "Deeper reasoning, higher token usage (overthink level)";
		case "xhigh":
			return "Extended high-depth reasoning";
		case "max":
			return "Maximum depth, exhaustive reasoning";
		case "ultracode":
			return "Ultra depth + workflow patterns (xhigh + workflows)";
	}
}
