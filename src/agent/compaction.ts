// Two-tier context compaction for the Svelka agent loop.
// Tier-1 summary path + tool-result trimming.
//
// Tier 1, Summary (model call):
//   Take the OLDER messages (all but the last `keepRecent`, default 6),
//   summarise them into a single system message via provider.completeSync().
//   Result: [ {type:'system', content:'[Earlier conversation summary]\n' + summary},
//             ...recentMessages (Tier-2 trimmed) ]
//
// Tier 2, Trim (no model call):
//   Walk every message and truncate large tool_result content,
//   keeping a head+tail excerpt with a '…[truncated N chars]…' marker.
//   Applied to the RECENT slice kept after Tier 1.
//
// Both tiers are independently usable:
//   - compact() runs both.
//   - trimToolOutputs() is Tier 2 alone.
//
// Token estimation is the fallback before provider usage exists. Once a turn
// reports real input tokens, callers pass that count into shouldCompact() so the
// gate follows the actual context size instead of the char estimate.

import { createTaskRuleArchive, recentUserTurns, type TaskConstraintRule } from "./task-intent.ts";
export { recentUserTurns } from "./task-intent.ts";
import { resolveNakataGoModelWindow } from "../auth/oauth.ts";
import { readStoredGatewayBaseUrl } from "../auth/store.ts";
import { matchCustomProvider } from "../provider/custom-providers.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";
import {
	formatSummary,
	prepareSummaryInputWith,
	summarizeWithModelFallbackUsing,
} from "./compaction-summary.ts";
import {
	CHARS_PER_TOKEN,
	estimateTokens,
	messageTokens,
	sanitizeToolPairs,
	trimToolOutputs,
	truncateWithDiagnostics,
} from "./compaction-trim.ts";
import { learnedContextWindow, SUMMARIZE_AT_WINDOW_FRACTION } from "./context-window.ts";
import {
	extractWorkStateUpdate,
	renderWorkStateCompact,
	stripWorkStateBlock,
	type WorkState,
	workStatePromptBlock,
} from "./workstate.ts";

export {
	compactObservationDilation,
	type DependencyRetainWindow,
	estimateTokens,
	messageTokens,
	OBSERVATION_DILATION_THRESHOLD_TOKENS,
	observationTokens,
	parseToolResultTrimMode,
	type RetainWindow,
	sanitizeToolPairs,
	type ToolResultTrimMode,
	toolCallsJsonLength,
	trimAgedToolResults,
	trimAgedToolResultsDependencyAware,
	trimToolOutputs,
} from "./compaction-trim.ts";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface CompactOptions {
	signal?: AbortSignal;
	/** Trusted local PreCompact hook guidance; bounded at the model boundary. */
	customInstructions?: string;
	/**
	 * Fire Tier-1 compaction when the known real context-token count, or the
	 * fallback estimate, exceeds this value. Default: 80 000.
	 */
	thresholdTokens?: number;
	/**
	 * Number of most-recent messages to keep verbatim (after Tier-2 trim).
	 * Default: 6.  Always at least 1.
	 */
	keepRecent?: number;
	/**
	 * Maximum chars per tool_result to retain before adding a truncation marker
	 * (Tier-2).  Default: 2000.
	 */
	maxToolOutputChars?: number;
	/**
	 * Whether to preserve the very first user message intact (it often carries
	 * the primary task).  Default: true.
	 */
	preserveFirstUserMessage?: boolean;
	/**
	 * Persisted project work state. When set, the summariser receives it as a
	 * starting point and is asked to emit a refreshed copy; the conversation
	 * stays authoritative.
	 */
	workState?: WorkState;
	/**
	 * Receives the refreshed work state when the summary contains a valid
	 * block. Persistence is the caller's job (best-effort, never fatal).
	 */
	onWorkStateUpdate?: (update: WorkState) => void;
	/** Max input tokens allowed for the Tier-1 summarizer call (default: adaptive <= 72k). */
	summaryBudgetTokens?: number;
	/** Persistent session/archived Cyrene task constraints to preserve verbatim across compaction. */
	taskRules?: TaskConstraintRule;
	/** Optional request timeout override (ms) for summarizer calls. */
	timeoutMs?: number;
}

