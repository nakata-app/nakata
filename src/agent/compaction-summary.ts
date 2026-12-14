// Tier-1 compaction summary formatting, input budgeting, and model-fallback
// execution extracted from src/agent/compaction.ts.

import { smallFastModel } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";
import { awaitWithSignal } from "../utils/abortable.ts";
import {
	estimateTokens,
	messageTokens,
	sanitizeToolPairs,
	trimToolOutputs,
} from "./compaction-trim.ts";

const DEFAULT_COMPACT_INPUT_BUDGET_TOKENS = 72_000;
const DEFAULT_COMPACT_OLD_TOOL_CHARS = 2_000;
const DEFAULT_COMPACT_TIMEOUT_MS = 60_000;

const MODEL_SPECIFIC_ERROR_RE =
	/\b429\b|too many requests|rate.?limit|overloaded|overload\b|internal server|server error|\b5\d\d\b|invalid request|context window|context.{0,20}exceed|max.?tokens|usage.?limit|quota|retry limit|bad request|\b400\b|\b413\b|\b503\b|\b502\b|\b504\b/i;

const CONTEXT_OVERFLOW_ERROR_RE =
	/context window|context.{0,20}exceed|maximum context length|prompt is too long|payload too large|request too large|\b413\b/i;

/** Strip all <analysis> drafting blocks and unwrap <summary> tags. */
export function formatSummary(raw: string): string {
	let s = raw.replace(/<analysis>[\s\S]*?<\/analysis>/g, "");
	const match = s.match(/<summary>([\s\S]*?)<\/summary>/);
	if (match) {
		const inner = match[1] ?? "";
		s = s.replace(/<summary>[\s\S]*?<\/summary>/, `Summary:\n${inner.trim()}`);
	} else if (s.includes("<summary>")) {
		// Unwrap truncated summary output without leaving a dangling tag.
		s = s.replace(/<summary>/, "Summary:\n");
	}
	s = s.replace(/\n\n+/g, "\n\n");
	return s.trim();
}

export function isModelSpecificError(err: unknown): boolean {
	if (err instanceof Error && err.name === "AbortError") return false;
	return MODEL_SPECIFIC_ERROR_RE.test(err instanceof Error ? err.message : String(err));
}

export function resolveCompactInputBudget(
	resolveThreshold: (opts?: { model?: string; modelWindow?: number }) => number,
	opts?: {
		summaryBudgetTokens?: number;
		model?: string;
		modelWindow?: number;
	},
): number {
	if (
		typeof opts?.summaryBudgetTokens === "number" &&
		Number.isFinite(opts.summaryBudgetTokens) &&
		opts.summaryBudgetTokens >= 1_024
	) {
		return Math.floor(opts.summaryBudgetTokens);
	}
	const envBudget = Number(process.env.SVELKA_COMPACT_INPUT_BUDGET_TOKENS);
	if (Number.isFinite(envBudget) && envBudget >= 1_024) {
		return Math.floor(envBudget);
	}
	const threshold = resolveThreshold({
		model: opts?.model,
		modelWindow: opts?.modelWindow,
	});
	return Math.min(
		DEFAULT_COMPACT_INPUT_BUDGET_TOKENS,
		Math.max(8_000, Math.floor(threshold * 0.8)),
	);
}

export function resolveCompactTimeoutMs(overrideMs?: number): number {
	if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
		return Math.floor(overrideMs);
	}
	const envMs = Number(process.env.SVELKA_COMPACT_TIMEOUT_MS);
	if (Number.isFinite(envMs) && envMs > 0) {
		return Math.floor(envMs);
	}
	return DEFAULT_COMPACT_TIMEOUT_MS;
}

export type FitBudgetFn = (
	messages: ConversationMessage[],
	budgetTokens: number,
) => { messages: ConversationMessage[]; changed: boolean };

