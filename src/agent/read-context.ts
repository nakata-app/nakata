import type { ConversationMessage } from "../types/core.ts";

// Project only the outgoing context. Never cache filesystem state or skip Read:
// fresh permissions, read-before-edit state and the session transcript still matter.
export function projectRepeatedReads(messages: ConversationMessage[]): ConversationMessage[] {
	if (process.env.NAKATA_DEDUP_READS === "0") return messages;
	const calls = new Map<string, string>();
	const anchors = new Map<string, { id: string; content: string }>();
	let projected: ConversationMessage[] | undefined;
	for (const [index, message] of messages.entries()) {
		if (message.type === "assistant") {
			calls.clear();
			for (const call of message.toolCalls ?? []) {
				if (call.name === "Read" && typeof call.input?.file_path === "string" &&
					/^[a-zA-Z0-9_.:-]{1,160}$/.test(call.id)) {
					calls.set(call.id, JSON.stringify(call.input));
				}
			}
			continue;
		}
		if (message.type !== "tool_result" || message.toolName !== "Read") continue;
		const key = calls.get(message.toolCallId);
		calls.delete(message.toolCallId);
		if (!key) continue;
		if (message.isError || message.images?.length || message.content.length < 1024 ||
			message.content.includes("…[truncated ") || message.content.includes("…[context budget:")) {
			anchors.delete(key);
			continue;
		}
		const anchor = anchors.get(key);
		if (!anchor || anchor.content !== message.content || anchor.id === message.toolCallId) {
			anchors.set(key, { id: message.toolCallId, content: message.content });
			continue;
		}
		projected ??= messages.slice();
		projected[index] = {
			...message,
			content: `[Read returned exactly the same text as earlier Read ${anchor.id} with the same arguments. Use that result.]`,
		};
	}
	return projected ?? messages;
}
