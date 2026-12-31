// Working-set preparation, context budget fitting, and RunAgent limit resolution
// extracted from src/agent/engine.ts.

import { DEFAULT_MAX_TURNS } from "../constants/common.ts";
import {
	latestRevision,
	projectRevision,
	projectRevisionsPrefixStable,
	revisionTokens,
} from "./task-intent.ts";
import { projectRepeatedReads } from "./read-context.ts";
import { notifyCompaction } from "../provider/cache-guard.ts";
import { resolveNakataGoModelWindow } from "../auth/oauth.ts";
import { readStoredGatewayBaseUrl } from "../auth/store.ts";
import { matchCustomProvider } from "../provider/custom-providers.ts";
import type { ConversationMessage, ToolDefinition } from "../types/core.ts";
import {
	contextBudgetFits,
	fitContextBudget,
	parseToolResultTrimMode,
	resolveCompactionThreshold,
	resolveRecentToolOutputCap,
	toolCallsJsonLength,
	trimAgedToolResults,
	trimAgedToolResultsDependencyAware,
} from "./compaction.ts";
import { learnedContextWindow } from "./context-window.ts";
import type { RunAgentOptions } from "./engine.ts";
import type { ToolOperationManager } from "./operation-runtime.ts";
import type { TurnGuardState } from "./turn-guard.ts";

export const POST_TOOL_RECOVERY_PROMPT =
	"Recovery pass after a provider transport failure. The preceding tool results are already authoritative and may include mutations. " +
	"Do not repeat or replay any prior tool call. Reconcile from the existing tool results. " +
	"If the requested work is complete, give the final user-facing answer. If more action is genuinely required, explicitly say 'I will continue' so the next pass can restore tools. " +
	"Do not claim unverified completion.";

export interface ResolvedEngineLimits {
	initialMaxTurns: number;
	isAdaptiveTurnsEnabled: boolean;
	adaptiveTurnsCap: number;
	maxRunInputTokens: number;
}

export function resolveEngineRunLimits(opts: RunAgentOptions): ResolvedEngineLimits {
	const initialMaxTurns = Math.max(
		1,
		Number.isFinite(opts.maxTurns)
			? opts.maxTurns!
			: Number(process.env.NAKATA_MAX_TURNS ?? process.env.SVELKA_MAX_TURNS) || DEFAULT_MAX_TURNS,
	);
	const isAdaptiveTurnsEnabled =
		opts.adaptiveTurns ??
		(process.env.NAKATA_ADAPTIVE_TURNS === "1" || process.env.SVELKA_ADAPTIVE_TURNS === "1");
	const parsedAdaptiveCap = Number(
		process.env.NAKATA_ADAPTIVE_TURNS_CAP ?? process.env.SVELKA_ADAPTIVE_TURNS_CAP,
	);
	const adaptiveTurnsCap =
		opts.adaptiveMaxTurns ??
		(Number.isFinite(parsedAdaptiveCap) && parsedAdaptiveCap > 0
			? parsedAdaptiveCap
			: Number.isFinite(initialMaxTurns)
				? initialMaxTurns + Math.min(25, Math.max(5, Math.floor(initialMaxTurns * 0.5)))
				: initialMaxTurns);
	const rawInputBudget = process.env.SVELKA_MAX_RUN_INPUT_TOKENS;
	const parsedInputBudget =
		rawInputBudget === undefined || rawInputBudget === "" ? Infinity : Number(rawInputBudget);
	const maxRunInputTokens =
		Number.isFinite(parsedInputBudget) && parsedInputBudget > 0 ? parsedInputBudget : Infinity;

	return {
		initialMaxTurns,
		isAdaptiveTurnsEnabled,
		adaptiveTurnsCap,
		maxRunInputTokens,
	};
}

/** Measure raw character weight across conversation messages for delta calibration. */
export function messageListChars(messages: readonly ConversationMessage[]): number {
	let chars = 0;
	for (const m of messages) {
		chars += m.content.length;
		if (m.type === "assistant") {
			if (m.thinking) chars += m.thinking.length;
			if (m.toolCalls) chars += toolCallsJsonLength(m.toolCalls);
		}
	}
	return chars;
}

