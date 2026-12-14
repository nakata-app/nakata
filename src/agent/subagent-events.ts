import type { EngineEvent } from "./engine.ts";
import type { ConversationMessage } from "../types/core.ts";

export interface DrainedAgentEvents {
	text: string;
	errored: boolean;
	errorMsg: string;
	finalMessages?: ConversationMessage[];
	usage?: { input: number; output: number };
}

export function firstAgentLine(value: string, max = 80): string {
	const line = value.split("\n").find(item => item.trim().length > 0)?.trim() ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export async function drainAgentEvents(
	events: AsyncGenerator<EngineEvent>,
	onToolCall?: (toolName: string, input: Record<string, unknown>) => void,
	onText?: (delta: string) => void,
): Promise<DrainedAgentEvents> {
	let text = "";
	let errored = false;
	let errorMsg = "";
	let finalMessages: ConversationMessage[] | undefined;
	let usage: { input: number; output: number } | undefined;
	for await (const event of events) {
		if (event.type === "text" && event.content) {
			text += event.content;
			onText?.(event.content);
		} else if (event.type === "tool_call" && event.toolCall && onToolCall) {
			onToolCall(event.toolCall.name, event.toolCall.input);
		} else if (event.type === "done") {
			finalMessages = event.messages;
			if (event.usage) usage = { input: event.usage.input, output: event.usage.output };
		} else if (event.type === "error") {
			errored = true;
			errorMsg = event.error ?? "unknown";
			if (event.messages) finalMessages = event.messages;
			break;
		}
	}
	return { text, errored, errorMsg, finalMessages, usage };
}