export const DEFAULT_THRESHOLD_TOKENS = 110_000;
const DEFAULT_KEEP_RECENT = 6;
const DEFAULT_MAX_TOOL_CHARS = 60_000;
const COMPACT_MAX_OUTPUT_TOKENS = 4_096;

function messageBudgetCost(m: ConversationMessage): number {
	return messageTokens(m) + 16 + (m.type === "user" ? (m.images?.length ?? 0) * 4096 : 0);
}

/** Fast O(n) check matching `fitContextBudget`'s exact early-return condition (`originalTotal <= budgetTokens`). */
export function contextBudgetFits(messages: readonly ConversationMessage[], budgetTokens: number): boolean {
	let total = 0;
	for (let i = 0; i < messages.length; i++) {
		total += messageBudgetCost(messages[i]!);
		if (total > budgetTokens) return false;
	}
	return total <= budgetTokens;
}

/** Bound one request without another model call. Keep instructions and the
 * newest assistant/tool group; older groups are evicted only as whole units.
 * This changes the provider working set, never the persisted transcript. */
export function fitContextBudget(
	messages: ConversationMessage[],
	budgetTokens: number,
): { messages: ConversationMessage[]; changed: boolean } {
	// Cache exact per-message costs including the original per-message rounding.
	// Only changed payloads will trigger a new toolCalls serialization.
	const messageCost = messageBudgetCost;
	const originalCosts = messages.map(messageCost);
	const originalTotal = originalCosts.reduce((sum, cost) => sum + cost, 0);
	if (originalTotal <= budgetTokens) return { messages, changed: false };
	// The latest assistant/tool group holds the fresh retrieval evidence the
	// coding agent executes from. Trim older blobs first; the latest group stays
	// verbatim through the fair-share pass and the aggressive shrink steps below
	// only touch it as a last resort with generous floors (never 32 chars).
	const latestStart = (() => {
		const idx = messages.findLastIndex((m) => m.type === "assistant");
		return idx < 0 ? messages.length : idx;
	})();
	// Recent tool blobs are not exempt from the global budget. Start with a
	// fair share, retaining a head/tail excerpt and explicit truncation marker.
	// The latest group is excluded here; it is protected below.
	let resultCount = 0;
	let nonResultCost = 0;
	for (let i = 0; i < messages.length; i++) {
		if (messages[i]!.type === "tool_result") resultCount++;
		else nonResultCost += originalCosts[i]!;
	}
	const perResultRaw = Math.max(256, Math.floor((budgetTokens - nonResultCost - resultCount * 16) * CHARS_PER_TOKEN / Math.max(1, resultCount)));
	// Quantize the per-blob cap to powers of two: the fair share drifts by a few
	// chars on every turn, and re-truncating already-sent blobs at a new length
	// rewrites the prompt prefix, which invalidates the provider prompt cache on
	// every single turn. Bucketing keeps earlier blobs byte-identical until the
	// share crosses a doubling boundary.
	const perResult = resultCount && perResultRaw > 256
		? 2 ** Math.floor(Math.log2(perResultRaw))
		: perResultRaw;
	let bounded = messages.slice();
	for (let i = 0; i < latestStart; i++) {
		const m = bounded[i]!;
		if (m.type === "tool_result" && m.content.length > perResult) {
			bounded[i] = { ...m, content: truncateWithDiagnostics(m.content, perResult) };
		}
	}
	const marker: ConversationMessage = { type: "system", content: "[Context budget: older assistant/tool history omitted; full results remain in the session transcript. Re-read specific files if needed.]" };
	// The latest group may hold required retained reasoning/tool arguments.
	// Never splice that group. Its payloads shrink only as a last resort below
	// with generous floors, preserving tool_call/tool_result pairing.
	let costs = bounded.map((m, i) => m === messages[i] ? originalCosts[i]! : messageCost(m));
	let total = costs.reduce((sum, cost) => sum + cost, 0);
	const last = bounded.findLastIndex(m => m.type === "assistant");
	const removed = new Set<number>();
	const markerCost = messageCost(marker);
	// Hysteresis: cut to 65% of the budget instead of shaving down to exactly
	// 100%, and quantize the required eviction into plateaus of the full 35%
	// hysteresis band. Quantizing the evicted prefix (rather than clamping the
	// remaining tail to a fixed targetTokens) ensures that even when callers
	// reload the full un-evicted transcript from disk on every user turn, the
	// exact same front groups are evicted across the entire 35% hysteresis band
	// without shifting messages[1] on every turn.
	const targetTokens = Math.max(1, Math.floor(budgetTokens * 0.65));
	const hysteresisBand = Math.max(1, budgetTokens - targetTokens);
	const overshoot = Math.max(0, total - budgetTokens);
	const requiredEviction = total > budgetTokens
		? (Math.floor(overshoot / hysteresisBand) + 1) * hysteresisBand
		: Math.max(0, total - targetTokens);
	let evicted = 0;
	const protectedTurns = recentUserTurns(bounded, Math.min(3200, Math.floor(budgetTokens / 4)));
	const firstAssistant = bounded.findIndex(m => m.type === "assistant");
	const groups: Array<[number, number]> = [];
	for (let cur = firstAssistant; cur >= 0 && cur < last; ) {
		let end = cur + 1;
		while (bounded[end]?.type === "tool_result") end++;
		// The leading user block carries the task and the rules; it is never
		// evicted, so a group may only reclaim the user turn that introduced it
		// past that block.
		const start = cur > firstAssistant && bounded[cur - 1]?.type === "user" &&
			!protectedTurns.has(bounded[cur - 1]!) ? cur - 1 : cur;
		groups.push([start, end]);
		let next = end;
		while (next < last && bounded[next]?.type !== "assistant") next++;
		cur = next;
	}
	for (const [start, end] of groups) {
		if (evicted - (removed.size ? markerCost : 0) >= requiredEviction) break;
		for (let k = start; k < end; k++) {
			removed.add(k);
			total -= costs[k]!;
			evicted += costs[k]!;
		}
	}
	if (removed.size) {
		const next: ConversationMessage[] = [marker];
		const nextCosts: number[] = [markerCost];
		for (let i = 0; i < bounded.length; i++) {
			const m = bounded[i]!;
			if (removed.has(i) || m.content === marker.content) continue;
			next.push(m);
			nextCosts.push(costs[i]!);
		}
		bounded = next;
		costs = nextCosts;
		total = costs.reduce((sum, cost) => sum + cost, 0);
	}
	if (removed.size && total <= targetTokens) return { messages: bounded, changed: true };
	// Reaching the hysteresis target can be impossible when the retained tail is
	// itself large; stop here rather than rewriting message contents, which would
	// break the cache prefix for no budget gain.
	if (removed.size && total <= budgetTokens) return { messages: bounded, changed: true };
	// Graceful degradation for an oversized latest group: truncate working-set
	// copies (never the persisted transcript) instead of throwing. Each step
	// preserves tool_call/tool_result pairing, only shrinking payloads.
	// Throw only for pathological budgets where nothing can fit.
	if (!Number.isFinite(budgetTokens) || budgetTokens < 512) {
		throw new Error("context budget exceeded by instructions or the latest tool group; reduce input/tool arguments or increase SVELKA_CONTEXT_WINDOW_TOKENS");
	}
	const truncateMiddle = (content: string, maxChars: number): string =>
		truncateWithDiagnostics(content, maxChars, true);
	const truncateInputStrings = (value: unknown, maxStr: number): unknown => {
		if (typeof value === "string") return truncateMiddle(value, maxStr);
		if (Array.isArray(value)) return value.map((v) => truncateInputStrings(v, maxStr));
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = truncateInputStrings(v, maxStr);
			return out;
		}
		return value;
	};
	// 1. Only answered turns can lose their images under budget pressure.
	// Only message payloads change from here on; the last assistant index is
	// invariant. Incremental cost updates avoid rescoring untouched toolCalls.
	const lastRetainedAssistant = bounded.findLastIndex((m) => m.type === "assistant");
	const update = (mapper: (m: ConversationMessage, index: number) => ConversationMessage): void => {
		let nextArr: ConversationMessage[] | undefined;
		for (let i = 0; i < bounded.length; i++) {
			const m = bounded[i]!;
			const next = mapper(m, i);
			if (next !== m) {
				nextArr ??= bounded.slice();
				nextArr[i] = next;
				const cost = messageCost(next);
				total += cost - costs[i]!;
				costs[i] = cost;
			}
		}
		if (nextArr) bounded = nextArr;
	};
	// Under pressure, discard stale generated context before cutting the
	// user's actual request. Never remove the active turn's instructions.
	const latestUser = bounded.findLastIndex(m => m.type === "user");
	update((m, i) => {
		if (total <= budgetTokens || m.type !== "user" || i === latestUser) return m;
		const at = m.content.indexOf("\n\n[dynamic task context]\n# Current date\n");
		if (at <= 0) return m;
		const next = { ...m, content: m.content.slice(0, at) };
		if (protectedTurns.has(m)) protectedTurns.add(next);
		return next;
	});
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	update((m, i) => {
		if (m.type === "user" && m.images?.length && i < lastRetainedAssistant) { return { ...m, images: undefined }; }
		return m;
	});
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	// 2. Shrink older tool_result blobs harder than the initial fair share.
	// The latest group's evidence keeps a generous floor so retrieval survives.
	for (const limit of [128, 64, 32]) {
		if (total <= budgetTokens) break;
		const li = lastRetainedAssistant;
		update((m, i) => m.type === "tool_result" && i < li && m.content.length > limit
			? { ...m, content: truncateMiddle(m.content, limit) }
			: m);
	}
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	for (const limit of [8000, 4000, 2000]) {
		if (total <= budgetTokens) break;
		const li = lastRetainedAssistant;
		update((m, i) => m.type === "tool_result" && i >= li && m.content.length > limit
			? { ...m, content: truncateMiddle(m.content, limit) }
			: m);
	}
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	// 3. Drop retained reasoning, older turns first; latest thinking last.
	update((m, i) => m.type === "assistant" && m.thinking && i < lastRetainedAssistant ? { ...m, thinking: undefined } : m);
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	update((m) => m.type === "assistant" && m.thinking ? { ...m, thinking: undefined } : m);
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	// 4. Shrink oversized tool_call argument strings, preserving schema shape.
	// Older calls first; latest-group args only with generous floors.
	for (const maxStr of [2000, 500, 100]) {
		if (total <= budgetTokens) break;
		const li = lastRetainedAssistant;
		update((m, i) => m.type === "assistant" && m.toolCalls && i < li
			? { ...m, toolCalls: m.toolCalls.map((tc) => ({ ...tc, input: truncateInputStrings(tc.input, maxStr) as Record<string, unknown> })) }
			: m);
	}
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	for (const maxStr of [8000, 2000]) {
		if (total <= budgetTokens) break;
		const li = lastRetainedAssistant;
		update((m, i) => m.type === "assistant" && m.toolCalls && i >= li
			? { ...m, toolCalls: m.toolCalls.map((tc) => ({ ...tc, input: truncateInputStrings(tc.input, maxStr) as Record<string, unknown> })) }
			: m);
	}
	if (total <= budgetTokens) return { messages: bounded, changed: true };
	// 5. Truncate the largest text payloads head/tail until the request fits.
	// Prefer older turns; touch the latest group only when nothing else can fit.
	// Never touch the budget marker itself.
	for (let guard = 0; guard < 8 && total > budgetTokens; guard++) {
		const excessChars = Math.ceil((total - budgetTokens) * CHARS_PER_TOKEN) + 256;
		const li = lastRetainedAssistant;
		let idx = -1;
		let longest = 1000;
		for (let i = 0; i < li; i++) {
			const m = bounded[i]!;
			if (m.content === marker.content || protectedTurns.has(m)) continue;
			if (m.content.length > longest) { longest = m.content.length; idx = i; }
		}
		if (idx < 0) {
			for (let i = 0; i < bounded.length; i++) {
				const m = bounded[i]!;
				if (m.content === marker.content || i === latestUser || protectedTurns.has(m)) continue;
				if (m.content.length > longest) { longest = m.content.length; idx = i; }
			}
		}
		if (idx < 0 && latestUser >= 0 && bounded[latestUser]!.content.length > 2000) idx = latestUser;
		if (idx < 0) break;
		const target = bounded[idx]!;
		const floor = idx >= li ? 2000 : 256;
		const newLen = Math.max(floor, target.content.length - excessChars);
		if (newLen >= target.content.length) break;
		update((m, i) => i === idx ? { ...m, content: truncateMiddle(target.content, newLen) } : m);
	}
	if (total > budgetTokens) {
		throw new Error("context budget exceeded by instructions or the latest tool group; reduce input/tool arguments or increase SVELKA_CONTEXT_WINDOW_TOKENS");
	}
	return { messages: bounded, changed: true, };
}

