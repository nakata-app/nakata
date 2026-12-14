interface TextPart {
	type?: unknown;
	text?: unknown;
}

function collectParts(parts: unknown, expectedType: string): string {
	if (!Array.isArray(parts)) return "";
	const text: string[] = [];
	for (const part of parts) {
		if (part === null || typeof part !== "object") continue;
		const candidate = part as TextPart;
		if (candidate.type !== expectedType || typeof candidate.text !== "string") continue;
		text.push(candidate.text);
	}
	return text.join("");
}

export interface ResponsesReasoningItem {
	summary?: unknown;
	content?: unknown;
}

/** Read only user-facing Responses reasoning, preferring the summary channel. */
export function responsesReasoningText(item: ResponsesReasoningItem): string {
	return (
		collectParts(item.summary, "summary_text") ||
		collectParts(item.content, "reasoning_text")
	);
}
