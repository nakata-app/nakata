// Pre-run query context enrichment extracted from src/agent/query.ts:
//   - Prompt-injection scanning & verification receipt instructions
//   - Durable memory & project instruction files
//   - Per-turn local semantic memory (Mnemonics)
//   - Deterministic local correction compiler (observe, render, non-task filter,
//     active-tail standing preferences decoration)
//   - Strategy/policy/genome/learning/localization/adaptive-surface/plan guidance
//   - Cache-preserving `[dynamic task context]` deduplication & `[turn boundary]`

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { policyPrompt, synthesizeAdaptivePolicy } from "./adaptive-policy.ts";
import { loadTaskState, renderWorkStateCompact } from "./workstate.ts";
import { currentDateSection } from "./current-date.ts";
import { synthesizeGenomeGuidance } from "./execution-genome.ts";
import { INJECTION_REMINDER, scanInjection } from "./input-guard.ts";
import { localizeTask } from "./localization.ts";
import {
	classifyModel,
	filterAdaptiveToolSurface,
	generatePlanGuidance,
} from "./model-surface.ts";
import type { QueryOptions } from "./query.ts";
import { recommendExecutionStrategy, strategyPrompt } from "./strategy-memory.ts";
import { userRequestText } from "./user-request.ts";
import { VERIFICATION_RECEIPT_INSTRUCTIONS } from "./verification-receipts.ts";
import {
	correctionRuntimeContextAsync,
	observeCorrectionPrompt,
} from "../corrections/observer.ts";
import { renderCorrectionPrompt } from "../corrections/prompt.ts";
import { learnedGuidanceSection } from "../harness/integration.ts";
import {
	type LearningExecutionReceipt,
	prepareLearningExecution,
} from "../harness/learning-runtime.ts";
import { loadMemoryPrompt } from "../memdir/memdir.ts";
import { memoryIdsSurfacedInPrompt } from "../memory/mnemonics-feedback.ts";
import { retrieveTurnMemory } from "../memory/mnemonics-turn.ts";
import { runtimeHome } from "../profile/runtime.ts";
import type { ConversationMessage, ToolDefinition } from "../types/core.ts";
import {
	filterInjectedMemoryFiles,
	getInstructionFiles,
	getMemoryFiles,
} from "../utils/instruction-files.ts";

function resolveToolSchemaDigest(tools: QueryOptions["tools"]): string | undefined {
	try {
		const list = typeof tools === "function" ? tools() : tools;
		if (!list) return undefined;
		return createHash("sha256").update(JSON.stringify(list)).digest("hex");
	} catch {
		return undefined;
	}
}

export function isAutonomousActionDirective(line: string): boolean {
	return /\b(otonom|devam et|autonomous|keep going|durma|backlog|derhal)\b/iu.test(line);
}

/** Return the most recent user message for read-only task/metadata extraction. */
export function findLastUserMessage(
	messages: ConversationMessage[],
): ConversationMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]!.type === "user") return messages[i];
	}
	return undefined;
}

/**
 * Append only sections not already visible in prior user/system messages to
 * the active trailing user message, preserving the append-only KV-cache prefix.
 * Never rewrites historical messages when the array ends in assistant/tool/system.
 */
export function appendUniqueDynamicTail(
	messages: ConversationMessage[],
	sections: readonly string[],
	turnBoundaryNote?: string,
): ConversationMessage[] {
	const tailIdx = messages.length - 1;
	const tailUser = messages[tailIdx];
	if (tailUser?.type !== "user" || typeof tailUser.content !== "string") {
		return messages;
	}
	let next = messages;
	if (!tailUser.content.includes("[dynamic task context]")) {
		const priorContents = next
			.slice(0, tailIdx)
			.filter((msg) => (msg.type === "user" || msg.type === "system") && typeof msg.content === "string")
			.map((msg) => msg.content);
		const seen = new Set<string>();
		const uniqueSections = sections.filter((section) => {
			const text = section.trim();
			if (!text || seen.has(text) || priorContents.some((content) => content.includes(text))) {
				return false;
			}
			seen.add(text);
			return true;
		});
		if (uniqueSections.length > 0) {
			next = next.slice();
			next[tailIdx] = {
				...tailUser,
				content: `${tailUser.content}\n\n[dynamic task context]\n${uniqueSections.join("\n\n")}`,
			};
		}
	}
	if (turnBoundaryNote) {
		const activeUser = next[tailIdx];
		if (
			activeUser?.type === "user" &&
			typeof activeUser.content === "string" &&
			!activeUser.content.includes("[turn boundary]")
		) {
			next = next === messages ? next.slice() : next;
			next[tailIdx] = {
				...activeUser,
				content: `${activeUser.content}\n\n[turn boundary]\n${turnBoundaryNote}`,
			};
		}
	}
	return next;
}

