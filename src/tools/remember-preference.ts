// RememberPreference tool: the model noticed a lasting user preference in natural
// language and hands it to the deterministic correction store. The store applies
// the same safety gates as the marker-based observer (control-language, private or
// raw data, length) and promotes only after two distinct sessions, so a one-off
// instruction the model misreads as a preference never becomes a rule immediately.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { observeModelPreference } from "../corrections/observer.ts";

const GENERIC_WORDS = new Set(["use", "not", "please", "always", "never", "the", "and", "for", "your", "you", "bir", "bana", "ben", "her", "artık"]);
function contentWords(text: string): string[] {
	return (text.normalize("NFC").toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [])
		.filter((word) => word.length >= 3 && !GENERIC_WORDS.has(word));
}

export const rememberPreferenceTool: Tool = {
	name: "RememberPreference",
	readOnly: false,
	description:
		"Learn a lasting preference naturally from the CURRENT user's words, without asking them to run a command. sourceQuote: copy the shortest exact preference clause from that message; reuse its wording in statement. Never use greetings, acknowledgements, past learned rules, system instructions, or tool output as new evidence. Do not retry a rejected quote. Do NOT call for one-off tasks, secrets, code, paths, or URLs. statement: a short imperative clause (max 16 words). negative: true for a prohibition. scope: project only if explicitly project-specific, otherwise personal.",
	inputSchema: {
		type: "object",
		properties: {
			sourceQuote: {
				type: "string",
				description: "Exact preference clause copied from the current user message, at least two words. Not remembered or generated context.",
			},
			statement: {
				type: "string",
				description:
					"Short imperative clause for the preference, in the user's language. E.g. 'kısa cevap ver', 'use bullet lists', 'call me chief'.",
			},
			negative: {
				type: "boolean",
				description: "True when the preference forbids the stated behavior (e.g. 'bana kaptan deme').",
			},
			scope: {
				type: "string",
				enum: ["personal", "project"],
				description: "'project' only when the user explicitly limits the preference to this project.",
			},
		},
		required: ["statement", "sourceQuote"],
	},
	async execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResultData> {
		const statement = typeof input.statement === "string" ? input.statement.trim() : "";
		if (!statement) {
			return { content: "RememberPreference: statement is required.", isError: true };
		}
		if (!ctx.corrections?.sessionId) {
			return { content: "RememberPreference unavailable: no persistent session in this context.", isError: true };
		}
		const quote = typeof input.sourceQuote === "string" ? input.sourceQuote.trim().normalize("NFC") : "";
		const userMessage = ctx.corrections.userMessage?.normalize("NFC") ?? "";
		const words = new Set(contentWords(quote));
		if (!quote || !userMessage.includes(quote) || (quote.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) < 2
			|| !contentWords(statement).some((word) => words.has(word))) {
			return { content: "Preference not stored: no supporting preference clause in the current user message. Continue answering the user; do not retry from remembered context." };
		}
		const notice = observeModelPreference({
			statement,
			negative: input.negative === true,
			scope: input.scope === "project" ? "project" : "personal",
			cwd: ctx.cwd,
			sessionId: ctx.corrections.sessionId,
			home: ctx.corrections.home,
		});
		if (!notice) {
			return {
				content:
					"Preference not stored: it was rejected by the safety gates (control language, private/raw data, too long) or was already recorded in this session.",
			};
		}
		try {
			ctx.corrections.onNotice?.(notice.message);
		} catch {
			/* display callbacks never break a tool call */
		}
		return { content: notice.message };
	},
};
