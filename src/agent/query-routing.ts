// Conversation-aware auto model routing for runQuery, unless the user pinned a model.
import { pickCheapestAdequate, estimateTaskProfile, modelsForProvider, type TaskPromptType } from "../cost-router/router.ts";
import { modelCatalog } from "../provider/index.ts";
import type { ConversationMessage } from "../types/core.ts";
import { estimateTokens } from "./compaction.ts";
import { RouteHistory } from "../cost-router/adaptive.ts";
import type { QueryOptions } from "./query.ts";

const STRUCTURED_REQUEST = /\b(?:return\s+only\s+(?:valid\s+|raw\s+)?json|json\s+schema|strict\s+json|valid\s+json\s+(?:object|array)|sadece\s+(?:geçerli\s+)?json|json\s+şema\w*|json\s+olarak\s+döndür)\b/i;
const HEAVY_REQUEST = /\b(?:refactor|migrate|test\s+suite|build-isolation|benchmark|worktree|all\s+files|tüm\s+dosyalar\w*|testleri\s+çalıştır)\b/i;
const CODE_REQUEST = /\b(?:src\/|\.ts\b|\.js\b|\.py\b|\.json\b|function|class|bug|fix|edit|write|patch|compile|typecheck|lint|commit|diff|düzelt|kod|dosya|fonksiyon|hata)\b/i;

function latestUserText(messages: readonly ConversationMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.type === "user") return messages[i].content;
	}
	return "";
}

function containsImages(messages: readonly ConversationMessage[]): boolean {
	return messages.some((message) => "images" in message && Array.isArray(message.images) && message.images.length > 0);
}

function hasToolHistory(messages: readonly ConversationMessage[]): boolean {
	return messages.some((message) =>
		message.type === "tool_result" ||
		(message.type === "assistant" && (message.toolCalls?.length ?? 0) > 0)
	);
}

function hasHeavyToolHistory(messages: readonly ConversationMessage[]): boolean {
	let toolResults = 0;
	let toolCalls = 0;
	for (const message of messages) {
		if (message.type === "tool_result") toolResults++;
		if (message.type === "assistant") toolCalls += message.toolCalls?.length ?? 0;
	}
	return toolResults >= 4 || toolCalls >= 4;
}

function isCodeRequest(text: string): boolean {
	return CODE_REQUEST.test(text) || text.includes("```") || /\b[A-Za-z_$][\w$]*\s*\(/.test(text);
}

/** Classify using the latest user intent plus conversation tool/image evidence. */
export function inferTaskPromptType(messages: readonly ConversationMessage[]): TaskPromptType {
	const latest = latestUserText(messages);
	if (containsImages(messages)) return "vision";
	if (STRUCTURED_REQUEST.test(latest)) return "structured";
	if (hasHeavyToolHistory(messages) || HEAVY_REQUEST.test(latest)) return "tool-heavy";
	if (hasToolHistory(messages) || isCodeRequest(latest)) return "code";
	return "chat";
}

/** A session without user messages is still treated as first turn. */
export function countUserTurns(messages: readonly ConversationMessage[]): number {
	return messages.filter((message) => message.type === "user").length || 1;
}

export function autoRouteModel(opts: QueryOptions, history?: RouteHistory) {
	if (!opts.autoRoute || !opts.session) return;
	// A fallback chain forces each configured model and cannot honor a new slug.
	if (history && "servingModel" in opts.provider) return;
	if (!history && opts.modelPinned) return;

	const promptType = inferTaskPromptType(opts.messages);
	const turn = countUserTurns(opts.messages);
	const profile = estimateTaskProfile(estimateTokens(opts.messages), turn, promptType);

	// Vision is the primary classification, but images do not remove concurrent
	// structured-output or tool-execution requirements from the same request.
	if (profile.hasVision) {
		const latest = latestUserText(opts.messages);
		profile.needsStructured = STRUCTURED_REQUEST.test(latest);
		profile.heavyTools = hasToolHistory(opts.messages) ||
			hasHeavyToolHistory(opts.messages) ||
			HEAVY_REQUEST.test(latest) ||
			isCodeRequest(latest);
	}

	const available = modelsForProvider(
		modelCatalog().filter((model) => model !== opts.model),
		opts.provider.type,
	);
	if (history) {
		const provider = opts.provider.type;
		if (!opts.modelPinned) opts.model = history.choose(provider, promptType, profile, opts.model, available);
		const model = opts.model;
		const start = performance.now();
		return (result: "verified" | "failed" | "error") => {
			history.record({ at: Date.now(), provider, task: promptType, model, ms: performance.now() - start, result });
		};
	}
	const chosen = pickCheapestAdequate(profile, [opts.model, ...available]);
	if (chosen && chosen.model !== opts.model) opts.model = chosen.model;
}