/**
 * Resolves the effective compaction threshold.
 * If thresholdTokens is explicitly configured, it is honored directly.
 * Otherwise, if a model's window is known (either passed via modelWindow or
 * remembered in learnedContextWindow), it adapts to min(DEFAULT_THRESHOLD_TOKENS, floor(window * SUMMARIZE_AT_WINDOW_FRACTION)).
 * This prevents smaller models (32k, 64k) from overflowing before the default 110k threshold.
 */
export function resolveCompactionThreshold(opts?: {
	thresholdTokens?: number;
	model?: string;
	modelWindow?: number;
}): number {
	if (typeof opts?.thresholdTokens === "number" && opts.thresholdTokens >= 0) {
		return opts.thresholdTokens;
	}
	const window =
		(typeof opts?.modelWindow === "number" && opts.modelWindow > 0 ? opts.modelWindow : undefined) ??
		(opts?.model ? learnedContextWindow(opts.model) : undefined);
	const customThreshold = opts?.model
		? (matchCustomProvider(opts.model)?.config.compactThreshold ??
			resolveNakataGoModelWindow(
				opts.model,
				process.env.SVELKA_GATEWAY_BASE_URL?.trim() || readStoredGatewayBaseUrl(),
			)?.compactThreshold)
		: undefined;
	if (typeof customThreshold === "number" && Number.isFinite(customThreshold) && customThreshold > 0) {
		return window && Number.isFinite(window) && window > 0
			? Math.min(customThreshold, Math.floor(window * SUMMARIZE_AT_WINDOW_FRACTION))
			: customThreshold;
	}
	if (window && Number.isFinite(window) && window > 0) {
		return Math.min(DEFAULT_THRESHOLD_TOKENS, Math.floor(window * SUMMARIZE_AT_WINDOW_FRACTION));
	}
	return DEFAULT_THRESHOLD_TOKENS;
}

