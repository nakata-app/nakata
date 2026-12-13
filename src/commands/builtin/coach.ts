import type { PromptCommand } from "../types.ts";

// /coach — prompt engineering coach. Mevcut user prompt'unu analiz eder,
// shows its weaknesses and suggests an improved version. Adapted from the
// Google Labs enhance-prompt pattern.
//
// /coach <prompt>    → analysis + improved version
// /coach             → analyze the last user message

export const coachCommand: PromptCommand = {
	type: "prompt",
	name: "coach",
	description:
		"Prompt engineering coach: analyze a prompt for weaknesses and suggest improvements.",
	async execute(input, ctx) {
		const targetPrompt = input.args.join(" ").trim();

		return {
			prompt: [
				"You are a prompt engineering coach. Analyze the prompt below and give actionable improvements.",
				"",
				targetPrompt
					? `Prompt to analyze: "${targetPrompt}"`
					: "Prompt to analyze: the user's last message in this conversation.",
				"",
				"## Analysis criteria",
				"",
				"1. **Clarity**: Is the request unambiguous? Could two engineers interpret it differently?",
				"2. **Context**: Does it provide enough context (what, why, constraints)?",
				"3. **Specificity**: Is it specific enough to get a useful answer, or too vague?",
				"4. **Structure**: Is it well-organized? Would breaking it into steps help?",
				"5. **Constraints**: Are constraints stated (format, length, style, edge cases)?",
				"6. **Success criteria**: Is it clear what a good answer looks like?",
				"7. **Anti-patterns**: Check for: leading questions, buried ledes, vague quantifiers, missing edge cases, assumption hiding.",
				"",
				"## Output format",
				"```",
				"PROMPT COACH",
				"",
				"Score: <0-100>",
				"",
				"Weaknesses:",
				"1. <weakness> → <fix>",
				"2. ...",
				"",
				"Improved prompt:",
				"<rewritten prompt, ready to use>",
				"```",
				"",
				"Be direct. If the prompt is already good, say so and explain why. Do not invent weaknesses to look thorough.",
			].join("\n"),
			additionalContext: `cwd: ${ctx.cwd}, model: ${ctx.model}`,
		};
	},
};
