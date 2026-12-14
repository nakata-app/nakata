import type { createTurnState } from "../interactive-core/turn-state.ts";
import { DISPLAY_STREAM_CHARS } from "./shared/reducer.ts";
import type { DisplayMessage } from "./shared/types.ts";

type TurnState = ReturnType<typeof createTurnState>;

/**
 * Bound replayed/bridged message payloads to the same display budget the live
 * stream reducer uses, so a restored session cannot allocate an unbounded row.
 */
export function boundDisplayMessage(message: DisplayMessage): DisplayMessage {
	if (message.kind === "user" || message.kind === "assistant" || message.kind === "thinking") {
		return { ...message, text: message.text.slice(-DISPLAY_STREAM_CHARS) };
	}
	if (message.kind === "system") return { ...message, text: message.text.slice(-DISPLAY_STREAM_CHARS) };
	if (message.kind === "tool") return { ...message, result: message.result?.slice(-DISPLAY_STREAM_CHARS) };
	return message;
}

/** Replay a persisted/bridged display message into the turn-state reducer. */
export function applyDisplayMessage(state: TurnState, message: DisplayMessage): void {
	if (message.kind === "user") {
		state.apply({
			type: "user",
			content: message.text,
			createdAt: message.createdAt,
		});
		return;
	}
	if (message.kind === "assistant") {
		if (message.thinking) {
			state.apply({
				type: "thinking",
				content: message.thinking,
				createdAt: message.createdAt,
			});
		}
		if (message.text) {
			state.apply({
				type: "text",
				content: message.text,
				createdAt: message.createdAt,
			});
		}
		for (const tool of message.tools ?? []) {
			state.apply({
				type: "tool_start",
				id: tool.id,
				name: tool.name,
				preview: tool.preview,
				diff: tool.diff,
			});
			state.apply({
				type: "tool_finish",
				id: tool.id,
				content: tool.result ?? "",
				isError: tool.status === "error",
			});
		}
		state.apply({ type: "finish" });
		return;
	}
	if (message.kind === "thinking") {
		state.apply({ type: "thinking", content: message.text });
		state.apply({ type: "finish" });
		return;
	}
	if (message.kind === "activity") {
		state.apply({
			type: "activity",
			message: message.text,
			phase: message.phase,
			importance: message.importance,
			createdAt: message.createdAt,
		});
		return;
	}
	if (message.kind === "tool") {
		state.apply({
			type: "tool_start",
			id: message.id,
			name: message.name,
			preview: message.preview,
			diff: message.diff,
		});
		state.apply({
			type: "tool_finish",
			id: message.id,
			content: message.result ?? "",
			isError: message.status === "error",
		});
		return;
	}
	if (message.kind === "system") {
		state.apply({
			type: "system",
			content: message.text,
			isError: false,
			createdAt: message.createdAt,
		});
	}
}
