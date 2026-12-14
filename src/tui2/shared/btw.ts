import type { ConversationMessage } from "../../types/core.ts";
import type { DisplayMessage } from "./types.ts";

export type BtwOverlayState = {
	id: number;
	question: string;
	status: "loading" | "done" | "error";
	response?: string;
	error?: string;
};

export function buildBtwPrompt(question: string): string {
	return `<system-reminder>This is a side question from the user. You must answer this question directly in a single response.

IMPORTANT CONTEXT:
- You are a separate, lightweight agent spawned to answer this one question
- The main agent is NOT interrupted - it continues working independently in the background
- You share the conversation context but are a completely separate instance
- Do NOT reference being interrupted or what you were "previously doing" - that framing is incorrect

CRITICAL CONSTRAINTS:
- You have NO tools available - you cannot read files, run commands, search, or take any actions
- This is a one-off response - there will be no follow-up turns
- You can ONLY provide information based on what you already know from the conversation context
- NEVER say things like "Let me try...", "I'll now...", "Let me check...", or promise to take any action
- If you don't know the answer, say so - do not offer to look it up or investigate

Simply answer the question with the information you have.</system-reminder>

${question}`;
}

/**
 * Fallback answer extraction for a side (/btw) query: the last non-empty
 * assistant message in the engine's final `done.messages`. Used when no
 * streaming `text` deltas were collected — some engine/provider paths surface
 * the reply ONLY as the consolidated final assistant message (e.g. a reasoning
 * model that emits thinking then a single answer). Without this, /btw stuck on
 * "Answering side question…" / "No response received" even though the model did
 * answer. Returns "" when there is genuinely no assistant text.
 */
export function pickBtwFallbackAnswer(
	messages: ConversationMessage[] | undefined,
): string {
	if (!messages) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m && m.type === "assistant" && typeof m.content === "string" && m.content.trim()) {
			return m.content;
		}
	}
	return "";
}

/** Keep the conversation context, but omit a currently streaming tail. */
export function buildBtwContext(
	messages: DisplayMessage[],
	busy: boolean,
): ConversationMessage[] {
	const source =
		busy && messages.at(-1)?.kind === "assistant"
			? messages.slice(0, -1)
			: messages;
	const context: ConversationMessage[] = [];
	for (const message of source) {
		if (message.kind === "user") {
			context.push({ type: "user", content: message.text });
		} else if (message.kind === "assistant") {
			context.push({ type: "assistant", content: message.text });
		}
	}
	return context;
}