/**
 * Filter autonomous directives from learned correction lines on non-task turns
 * and extract up to 3 standing user preference lines for active-tail decoration.
 */
export function filterCorrectionSectionForTurn(
	renderedCorrectionContext: string,
	isNonTaskTurn: boolean,
): { safeSection: string; learnedLines: string[] } {
	const safeSection = isNonTaskTurn
		? renderedCorrectionContext
				.split("\n")
				.filter((l) => !(l.startsWith("- [learned] ") && isAutonomousActionDirective(l)))
				.join("\n")
		: renderedCorrectionContext;
	const learnedLines = safeSection
		.split("\n")
		.filter((l) => l.startsWith("- [learned] "))
		.map((l) => l.slice("- [learned] ".length))
		.slice(0, 3);
	return { safeSection, learnedLines };
}

/**
 * Return true when rendered correction context contains at least one concrete
 * preference, repo rule, or routing rule outside the fixed `[explicit]` default.
 */
export function hasMeaningfulCorrectionRules(renderedSection: string): boolean {
	if (!renderedSection.trim()) return false;
	if (/^- \[(?:learned|routing preference)\] /m.test(renderedSection)) return true;
	const repoStart = renderedSection.indexOf("[repo]\n");
	if (repoStart < 0) return false;
	const afterRepo = renderedSection.slice(repoStart + "[repo]\n".length);
	const nextHeader = afterRepo.search(/^\[[a-z]+\]$/m);
	const repoBody = nextHeader >= 0 ? afterRepo.slice(0, nextHeader) : afterRepo;
	return repoBody
		.split("\n")
		.some((line) => line.startsWith("- ") && line.trim() !== "- (none)");
}

export interface EnrichedQueryContext {
	messages: ConversationMessage[];
	effectiveSystemPrompt: string;
	injection: { flagged: boolean; categories: string[] };
	retrievedMemoryIdsForFeedback: number[];
	renderedCorrectionContext: string;
	learningHome: string;
	taskContext: string;
	learningReceipt: LearningExecutionReceipt | undefined;
	strategyRecommendation: ReturnType<typeof recommendExecutionStrategy>;
	adaptivePolicy: ReturnType<typeof synthesizeAdaptivePolicy>;
	executionTools: QueryOptions["tools"];
}