/**
 * Resolves the recent tool output cap.
 * If maxRecentChars is explicitly specified, it is honored directly.
 * Otherwise, if contextWindowTokens is below 100k (e.g. 32k or 64k models),
 * it adaptively calculates a safe ceiling (max(16_000, floor(window * 1.5)))
 * to prevent context overflow from large reads in recent turns.
 * For larger windows (>= 100k), defaults to undefined (untrimmed recent results).
 */
export function resolveRecentToolOutputCap(opts?: {
	maxRecentChars?: number;
	contextWindowTokens?: number;
}): number | undefined {
	if (typeof opts?.maxRecentChars === "number" && opts.maxRecentChars > 0) {
		return opts.maxRecentChars;
	}
	if (
		typeof opts?.contextWindowTokens === "number" &&
		Number.isFinite(opts.contextWindowTokens) &&
		opts.contextWindowTokens > 0 &&
		opts.contextWindowTokens < 100_000
	) {
		return Math.max(16_000, Math.floor(opts.contextWindowTokens * 1.5));
	}
	return undefined;
}

/**
 * Returns true when the message list is large enough to warrant Tier-1
 * summary compaction.  The caller controls the threshold so that callers
 * with different model window sizes can tune independently.
 *
 * When `actualTokens` is supplied (the provider's REAL input-token count from the
 * previous turn's usage), it is used instead of the char-based estimate. The
 * estimate runs at ~2.5 chars/token while real English code/prose is closer to
 * ~3.5, so the estimate over-counts and would compact too early, discarding
 * history before the context window is actually under pressure. The real count
 * is exact; the estimate is the pre-first-turn fallback.
 */