export function prepareSummaryInputWith(
	oldMessages: ConversationMessage[],
	summaryRequest: ConversationMessage,
	deps: {
		fitBudget: FitBudgetFn;
		resolveThreshold: (opts?: { model?: string; modelWindow?: number }) => number;
	},
	opts?: {
		summaryBudgetTokens?: number;
		model?: string;
		modelWindow?: number;
		maxOldToolChars?: number;
	},
): ConversationMessage[] {
	const budgetTokens = resolveCompactInputBudget(deps.resolveThreshold, opts);
	const oldToolChars = Math.max(256, opts?.maxOldToolChars ?? DEFAULT_COMPACT_OLD_TOOL_CHARS);
	const stripped: ConversationMessage[] = oldMessages.map((m) => {
		if (m.type === "assistant" && m.thinking) {
			return { ...m, thinking: undefined };
		}
		if (m.type === "user" && m.images?.length) {
			return { ...m, images: undefined };
		}
		return m;
	});
	const trimmedOld = sanitizeToolPairs(trimToolOutputs(stripped, oldToolChars));
	const requestTokens = messageTokens(summaryRequest) + 256;
	const historyBudget = Math.max(1_024, budgetTokens - requestTokens);
	let fittedOld = trimmedOld;
	if (estimateTokens(trimmedOld) > historyBudget) {
		try {
			fittedOld = sanitizeToolPairs(deps.fitBudget(trimmedOld, historyBudget).messages);
		} catch {
			// Pathological single-message fallback: keep the newest messages that fit.
			const kept: ConversationMessage[] = [];
			let acc = 0;
			for (let i = trimmedOld.length - 1; i >= 0; i--) {
				const item = trimmedOld[i]!;
				const cost = messageTokens(item);
				if (kept.length > 0 && acc + cost > historyBudget) break;
				kept.push(item);
				acc += cost;
			}
			fittedOld = sanitizeToolPairs(kept.reverse());
		}
	}
	return [...fittedOld, summaryRequest];
}

export async function summarizeWithModelFallbackUsing(
	provider: LLMProvider,
	model: string,
	systemPrompt: string,
	messages: ConversationMessage[],
	maxTokens: number,
	prepareInput: (
		history: ConversationMessage[],
		tail: ConversationMessage,
		opts: { summaryBudgetTokens: number },
	) => ConversationMessage[],
	signal?: AbortSignal,
	opts?: { timeoutMs?: number },
): Promise<string> {
	const override = smallFastModel(model);
	const candidates = override && override !== model ? [model, override, model] : [model, model];
	const timeoutMs = resolveCompactTimeoutMs(opts?.timeoutMs);
	let currentMessages = messages;
	let lastErr: unknown;
	for (let i = 0; i < candidates.length; i++) {
		signal?.throwIfAborted();
		const attemptController = new AbortController();
		let timedOut = false;
		const onCallerAbort = () => {
			attemptController.abort(signal?.reason);
		};
		if (signal) {
			if (signal.aborted) {
				attemptController.abort(signal.reason);
			} else {
				signal.addEventListener("abort", onCallerAbort, { once: true });
			}
		}
		const timer = setTimeout(() => {
			timedOut = true;
			attemptController.abort(
				new Error(`Compaction summary timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`),
			);
		}, timeoutMs);
		timer.unref?.();
		try {
			return await awaitWithSignal(
				() =>
					provider.completeSync({
						// Preserve exact caller signal identity contract checked by
						// compaction-cancellation.test.ts when a caller signal is provided.
						signal: signal ?? attemptController.signal,
						model: candidates[i],
						systemPrompt,
						messages: currentMessages,
						tools: [],
						maxTokens,
					}),
				attemptController.signal,
			);
		} catch (err) {
			signal?.throwIfAborted();
			if (timedOut) {
				const timeoutErr = new Error(
					`Compaction summary timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`,
				);
				lastErr = timeoutErr;
				if (i < candidates.length - 1 && candidates[i + 1] !== candidates[i]) continue;
				throw timeoutErr;
			}
			lastErr = err;
			const errMsg = err instanceof Error ? err.message : String(err);
			if (
				i < candidates.length - 1 &&
				CONTEXT_OVERFLOW_ERROR_RE.test(errMsg) &&
				currentMessages.length > 1
			) {
				const tail = currentMessages[currentMessages.length - 1]!;
				const history = currentMessages.slice(0, -1);
				const nextBudget = Math.max(2_048, Math.floor(estimateTokens(history) * 0.5));
				currentMessages = prepareInput(history, tail, { summaryBudgetTokens: nextBudget });
				continue;
			}
			if (i < candidates.length - 1 && isModelSpecificError(err)) continue;
			throw err;
		} finally {
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onCallerAbort);
		}
	}
	throw lastErr;
}