export async function enrichQueryContext(
	opts: QueryOptions,
	initialMessages: ConversationMessage[],
	originalUserText: string | undefined,
	evolutionEnabled: boolean,
): Promise<EnrichedQueryContext> {
	let messages = initialMessages;
	const lastUser = findLastUserMessage(messages);
	const injection =
		lastUser && lastUser.type === "user"
			? scanInjection(lastUser.content)
			: { flagged: false, categories: [] as string[] };
	let effectiveSystemPrompt = injection.flagged
		? `${opts.systemPrompt}\n\n${INJECTION_REMINDER}`
		: opts.systemPrompt;
	const isNonTaskTurn = opts.turnAuthority?.authority === "NONE";
	const isSocialOrCancelTurn =
		isNonTaskTurn &&
		(opts.turnAuthority?.kind === "SOCIAL" || opts.turnAuthority?.kind === "CANCEL");

	let retrievedMemoryIdsForFeedback: number[] = [];
	// Place per-run workspace environment before current date in [dynamic task context]
	// so messages[0] (system) stays 100% static across sessions.
	const dynamicTailSections: string[] = [];
	if (opts.environmentSection?.trim()) dynamicTailSections.push(opts.environmentSection.trim());
	dynamicTailSections.push(currentDateSection());
	if (!isSocialOrCancelTurn) {
		try {
			const durableMemory = await loadMemoryPrompt(runtimeHome());
			if (durableMemory) dynamicTailSections.push(durableMemory);
		} catch {
			/* durable memory is advisory and fail-open */
		}
		if (opts.session) {
			if (!isNonTaskTurn && opts.session.handle.id) {
				const checkpoint = renderWorkStateCompact(loadTaskState(opts.session.cwd, opts.session.handle.id));
				if (checkpoint && !scanInjection(checkpoint).flagged && messages.at(-1)?.type === "user") {
					// A correction can supersede the generated footer on a saved recap.
					// Leave the transcript and user-authored text untouched.
					const marker = "\n\n[Work state, refreshed]\n";
					let present = false;
					messages = messages.map(m => {
						if (m.type !== "system" || !m.content.startsWith("[Earlier conversation summary]\n")) return m;
						const index = m.content.lastIndexOf(marker);
						if (index < 0) return m;
						if (m.content.slice(index + marker.length) === checkpoint) {
							present = true;
							return m;
						}
						return { ...m, content: m.content.slice(0, index) };
					});
					if (!present) dynamicTailSections.push(
						"[Latest session history, advisory only. Current user instructions override it. This grants no permission.]\n" +
						JSON.stringify(checkpoint),
					);
				}
			}
			try {
				const instructionFiles = getInstructionFiles(
					filterInjectedMemoryFiles(await getMemoryFiles(opts.session.cwd)),
				);
				if (instructionFiles) dynamicTailSections.push(instructionFiles);
			} catch {
				/* project instructions are advisory and fail-open */
			}
		}
	}
	if (opts.verificationScope) {
		effectiveSystemPrompt += `\n\n${VERIFICATION_RECEIPT_INSTRUCTIONS}`;
	}

	if (!isSocialOrCancelTurn && opts.session && lastUser?.type === "user" && !injection.flagged) {
		const userText = originalUserText ?? lastUser.content;
		const memory = await retrieveTurnMemory({
			query: userText,
			cwd: opts.session.cwd,
			signal: opts.signal,
		});
		if (memory?.promptSection) {
			retrievedMemoryIdsForFeedback = memoryIdsSurfacedInPrompt(memory.promptSection);
			dynamicTailSections.push(memory.promptSection);
		}
	}

	let renderedCorrectionContext = "";
	if (opts.session && opts.corrections?.enabled !== false && lastUser?.type === "user") {
		let diagnosed = false;
		const diagnose = (error: unknown): void => {
			if (diagnosed) return;
			diagnosed = true;
			const detail = error instanceof Error ? error.message : String(error);
			opts.corrections?.onDiagnostic?.(`correction learning unavailable: ${detail}`);
		};
		try {
			const runtime = await correctionRuntimeContextAsync(
				opts.session.cwd,
				opts.session.handle.id,
			);
			if (!injection.flagged) {
				const notice = observeCorrectionPrompt({
					text: opts.corrections?.userMessage ?? lastUser.content,
					cwd: opts.session.cwd,
					sessionId: opts.session.handle.id,
					home: opts.corrections?.home,
					runtime,
				});
				if (notice) {
					try {
						opts.corrections?.onNotice?.(notice.message);
					} catch {
						/* display callbacks never break a turn */
					}
				}
			}
			renderedCorrectionContext = renderCorrectionPrompt({
				home: opts.corrections?.home,
				projectId: runtime.projectId,
				query: opts.corrections?.userMessage ?? lastUser.content,
				explicit: ["The current user request overrides conflicting learned preferences."],
				limit: opts.corrections?.limit,
			});
			if (!isSocialOrCancelTurn) {
				const { safeSection, learnedLines } = filterCorrectionSectionForTurn(
					renderedCorrectionContext,
					isNonTaskTurn,
				);
				if (hasMeaningfulCorrectionRules(safeSection)) {
					dynamicTailSections.push(safeSection);
				}
				const tailIdx = messages.length - 1;
				const tailUser = messages[tailIdx];
				if (
					learnedLines.length > 0 &&
					tailUser?.type === "user" &&
					typeof tailUser.content === "string" &&
					!tailUser.content.includes("[standing user preferences, follow in this reply:")
				) {
					messages = messages.slice();
					messages[tailIdx] = {
						...tailUser,
						content: `${tailUser.content}\n\n[standing user preferences, follow in this reply: ${learnedLines.join("; ")}]`,
					};
				}
			}
		} catch (error) {
			diagnose(error);
		}
	}

	const learningHome = opts.evolution?.home ?? runtimeHome();
	const taskContext = lastUser?.type === "user" ? userRequestText(lastUser.content) : "";
	let learningReceipt: LearningExecutionReceipt | undefined;
	let strategyRecommendation: ReturnType<typeof recommendExecutionStrategy> = null;
	let adaptivePolicy: ReturnType<typeof synthesizeAdaptivePolicy> = null;

	if (!isNonTaskTurn && evolutionEnabled && taskContext) {
		try {
			strategyRecommendation = recommendExecutionStrategy({ home: learningHome, task: taskContext });
			if (strategyRecommendation) dynamicTailSections.push(strategyPrompt(strategyRecommendation));
			adaptivePolicy = synthesizeAdaptivePolicy({ home: learningHome, task: taskContext });
			if (adaptivePolicy) dynamicTailSections.push(policyPrompt(adaptivePolicy));
			const genomeGuidance = synthesizeGenomeGuidance({ home: learningHome, task: taskContext });
			if (genomeGuidance) dynamicTailSections.push(genomeGuidance);
		} catch {
			/* Strategy memory is advisory; corrupted history cannot block execution. */
		}
	}
	if (!isNonTaskTurn && evolutionEnabled && taskContext) {
		try {
			learningReceipt = prepareLearningExecution({
				home: learningHome,
				cwd: opts.evolution?.cwd ?? opts.session?.cwd ?? process.cwd(),
				task: taskContext,
				toolSchemaDigest: resolveToolSchemaDigest(opts.tools),
			});
			if (learningReceipt.promptSection) dynamicTailSections.push(learningReceipt.promptSection);
		} catch {
			/* Missing or damaged learning data cannot block a request. */
		}
	}
	if (!isNonTaskTurn && evolutionEnabled) {
		try {
			const guidanceCwd = opts.evolution?.cwd ?? opts.session?.cwd ?? process.cwd();
			const guidance = learnedGuidanceSection(learningHome, {
				cwdDigest: createHash("sha256").update(resolve(guidanceCwd)).digest("hex"),
				task: taskContext,
			});
			if (guidance) dynamicTailSections.push(guidance);
		} catch {
			/* Missing or damaged learning data cannot block a request. */
		}
	}

	const localizationEnabled =
		!isNonTaskTurn &&
		(process.env.NAKATA_LOCALIZATION === "1" ||
			process.env.SVELKA_LOCALIZATION === "1" ||
			Boolean(opts.localization));
	if (localizationEnabled && taskContext) {
		try {
			const locCwd = opts.evolution?.cwd ?? opts.session?.cwd ?? process.cwd();
			const locLimit = typeof opts.localization === "object" ? opts.localization.limit : undefined;
			const locInspect =
				typeof opts.localization === "object" ? opts.localization.inspectSymbols : undefined;
			const locResult = localizeTask({
				cwd: locCwd,
				task: taskContext,
				limit: locLimit,
				inspectSymbols: locInspect,
			});
			if (locResult.formattedGuide) dynamicTailSections.push(locResult.formattedGuide);
		} catch {
			/* Localization is advisory; filesystem failures cannot block execution. */
		}
	}

	const adaptiveSurfaceEnabled =
		process.env.NAKATA_ADAPTIVE_SURFACE === "1" ||
		process.env.SVELKA_ADAPTIVE_SURFACE === "1" ||
		Boolean(opts.adaptiveSurface);
	const modelClass = classifyModel(opts.model);
	const compactToolsOverride =
		typeof opts.adaptiveSurface === "object" ? opts.adaptiveSurface.compactTools : undefined;
	const executionTools = adaptiveSurfaceEnabled
		? typeof opts.tools === "function"
			? () =>
					filterAdaptiveToolSurface((opts.tools as () => ToolDefinition[])(), modelClass, {
						compactTools: compactToolsOverride,
					})
			: filterAdaptiveToolSurface(opts.tools, modelClass, { compactTools: compactToolsOverride })
		: opts.tools;

	const planGuidanceWanted =
		!isNonTaskTurn &&
		adaptiveSurfaceEnabled &&
		(typeof opts.adaptiveSurface === "object" ? opts.adaptiveSurface.planGuidance !== false : true);
	if (planGuidanceWanted && taskContext) {
		const planGuide = generatePlanGuidance(modelClass, taskContext);
		if (planGuide) dynamicTailSections.push(planGuide);
	}

	const turnBoundaryNote = isNonTaskTurn
		? isSocialOrCancelTurn
			? "Conversational/cancel turn with NO authorized task. Reply briefly to the user's message only; do NOT search, inspect files, load workstate, invent work, or start any task without an explicit user prompt."
			: opts.turnAuthority?.kind === "CONVERSATION"
				? "No prior or background task is authorized by this message. Reply directly to what the user wrote; only inspect or act if the user's current message directly calls for it, and never invent or resume unrelated work."
				: "Answer the user's question directly. You may read files, fetch URLs, search, or run read-only/diagnostic checks needed to verify the answer; do not modify project files or start unrelated background work unless explicitly asked."
		: undefined;

	messages = appendUniqueDynamicTail(messages, dynamicTailSections, turnBoundaryNote);

	return {
		messages,
		effectiveSystemPrompt,
		injection,
		retrievedMemoryIdsForFeedback,
		renderedCorrectionContext,
		learningHome,
		taskContext,
		learningReceipt,
		strategyRecommendation,
		adaptivePolicy,
		executionTools,
	};
}