export function shouldCompact(
	messages: ConversationMessage[],
	opts?: Pick<CompactOptions, "thresholdTokens"> & {
		actualTokens?: number;
		model?: string;
		modelWindow?: number;
	},
): boolean {
	const threshold = resolveCompactionThreshold(opts);
	const tokens =
		typeof opts?.actualTokens === "number" && opts.actualTokens > 0
			? opts.actualTokens
			: estimateTokens(messages);
	return tokens > threshold;
}

// ---------------------------------------------------------------------------
// Tier 1 summary prompt
// ---------------------------------------------------------------------------

const SUMMARIZER_SYSTEM_PROMPT =
	"You are a helpful AI assistant tasked with summarizing conversations.";

const COMPACT_PROMPT = `Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.
This summary should be thorough in capturing technical details, code patterns, and architectural decisions that would be essential for continuing development work without losing context.

Your summary should include the following sections:

1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail
2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.
3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created.
4. Problem Solving: Document problems solved and any ongoing troubleshooting efforts.
5. Pending Tasks: Outline any pending tasks that you have explicitly been asked to work on.
6. Current Work: Describe in detail precisely what was being worked on immediately before this summary request.
7. Next Step: List the next step directly in line with the most recent work.

Structure your output as:
<analysis>
[Your analysis of the conversation]
</analysis>

<summary>
[Your detailed summary following the sections above]
</summary>

CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Your entire response must be plain text.`;

