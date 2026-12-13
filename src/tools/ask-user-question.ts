// Svelka AskUserQuestion tool, present structured questions to the operator
// and collect their answers (radio or multi-select).
//
// Requires an OPTIONAL ctx.askUser capability (wired by the entrypoint):
//   ctx.askUser?(q: {
//     question: string;
//     header?: string;
//     options: { label: string; description?: string }[];
//     multiSelect?: boolean;
//   }) => Promise<string[]>
//
// When ctx.askUser is absent (headless / non-interactive environments) the
// tool auto-picks the FIRST option for every question and returns a result
// that clearly signals "headless: defaulted to first option", the caller
// can proceed deterministically without blocking.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { coerceToolInputBySchema } from "./coerce-input.ts";

// ─── types (mirrors what the maintainer must add to ToolContext) ──────────────

interface QuestionOption {
	label: string;
	description?: string;
	/** Optional preview content rendered when this option is focused.
	 *  Use for code snippets, ASCII mockups, or visual comparisons. */
	preview?: string;
}

interface Question {
	question: string;
	header?: string;
	options: QuestionOption[];
	multiSelect?: boolean;
}

// ─── validation helpers ───────────────────────────────────────────────────────

function validateInput(input: Record<string, unknown>): { questions: Question[] } | { error: string } {
	const normalized = coerceToolInputBySchema(askUserQuestionTool.inputSchema, input);
	if (!Array.isArray(normalized.questions)) {
		return { error: "questions must be an array" };
	}
	const raw = normalized.questions as unknown[];
	if (raw.length < 1 || raw.length > 4) {
		return { error: `questions must contain 1-4 items, got ${raw.length}` };
	}
	const questions: Question[] = [];
	for (let i = 0; i < raw.length; i++) {
		const q = raw[i];
		if (q === null || typeof q !== "object") {
			return { error: `questions[${i}] must be an object` };
		}
		const qObj = q as Record<string, unknown>;
		if (typeof qObj.question !== "string" || !qObj.question.trim()) {
			return { error: `questions[${i}].question must be a non-empty string` };
		}
		if (!Array.isArray(qObj.options)) {
			return { error: `questions[${i}].options must be an array` };
		}
		const opts = qObj.options as unknown[];
		if (opts.length < 2 || opts.length > 4) {
			return { error: `questions[${i}].options must contain 2-4 items, got ${opts.length}` };
		}
		const parsedOpts: QuestionOption[] = [];
		for (let j = 0; j < opts.length; j++) {
			const o = opts[j];
			if (o === null || typeof o !== "object") {
				return { error: `questions[${i}].options[${j}] must be an object` };
			}
			const oObj = o as Record<string, unknown>;
			if (typeof oObj.label !== "string" || !oObj.label.trim()) {
				return { error: `questions[${i}].options[${j}].label must be a non-empty string` };
			}
			parsedOpts.push({
				label: oObj.label,
				...(typeof oObj.description === "string" ? { description: oObj.description } : {}),
				...(typeof oObj.preview === "string" ? { preview: oObj.preview } : {}),
			});
		}
		questions.push({
			question: qObj.question,
			...(typeof qObj.header === "string" ? { header: qObj.header } : {}),
			options: parsedOpts,
			multiSelect: qObj.multiSelect === true,
		});
	}
	return { questions };
}

// ─── Tool implementation ──────────────────────────────────────────────────────

export const askUserQuestionTool: Tool = {
	name: "AskUserQuestion",
	description:
		"Ask the operator one or more structured questions and collect their answers. " +
		"Each question has 2-4 labelled options; use multiSelect:true to allow " +
		"multiple selections. Accepts 1-4 questions per call. In headless / " +
		"non-interactive environments the first option of each question is chosen " +
		"automatically so the agent can proceed deterministically.",
	inputSchema: {
		type: "object",
		properties: {
			questions: {
				type: "array",
				description: "1-4 questions to ask the operator.",
				minItems: 1,
				maxItems: 4,
				items: {
					type: "object",
					properties: {
						question: {
							type: "string",
							description: "The question text shown to the operator.",
						},
						header: {
							type: "string",
							description: "Optional section header displayed above the question.",
						},
						options: {
							type: "array",
							description: "2-4 answer options.",
							minItems: 2,
							maxItems: 4,
							items: {
								type: "object",
								properties: {
									label: {
										type: "string",
										description: "Short, human-readable option label.",
									},
									description: {
										type: "string",
										description:
											"Optional longer explanation for the option. Inline markdown " +
											"(**bold**, `code`) is rendered.",
									},
									preview: {
										type: "string",
										description:
											"Optional preview shown in a bordered panel when this option is focused. " +
											"Markdown is rendered when the content has a fenced code block or a pipe " +
											"table: use a table to compare options side by side, a fenced block for code. " +
											"Anything else (hand-aligned ASCII mockups, terminal transcripts, box drawing) " +
											"is printed verbatim, so alignment drawn on purpose survives. " +
											"Use previews for concrete artifacts the user must compare visually.",
									},
								},
								required: ["label"],
								additionalProperties: false,
							},
						},
						multiSelect: {
							type: "boolean",
							description:
								"When true, the operator may choose more than one option. " +
								"Defaults to false (single-select / radio).",
						},
					},
					required: ["question", "options"],
					additionalProperties: false,
				},
			},
		},
		required: ["questions"],
		additionalProperties: false,
	},
	readOnly: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		// ── validate ─────────────────────────────────────────────────────────
		const validated = validateInput(input);
		if ("error" in validated) {
			return { content: validated.error, isError: true };
		}
		const { questions } = validated;

		// ── headless path ─────────────────────────────────────────────────────
		// ctx.askUser is an OPTIONAL capability added by the entrypoint.
		// Cast to access it without modifying the committed types.ts.
		const askUser = (ctx as unknown as { askUser?: (q: Question) => Promise<string[]> }).askUser;

		if (!askUser) {
			const lines: string[] = [
				"headless: no interactive input, defaulted to the first option for each question.",
				"",
			];
			for (const q of questions) {
				const chosen = q.options[0].label;
				lines.push(`Q: ${q.question}`);
				lines.push(`A: ${chosen} (auto-selected, first option)`);
				lines.push("");
			}
			return { content: lines.join("\n").trimEnd() };
		}

		// ── interactive path ──────────────────────────────────────────────────
		const lines: string[] = [];
		for (const q of questions) {
			let chosen: string[];
			try {
				chosen = await askUser(q);
			} catch (err) {
				// If the UI layer throws (e.g. dismissed), fall back to first option.
				const fallback = q.options[0].label;
				lines.push(`Q: ${q.question}`);
				lines.push(
					`A: ${fallback} (fallback, interactive input failed: ${err instanceof Error ? err.message : String(err)})`,
				);
				lines.push("");
				continue;
			}
			// Options are suggestions; preserve explicit non-empty operator text too.
			const accepted = chosen.map((l) => l.trim()).filter(Boolean);
			const display = accepted.length > 0 ? accepted.join(", ") : q.options[0].label + " (default)";
			lines.push(`Q: ${q.question}`);
			lines.push(`A: ${display}`);
			lines.push("");
		}

		return { content: lines.join("\n").trimEnd() };
	},
};
