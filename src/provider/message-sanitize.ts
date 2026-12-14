import type { CompletionRequest, ImageContent, ToolCall } from "../types/core.ts";

type Msg = CompletionRequest["messages"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validToolCall(value: unknown): value is ToolCall {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") return false;
	if (!value.id || !value.name || !isRecord(value.input)) return false;
	if (value.thoughtSignature !== undefined && typeof value.thoughtSignature !== "string") return false;
	if (value.runtimeModel !== undefined && typeof value.runtimeModel !== "string") return false;
	if (value.runtimeProvider !== undefined && typeof value.runtimeProvider !== "string") return false;
	return true;
}

function normalizedToolCalls(value: unknown): { calls: ToolCall[]; valid: boolean } {
	if (value === undefined) return { calls: [], valid: true };
	if (!Array.isArray(value)) return { calls: [], valid: false };
	const seen = new Set<string>();
	const calls: ToolCall[] = [];
	for (const item of value) {
		if (!validToolCall(item) || seen.has(item.id)) continue;
		seen.add(item.id);
		calls.push(item);
	}
	return { calls, valid: calls.length === value.length };
}

function validImage(value: unknown): value is ImageContent {
	return isRecord(value) && typeof value.mediaType === "string" && Boolean(value.mediaType)
		&& typeof value.data === "string" && Boolean(value.data);
}

/**
 * Stored history is local data, but it can still be partially written, manually
 * edited, or produced by an older buggy build. Normalize the minimum provider-
 * neutral message shape before pairing logic so one malformed JSONL/SQLite row
 * cannot permanently wedge every later replay. Unknown message kinds and records
 * without string content are dropped; optional rich fields fail closed by being
 * stripped or filtered. Duplicate tool-call ids are collapsed to the first valid
 * occurrence because provider protocols require call ids to be unique within an
 * assistant turn. Valid current records pass through unchanged.
 */
function normalizeRuntimeMessage(value: unknown): Msg | undefined {
	if (!isRecord(value) || typeof value.type !== "string" || typeof value.content !== "string") return undefined;

	if (value.type === "system") return value as unknown as Msg;
	if (value.type === "user") {
		if (value.images === undefined) return value as unknown as Msg;
		const images = Array.isArray(value.images) ? value.images.filter(validImage) : [];
		if (Array.isArray(value.images) && images.length === value.images.length) return value as unknown as Msg;
		return { ...(value as object), type: "user", content: value.content, images: images.length ? images : undefined } as Msg;
	}
	if (value.type === "assistant") {
		const normalizedCalls = normalizedToolCalls(value.toolCalls);
		const thinkingValid = value.thinking === undefined || typeof value.thinking === "string";
		if (normalizedCalls.valid && thinkingValid) return value as unknown as Msg;
		return {
			...(value as object),
			type: "assistant",
			content: value.content,
			toolCalls: normalizedCalls.calls.length ? normalizedCalls.calls : undefined,
			thinking: typeof value.thinking === "string" ? value.thinking : undefined,
		} as Msg;
	}
	if (value.type === "tool_result") {
		if (typeof value.toolCallId !== "string" || !value.toolCallId || typeof value.toolName !== "string" || !value.toolName) return undefined;
		const images = value.images === undefined ? undefined : Array.isArray(value.images) ? value.images.filter(validImage) : [];
		const imagesValid = value.images === undefined || (Array.isArray(value.images) && images?.length === value.images.length);
		if (imagesValid && (value.isError === undefined || typeof value.isError === "boolean")) return value as unknown as Msg;
		return {
			...(value as object),
			type: "tool_result",
			content: value.content,
			toolCallId: value.toolCallId,
			toolName: value.toolName,
			isError: typeof value.isError === "boolean" ? value.isError : undefined,
			images: images?.length ? images : undefined,
		} as Msg;
	}
	return undefined;
}

/**
 * Make tool-call pairing valid before sending to ANY provider. A crash mid-tool or an
 * out-of-order persist can corrupt the stored history two ways, each of which makes
 * the provider reject the WHOLE request (every later turn replays the bad history, so
 * the session gets permanently stuck on a 400):
 *   1. orphan tool_result  -> a tool_result whose call has no preceding assistant
 *      toolCalls. OpenAI wire error: "Messages with role 'tool' must be a response to
 *      a preceding message with 'tool_calls'." (Anthropic rejects the same shape.)
 *   2. dangling toolCall    -> an assistant toolCall that never gets a tool_result
 *      (the process died after issuing the call). The matching tool message is then
 *      missing, which the same APIs also reject.
 * This drops orphan tool_results and strips dangling toolCalls so the sequence is
 * always sendable. Pure: returns a new array, never mutates the input. Lives here
 * (not in a provider) so both the OpenAI and Anthropic paths share one implementation.
 */
export function sanitizeToolPairing(
	messages: CompletionRequest["messages"],
): CompletionRequest["messages"] {
	const normalized = (messages as unknown[]).flatMap((message): Msg[] => {
		const clean = normalizeRuntimeMessage(message);
		return clean ? [clean] : [];
	});
	// Pass 1: keep only tool_results that answer a toolCall from the immediately
	// preceding assistant turn; record which toolCall ids actually got answered.
	const answered = new Set<string>();
	const kept: Msg[] = [];
	let pending = new Set<string>();
	for (const m of normalized) {
		if (m.type === "assistant") {
			pending = new Set((m.toolCalls ?? []).map((tc) => tc.id));
			kept.push(m);
		} else if (m.type === "tool_result") {
			if (pending.has(m.toolCallId)) {
				pending.delete(m.toolCallId);
				answered.add(m.toolCallId);
				kept.push(m);
			}
			// else: orphan tool_result -> drop it
		} else {
			// user/system: a tool_result cannot answer across this boundary.
			pending = new Set();
			kept.push(m);
		}
	}
	// Pass 2: strip toolCalls that never got answered. An assistant left with no live
	// toolCalls and no text is pure noise after stripping, so drop it entirely.
	return kept.flatMap((m): Msg[] => {
		if (m.type !== "assistant") return [m];
		if (!m.toolCalls || m.toolCalls.length === 0) return m.content ? [m] : [];
		const live = m.toolCalls.filter((tc) => answered.has(tc.id));
		if (live.length === m.toolCalls.length) return [m];
		if (live.length > 0) return [{ ...m, toolCalls: live }];
		return m.content ? [{ ...m, toolCalls: undefined }] : [];
	});
}