export function prepareSummaryInput(
	oldMessages: ConversationMessage[],
	summaryRequest: ConversationMessage,
	opts?: {
		summaryBudgetTokens?: number;
		model?: string;
		modelWindow?: number;
		maxOldToolChars?: number;
	},
): ConversationMessage[] {
	return prepareSummaryInputWith(
		oldMessages,
		summaryRequest,
		{ fitBudget: fitContextBudget, resolveThreshold: resolveCompactionThreshold },
		opts,
	);
}

export async function summarizeWithModelFallback(
	provider: LLMProvider,
	model: string,
	systemPrompt: string,
	messages: ConversationMessage[],
	maxTokens: number,
	signal?: AbortSignal,
	opts?: { timeoutMs?: number },
): Promise<string> {
	return summarizeWithModelFallbackUsing(
		provider,
		model,
		systemPrompt,
		messages,
		maxTokens,
		prepareSummaryInput,
		signal,
		opts,
	);
}

// ---------------------------------------------------------------------------
// compact(), main entry point (Tier 1 + Tier 2)
// ---------------------------------------------------------------------------

/**
 * Two-tier compaction:
 *
 * 1. Split messages into OLD (all but the last `keepRecent`) and RECENT.
 * 2. Apply Tier-2 trimming to RECENT (trimToolOutputs).
 * 3. Summarise OLD via a single provider.completeSync() call (Tier-1).
 * 4. Return  [ system-summary-message, ...trimmedRecent ].
 *
 * If the summary call fails, the function throws, caller should fall back
 * to the trim-only path (trimToolOutputs on the full list).
 *
 * When preserveFirstUserMessage is set (default true), the first user message is
 * kept VERBATIM at the head of the result and excluded from the summariser input,
 * so the original task is never lost to summary drift. The summariser prompt also
 * captures "Primary Request" as a backstop.
 */
