// Shared non-streaming collector and tool-argument bounds for every wire.
//
// Providers differ in wire format but not in the two jobs below: drain a
// CompletionEvent stream into one string, and cap accumulated tool-call JSON.
// Keeping them here prevents the four completeSync copies and the OpenAI-only
// argument cap from drifting apart.
import type { CompletionEvent } from "../types/core.ts";

const DEFAULT_MAX_TOOL_ARGUMENT_CHARS = 8 * 1024 * 1024;

/** Operator-configured cap for accumulated tool-call arguments on any wire. */
export function maxToolArgumentChars(): number {
	const configured = Number(process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS);
	return Number.isSafeInteger(configured) && configured > 0
		? configured
		: DEFAULT_MAX_TOOL_ARGUMENT_CHARS;
}

export interface CollectCompletionOptions {
	/**
	 * Some OpenAI-compatible routes return 200 with an empty final content while
	 * placing the usable answer exclusively in reasoning. Sync utility callers
	 * (improver, extraction, summary) cannot consume a separate thinking channel,
	 * so they opt into using it only when no final text arrived.
	 */
	fallbackToThinking?: boolean;
	/** Message used when an error event carries none. */
	errorFallback?: string;
}

/** Drain a completion stream into the final answer text. */
export async function collectCompletionText(
	stream: AsyncIterable<CompletionEvent>,
	options: CollectCompletionOptions = {},
): Promise<string> {
	const parts: string[] = [];
	const reasoningParts: string[] = [];
	for await (const event of stream) {
		if (event.type === "text" && event.content) parts.push(event.content);
		else if (options.fallbackToThinking && event.type === "thinking" && event.content) {
			reasoningParts.push(event.content);
		}
		// A non-streaming caller has no error channel, so surface a stream error as
		// a throw instead of silently returning "" (which masked the real cause as
		// a misleading "empty summary" in compaction).
		else if (event.type === "error") {
			throw new Error(event.error ?? options.errorFallback ?? "provider stream error");
		}
	}
	if (parts.length > 0) return parts.join("");
	return options.fallbackToThinking ? reasoningParts.join("") : "";
}