export async function prepareProviderWorkingSet(deps: {
	opts: RunAgentOptions;
	messages: ConversationMessage[];
	guard: TurnGuardState;
	operationManager: ToolOperationManager;
	deferredSteering: ConversationMessage[] | undefined;
	deferredSystems: ConversationMessage[] | undefined;
	lastInput: number;
	lastMeasuredChars?: number;
	inputBudgetFinalizing: boolean;
	wallClockFinalizing: boolean;
	turnBudgetFinalizing?: boolean;
	reconcileOnlyNextAttempt: boolean;
	contextOverflowScale: number;
	workingSetSummaryPending: boolean;
	workingSetSummaryDisabled: boolean;
}): Promise<{
	messages: ConversationMessage[];
	toolsForTurn: ToolDefinition[];
	suppressTools: boolean;
	toolChoiceForTurn: "auto" | "required" | "none" | undefined;
	providerMessages: ConversationMessage[];
	workingSetSummaryPending: boolean;
	workingSetSummaryDisabled: boolean;
}> {
	const {
		opts,
		guard,
		operationManager,
		deferredSteering,
		deferredSystems,
		lastInput,
		inputBudgetFinalizing,
		wallClockFinalizing,
		turnBudgetFinalizing = false,
		reconcileOnlyNextAttempt,
		contextOverflowScale,
	} = deps;
	let messages = deps.messages;
	let workingSetSummaryPending = deps.workingSetSummaryPending;
	let workingSetSummaryDisabled = deps.workingSetSummaryDisabled;

	const prefixStable =
		process.env.NAKATA_PREFIX_STABLE_TOOLS === "1" ||
		process.env.SVELKA_PREFIX_STABLE_TOOLS === "1" ||
		Boolean(opts.prefixStableTools);

	const suppressTools = Boolean(
		inputBudgetFinalizing ||
			wallClockFinalizing ||
			turnBudgetFinalizing ||
			reconcileOnlyNextAttempt ||
			guard.forceToolFreeNextAttempt,
	);
	let toolsForTurn: ToolDefinition[];
	let toolChoiceForTurn: "auto" | "required" | "none" | undefined;
	if (suppressTools && !prefixStable) {
		toolsForTurn = [];
		toolChoiceForTurn = opts.toolChoice;
	} else {
		// Preserve tool schemas and suppress via toolChoice:"none" to prevent KV cache breaks.
		toolsForTurn = typeof opts.tools === "function" ? opts.tools() : opts.tools;
		toolChoiceForTurn = suppressTools ? "none" : opts.toolChoice;
	}

	const envWindow = Number(
		process.env.NAKATA_CONTEXT_WINDOW_TOKENS ?? process.env.SVELKA_CONTEXT_WINDOW_TOKENS,
	);
	const configuredWindow =
		opts.maxContextTokens ??
		(Number.isFinite(envWindow) && envWindow > 0 ? envWindow : undefined) ??
		matchCustomProvider(opts.model)?.config.contextWindow ??
		resolveNakataGoModelWindow(
			opts.model,
			process.env.SVELKA_GATEWAY_BASE_URL?.trim() || readStoredGatewayBaseUrl(),
		)?.contextWindow;
	const baseWindow = Math.min(
		Number.isFinite(configuredWindow) && configuredWindow! > 0 ? configuredWindow! : 150_000,
		learnedContextWindow(opts.model) ?? Infinity,
	);
	const explicitRecentCap = Number(
		process.env.NAKATA_MAX_RECENT_TOOL_CHARS ?? process.env.SVELKA_MAX_RECENT_TOOL_CHARS,
	);
	const recentCap = resolveRecentToolOutputCap({
		maxRecentChars:
			Number.isFinite(explicitRecentCap) && explicitRecentCap > 0 ? explicitRecentCap : undefined,
		contextWindowTokens: baseWindow,
	});
	const entryCap = recentCap ?? 60_000;
	const explicitAgedCap = Number(process.env.SVELKA_MAX_AGED_TOOL_CHARS);
	const explicitObservationBudget = Number(
		process.env.NAKATA_OBSERVATION_BUDGET_TOKENS ?? process.env.SVELKA_OBSERVATION_BUDGET_TOKENS,
	);
	const trimOptions = {
		keepRecent: Number(process.env.SVELKA_KEEP_RECENT_TOOL_RESULTS) || 6,
		maxToolOutputChars:
			Number.isFinite(explicitAgedCap) && explicitAgedCap > 0 ? explicitAgedCap : entryCap,
		maxRecentToolOutputChars: entryCap,
		observationBudgetTokens:
			Number.isFinite(explicitObservationBudget) && explicitObservationBudget > 0
				? explicitObservationBudget
				: undefined,
	};
	const trimMode = parseToolResultTrimMode(process.env.SVELKA_CONTEXT_TRIM_MODE);
	if (trimMode === "dependency") {
		trimAgedToolResultsDependencyAware(messages, {
			...trimOptions,
			dependencyMaxToolOutputChars: Number(process.env.SVELKA_MAX_DEPENDENCY_TOOL_CHARS) || 16_000,
		});
	} else {
		trimAgedToolResults(messages, trimOptions);
	}

	const contextWindow = Math.floor(baseWindow * contextOverflowScale);
	const summaryThreshold = Math.floor(
		resolveCompactionThreshold({
			model: opts.model,
			modelWindow: baseWindow,
		}) * contextOverflowScale,
	);
	if (lastInput > summaryThreshold) {
		if (workingSetSummaryPending) workingSetSummaryDisabled = true;
		else if (opts.summarizeWorkingSet && !workingSetSummaryDisabled && !guard.asyncPending) {
			messages = await opts.summarizeWorkingSet(messages);
			workingSetSummaryPending = true;
		}
	} else {
		workingSetSummaryPending = false;
	}

	const fixedTokens =
		Math.ceil((opts.systemPrompt.length + JSON.stringify(toolsForTurn).length) / 2.5) +
		opts.maxTokens +
		1024;
	const revisionIndex = latestRevision(messages);
	const budget = contextWindow - fixedTokens - (revisionIndex >= 0 ? revisionTokens : 0);
	let outgoing = projectRepeatedReads(messages);
	const hadRepeatedReads = outgoing !== messages;
	const outgoingChars = messageListChars(outgoing);
	const measuredDeltaChars =
		deps.lastMeasuredChars !== undefined && deps.lastMeasuredChars > 0
			? Math.max(0, outgoingChars - deps.lastMeasuredChars)
			: undefined;
	const realFitsWindow =
		lastInput > 0 &&
		contextOverflowScale === 1 &&
		measuredDeltaChars !== undefined &&
		lastInput + Math.ceil(measuredDeltaChars / 2.5) + 512 <=
			contextWindow - opts.maxTokens - 1024;
	let fittedChanged = false;
	if (!realFitsWindow) {
		if (!hadRepeatedReads) {
			const fitted = fitContextBudget(messages, budget);
			if (fitted.changed) {
				messages = fitted.messages;
				outgoing = messages;
				fittedChanged = true;
				notifyCompaction(opts.model);
			}
		} else if (!contextBudgetFits(outgoing, budget)) {
			// Fitting may remove the referenced result. Fit original records and
			// rebuild references only among the surviving full outputs.
			messages = fitContextBudget(messages, budget).messages;
			outgoing = projectRepeatedReads(messages);
			fittedChanged = true;
			notifyCompaction(opts.model);
		}
	}

	const providerMessageBase: ConversationMessage[] = guard.asyncPending
		? [
				...outgoing,
				...guard.asyncPending.calls.map((call, index) => {
					const ref = guard.asyncPending!.operations.find((op) => op.index === index);
					const operation = ref ? operationManager.get(ref.operationId) : undefined;
					return {
						type: "tool_result" as const,
						toolCallId: call.id,
						toolName: call.name,
						content:
							operation?.result?.content ??
							"Tool call is still running. Its result arrives after this model turn; continue with independent work or finish this turn to wait for it.",
						isError: operation?.result?.isError,
					};
				}),
				...(deferredSteering ?? []),
				...(deferredSystems ?? []),
			]
		: outgoing;

	// Prefix stability omits ephemeral planText when prefixStable is enabled.
	const planText = prefixStable ? undefined : opts.currentPlan?.();
	const providerMessagesWithPlan: ConversationMessage[] = planText
		? [...providerMessageBase, { type: "system", content: planText }]
		: providerMessageBase;
	const providerMessages: ConversationMessage[] = reconcileOnlyNextAttempt
		? [...providerMessagesWithPlan, { type: "system", content: POST_TOOL_RECOVERY_PROMPT }]
		: providerMessagesWithPlan;

	return {
		messages,
		toolsForTurn,
		suppressTools,
		toolChoiceForTurn,
		providerMessages: prefixStable
			? projectRevisionsPrefixStable(providerMessages)
			: projectRevision(
					providerMessages,
					!fittedChanged && providerMessages === messages ? revisionIndex : undefined,
				),
		workingSetSummaryPending,
		workingSetSummaryDisabled,
	};
}