export async function compact(
	messages: ConversationMessage[],
	provider: LLMProvider,
	model: string,
	opts?: CompactOptions,
): Promise<ConversationMessage[]> {
	opts?.signal?.throwIfAborted();
	const keepRecent = Math.max(1, opts?.keepRecent ?? DEFAULT_KEEP_RECENT);
	const maxToolChars = opts?.maxToolOutputChars ?? DEFAULT_MAX_TOOL_CHARS;

	if (messages.length === 0) {
		return messages;
	}

	// Need at least keepRecent + 1 messages for there to be anything to summarise.
	if (messages.length <= keepRecent) {
		// Nothing to summarise, only do Tier-2 trimming.
		return trimToolOutputs(messages, maxToolChars);
	}

	const preserveFirst = opts?.preserveFirstUserMessage ?? true;

	let splitAt = messages.length - keepRecent;
	// Never cut through an assistant's tool-call group. If the RECENT slice would
	// begin with a tool_result, its owning assistant (carrying the matching
	// tool_calls) sits in OLD and gets replaced by the summary, orphaning the
	// tool message, which the OpenAI wire rejects (a 'tool' message must follow an
	// assistant with tool_calls; openai.ts maps 1:1 with no guard). Advance the
	// boundary FORWARD past the whole group so the complete group (assistant + all
	// its tool_results) stays in OLD and is summarized as a unit; RECENT then
	// starts on the next turn. Forward (not backward) guarantees an over-budget
	// group is actually compacted instead of pushed wholesale into RECENT.
	while (splitAt < messages.length && messages[splitAt]?.type === "tool_result") {
		splitAt++;
	}
	let oldMessages = messages.slice(0, splitAt);
	const recentMessages = messages.slice(splitAt);

	// Tier-2: trim large tool outputs in the RECENT slice.
	const trimmedRecent = trimToolOutputs(recentMessages, maxToolChars);

	// Hold out the first user message so the original task survives compaction
	// verbatim (a summary can drift or drop detail). It is kept OUT of the
	// summariser input to avoid duplication, then prepended to the result.
	let preserved: ConversationMessage | null = null;
	const firstUserIndex = oldMessages.findIndex(message => message.type === "user");
	if (preserveFirst && firstUserIndex >= 0) {
		preserved = oldMessages[firstUserIndex]!;
		oldMessages = oldMessages.filter((_, index) => index !== firstUserIndex);
	}

	// If holding out the first message left nothing to summarise, skip the model
	// call entirely and return the preserved message + the trimmed recent slice.
	if (oldMessages.length === 0) {
		return preserved ? [preserved, ...trimmedRecent] : trimmedRecent;
	}

	// Tier-1: summarise OLD messages via a single model call.
	// The summariser sees the old slice followed by the compact prompt as the
	// final user turn, same pattern as streamCompactSummary.
	const summaryRequest: ConversationMessage = {
		type: "user",
		content: opts?.workState
			? `${COMPACT_PROMPT}\n\n${workStatePromptBlock(opts.workState)}`
			: COMPACT_PROMPT,
	};
	if (opts?.customInstructions?.trim()) {
		summaryRequest.content += `\n\nAdditional summary guidance:\n${opts.customInstructions.trim().slice(0, 16_000)}`;
	}

	const summaryInput = prepareSummaryInput(oldMessages, summaryRequest, {
		summaryBudgetTokens: opts?.summaryBudgetTokens,
		model,
	});

	let rawSummary: string;
	try {
		rawSummary = await summarizeWithModelFallback(
			provider, model, SUMMARIZER_SYSTEM_PROMPT, summaryInput,
			COMPACT_MAX_OUTPUT_TOKENS, opts?.signal, { timeoutMs: opts?.timeoutMs },
		);
	} catch (err) {
		opts?.signal?.throwIfAborted();
		const reason = err instanceof Error ? err.message : String(err);
		throw new Error(`Compaction summary call failed: ${reason}`);
	}

	opts?.signal?.throwIfAborted();
	if (!rawSummary.trim()) {
		throw new Error(
			"Compaction summary call returned empty text, cannot replace conversation history.",
		);
	}

	const formattedSummary = formatSummary(rawSummary);
	const workStateUpdate = opts?.workState
		? extractWorkStateUpdate(rawSummary, opts.workState)
		: null;
	if (workStateUpdate && opts?.onWorkStateUpdate) {
		try {
			opts.onWorkStateUpdate(workStateUpdate);
		} catch {
			/* best-effort persistence; the compacted summary stays valid */
		}
	}
	const stateBlock = workStateUpdate
		? renderWorkStateCompact(workStateUpdate)
		: "";
	const cleanSummary = opts?.workState
		? stripWorkStateBlock(formattedSummary)
		: formattedSummary;

	/** Pre-archived + full-history Cyrene rules stay intact in the compacted summary. */
	const ruleArchive = createTaskRuleArchive(opts?.taskRules);
	ruleArchive.applyMessages(messages);
	const preservedConstraintBlock = ruleArchive.renderSummaryBlock();
	const summaryMessage: ConversationMessage = {
		type: "system",
		content:
			`[Earlier conversation summary]\n${cleanSummary}` +
			(stateBlock ? `\n\n[Work state, refreshed]\n${stateBlock}` : "") +
			(preservedConstraintBlock ? `\n\n${preservedConstraintBlock}` : ""),
	};

	const keep = recentUserTurns(messages);
	return sanitizeToolPairs([
		...(preserved ? [preserved] : []),
		...oldMessages.filter(m => keep.has(m) && (preserveFirst || m !== messages[firstUserIndex])),
		summaryMessage,
		...trimmedRecent,
	]);
}
