// Model-class adaptive tool surface and plan injection (HARNESS_VALUE_PLAN Item 5).
//
// Grounding:
// - SWE-agent (arXiv 2405.15793) & Agentless (arXiv 2407.01489):
//   Smaller/compact models (<70B, flash, mini) suffer from tool hallucination,
//   noisy schemas, and syntax errors when given broad multi-tool surfaces.
//   Constraining to structured coding primitives (Read, Write, Edit, Grep, Glob,
//   Bash, Ls, TodoWrite) and injecting explicit execution discipline reliably
//   raises task completion and reduces wasted turns.
// - Frontier models (Sonnet, Opus, o1, o3, R1) perform best with unconstrained,
//   bash-rich tool surfaces and do not require plan-injection overhead.
//
// Behavior is opt-in via QueryOptions.adaptiveSurface or SVELKA_ADAPTIVE_SURFACE=1.
// When disabled (default), behavior is byte-for-byte unchanged.

import type { ToolDefinition } from "../types/core.ts";
import { lookupModelPrice } from "../cost-router/pricing.ts";

export type ModelClass = "compact" | "frontier";

export const STRUCTURED_CODING_TOOLS: readonly string[] = [
	"Read",
	"Write",
	"Edit",
	"Multiedit",
	"Grep",
	"Glob",
	"Bash",
	"Ls",
	"TodoWrite",
];

const COMPACT_PATTERNS = [
	/flash/i,
	/mini/i,
	/haiku/i,
	/nano/i,
	/small/i,
	/lite/i,
	/\b(?:7b|8b|14b|32b)\b/i,
	/qwen.*coder/i,
	/deepseek.*flash/i,
];

const FRONTIER_PATTERNS = [
	/sonnet/i,
	/opus/i,
	/\bo1\b/i,
	/\bo3\b/i,
	/gpt-5/i,
	/gpt-4o\b/i,
	/deepseek-r1/i,
	/deepseek-v3/i,
	/\b(?:70b|671b)\b/i,
];

/**
 * Classify a model into compact (fast/cheap/smaller) vs frontier (flagship/heavy reasoning).
 */
export function classifyModel(model: string): ModelClass {
	const normalized = model.toLowerCase().trim();

	// Explicit compact matches first (e.g. gpt-4o-mini, gemini-flash, deepseek-flash)
	for (const pattern of COMPACT_PATTERNS) {
		if (pattern.test(normalized)) return "compact";
	}

	// Explicit frontier matches
	for (const pattern of FRONTIER_PATTERNS) {
		if (pattern.test(normalized)) return "frontier";
	}

	// Fallback to pricing catalog: output cost < $1.00/M tokens = compact
	const price = lookupModelPrice(model);
	if (price) {
		if (price.output < 1.0) return "compact";
		if (price.output >= 3.0) return "frontier";
	}

	// Ollama/local models default to compact unless explicitly flagship
	if (normalized.startsWith("ollama/")) return "compact";

	return "frontier";
}

/**
 * Filter an array of ToolDefinitions based on model class.
 * Compact models get focused structured coding tools; frontier models get the full surface.
 */
export function filterAdaptiveToolSurface(
	tools: ToolDefinition[],
	modelClass: ModelClass,
	options?: { compactTools?: string[] },
): ToolDefinition[] {
	if (modelClass === "frontier") return tools;

	const allowedSet = new Set(
		(options?.compactTools ?? STRUCTURED_CODING_TOOLS).map((name) =>
			name.toLowerCase(),
		),
	);

	const filtered = tools.filter((t) => allowedSet.has(t.name.toLowerCase()));
	// Guard against empty result if tools list had none of the standard names
	return filtered.length > 0 ? filtered : tools;
}

/**
 * Generate plan injection guidance for compact models on coding tasks.
 * Returns null for frontier models or when no guidance is needed.
 */
export function generatePlanGuidance(
	modelClass: ModelClass,
	taskContext?: string,
): string | null {
	if (modelClass === "frontier") return null;

	return [
		"[execution plan guidance]",
		"Disciplined execution steps for reliable completion:",
		"1. Inspect first: locate target files with Glob/Grep and Read contents before editing.",
		"2. Minimal edit: formulate the exact change and apply it cleanly with Edit/Write.",
		"3. Independent verify: run the test suite or compilation checks to verify the fix before concluding.",
	].join("\n");
}
