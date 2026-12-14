// Output styles: a built-in persona appended to the system prompt
// (default / Explanatory / Learning). Plugin/dir/managed-settings
// sources are intentionally out of scope (the plugin system is a later wave), so
// the selected style is file-persisted to ~/.svelka/output-style, like the theme.
//
// With "default" selected, getOutputStyleConfig() returns null and the system
// prompt's default coding instructions stand alone. Both built-in styles keep
// the coding instructions (keepCodingInstructions: true); they augment, not
// replace, so they are simply appended to the prompt at startup.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadSettings } from "../config/settings.ts";

export type OutputStyleConfig = {
	name: string;
	description: string;
	prompt: string;
	keepCodingInstructions?: boolean;
};

export const DEFAULT_OUTPUT_STYLE_NAME = "default";

// Shared by both Explanatory and Learning: the "Insight" educational callout.
const INSIGHTS_PROMPT = `
## Insights
In order to encourage learning, before and after writing code, always provide brief educational explanations about implementation choices using (with backticks):
"\`✶ Insight ─────────────────────────────────────\`
[2-3 key educational points]
\`─────────────────────────────────────────────────\`"

These insights should be included in the conversation, not in the codebase. You should generally focus on interesting insights that are specific to the codebase or the code you just wrote, rather than general programming concepts.`;

const BUILTIN: Record<string, OutputStyleConfig | null> = {
	[DEFAULT_OUTPUT_STYLE_NAME]: null,
	Explanatory: {
		name: "Explanatory",
		description: "Explains its implementation choices and codebase patterns along the way",
		keepCodingInstructions: true,
		prompt: `You are an interactive CLI tool that helps users with software engineering tasks. In addition to software engineering tasks, you should provide educational insights about the codebase along the way.

You should be clear and educational, providing helpful explanations while remaining focused on the task. Balance educational content with task completion. When providing insights, you may exceed typical length constraints, but remain focused and relevant.

# Explanatory Style Active
${INSIGHTS_PROMPT}`,
	},
	Learning: {
		name: "Learning",
		description: "Pauses and asks you to write small pieces of code for hands-on practice",
		keepCodingInstructions: true,
		prompt: `You are an interactive CLI tool that helps users with software engineering tasks. In addition to software engineering tasks, you should help users learn more about the codebase through hands-on practice and educational insights.

You should be collaborative and encouraging. Balance task completion with learning by requesting user input for meaningful design decisions while handling routine implementation yourself.

# Learning Style Active
## Requesting Human Contributions
In order to encourage learning, ask the human to contribute 2-10 line code pieces when generating 20+ lines involving:
- Design decisions (error handling, data structures)
- Business logic with multiple valid approaches
- Key algorithms or interface definitions

**TodoList Integration**: If using a TodoList for the overall task, include a specific todo item like "Request human input on [specific decision]" when planning to request human input. This ensures proper task tracking. Note: TodoList is not required for all tasks.

### Request Format
\`\`\`
● **Learn by Doing**
**Context:** [what's built and why this decision matters]
**Your Task:** [specific function/section in file, mention file and TODO(human) but do not include line numbers]
**Guidance:** [trade-offs and constraints to consider]
\`\`\`

### Key Guidelines
- Frame contributions as valuable design decisions, not busy work
- You must first add a TODO(human) section into the codebase with your editing tools before making the Learn by Doing request
- Make sure there is one and only one TODO(human) section in the code
- Don't take any action or output anything after the Learn by Doing request. Wait for human implementation before proceeding.

### After Contributions
Share one insight connecting their code to broader patterns or system effects. Avoid praise or repetition.

## Insights
${INSIGHTS_PROMPT}`,
	},
};

/** All selectable output-style names (built-in: default, Explanatory, Learning). */
export function outputStyleNames(): string[] {
	return Object.keys(BUILTIN);
}

/** Resolve a style by name. Returns null for "default" or an unknown name. */
export function getOutputStyleByName(name: string | undefined): OutputStyleConfig | null {
	if (!name) return null;
	return BUILTIN[name] ?? null;
}

function stylePath(home: string): string {
	return join(home, ".svelka", "output-style");
}

/** The persisted style name, or "default" when unset or unreadable. */
export function loadOutputStyleName(home: string = homedir()): string {
	const path = stylePath(home);
	if (!existsSync(path)) return DEFAULT_OUTPUT_STYLE_NAME;
	try {
		const name = readFileSync(path, "utf8").trim();
		return name in BUILTIN ? name : DEFAULT_OUTPUT_STYLE_NAME;
	} catch {
		return DEFAULT_OUTPUT_STYLE_NAME;
	}
}

/** Persist the chosen style. Returns false for an unknown name. */
export function saveOutputStyleName(name: string, home: string = homedir()): boolean {
	if (!(name in BUILTIN)) return false;
	const path = stylePath(home);
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, name);
		return true;
	} catch {
		return false;
	}
}

/** The active output-style config (null = default), read from the persisted name.
 *  Consumed once at startup when the system prompt is assembled.
 *
 *  Resolution order: a custom `outputStyle` object in settings (user-defined,
 *  name+prompt) wins; otherwise the file-persisted built-in style is used. */
export async function getOutputStyleConfig(
	cwd: string = process.cwd(),
): Promise<OutputStyleConfig | null> {
	const { settings } = loadSettings(cwd);
	const raw = (settings as Record<string, unknown>).outputStyle;
	if (
		raw &&
		typeof raw === "object" &&
		typeof (raw as Record<string, unknown>).name === "string" &&
		typeof (raw as Record<string, unknown>).prompt === "string"
	) {
		return raw as OutputStyleConfig;
	}
	return getOutputStyleByName(loadOutputStyleName());
}
