// Evolution episode observer, learning exposure tracking, and
// failure-isolated terminal learning hooks extracted from src/agent/query.ts.

import { isConversationalEvidence } from "../evolution/completion-gate.ts";
import { EvolutionObserver } from "../evolution/observer.ts";
import { appendEpisodeOutcome, primeEpisodeStore, readEpisodeOutcomes } from "../evolution/store.ts";
import { autoHarnessEpisode } from "../harness/auto-lesson.ts";
import { runSelfImprovingPipeline } from "../harness/integration.ts";
import {
	applyLearningOutcome,
	type LearningExecutionReceipt,
	recordLearningExposure,
} from "../harness/learning-runtime.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { estimateCost } from "../session/usage.ts";
import { createSkillFromVerifiedEpisode } from "../skills/store.ts";
import type { ConversationMessage } from "../types/core.ts";
import type { EngineEvent } from "./engine.ts";
import type { QueryOptions } from "./query.ts";
import { taskFingerprint } from "./strategy-memory.ts";

export interface QueryEpisodeLifecycleHooks {
	appendEpisodeOutcome?: (options: Parameters<typeof appendEpisodeOutcome>[0]) => unknown;
	primeEpisodeStore?: typeof primeEpisodeStore;
	recordLearningExposure?: (options: Parameters<typeof recordLearningExposure>[0]) => unknown;
	applyLearningOutcome?: (options: Parameters<typeof applyLearningOutcome>[0]) => unknown;
	autoHarnessEpisode?: (options: Parameters<typeof autoHarnessEpisode>[0]) => unknown;
	runSelfImprovingPipeline?: (options: Parameters<typeof runSelfImprovingPipeline>[0]) => unknown;
	createSkillFromVerifiedEpisode?: (
		options: Parameters<typeof createSkillFromVerifiedEpisode>[0],
	) => unknown;
}

export interface QueryEpisodeLifecycle {
	readonly observer: EvolutionObserver | null;
	readonly executionProvider: LLMProvider;
	isTerminalRecorded: () => boolean;
	finishEpisode: (event: EngineEvent) => Promise<void>;
}

export function createQueryEpisodeLifecycle(deps: {
	opts: QueryOptions;
	provider: LLMProvider;
	effectiveSystemPrompt: string;
	messages: ConversationMessage[];
	evolutionEnabled: boolean;
	learningHome: string;
	taskContext: string;
	strategy?: ConstructorParameters<typeof EvolutionObserver>[0]["strategy"];
	learningReceipt: LearningExecutionReceipt | undefined;
	hooks?: QueryEpisodeLifecycleHooks;
}): QueryEpisodeLifecycle {
	const {
		opts,
		provider,
		effectiveSystemPrompt,
		messages,
		evolutionEnabled,
		learningHome,
		taskContext,
		strategy,
		learningReceipt,
		hooks,
	} = deps;
	const primeStore = hooks?.primeEpisodeStore ?? primeEpisodeStore;
	const appendOutcome = hooks?.appendEpisodeOutcome ?? appendEpisodeOutcome;
	const recordExposure = hooks?.recordLearningExposure ?? recordLearningExposure;
	const applyOutcome = hooks?.applyLearningOutcome ?? applyLearningOutcome;
	const runAutoHarness = hooks?.autoHarnessEpisode ?? autoHarnessEpisode;
	const runSelfImprove = hooks?.runSelfImprovingPipeline ?? runSelfImprovingPipeline;
	const createSkill = hooks?.createSkillFromVerifiedEpisode ?? createSkillFromVerifiedEpisode;

	if (evolutionEnabled) primeStore(learningHome).catch(() => {});
	const resolvedCwd = opts.evolution?.cwd ?? opts.session?.cwd ?? process.cwd();

	const observer = evolutionEnabled
		? new EvolutionObserver({
					sessionId:
						opts.evolution?.sessionId ?? opts.session?.handle.id ?? `ephemeral-${Date.now()}`,
					cwd: resolvedCwd,
					model: opts.model,
					systemPrompt: effectiveSystemPrompt,
					tools: opts.tools,
					messages,
					taskFingerprint: taskContext ? taskFingerprint(taskContext) : undefined,
					strategy,
				})
			: null;

	let terminalRecorded = false;
	let learningExposed = false;

	const executionProvider: LLMProvider = {
		type: provider.type,
		model: provider.model,
		complete: async function* (request) {
			request.signal?.throwIfAborted();
			if (!learningExposed && learningReceipt?.promptSection) {
				learningExposed = true;
				try {
					recordExposure({ home: learningHome, receipt: learningReceipt });
				} catch {
					/* Telemetry cannot block the provider. */
				}
			}
			yield* provider.complete(request);
		},
		completeSync: (request) => provider.completeSync(request),
		healthCheck: () => provider.healthCheck(),
		listModels: () => provider.listModels(),
	};

	const finishEpisode = async (event: EngineEvent): Promise<void> => {
		if (!observer || terminalRecorded) return;
		terminalRecorded = true;
		const episode = observer.finish(
			event,
			event.usage ? estimateCost(opts.provider.type, opts.model, event.usage.input, event.usage.output) : 0,
		);
		if (evolutionEnabled) appendOutcome({ episode, home: learningHome });
		const conversational =
			event.completionEvidence !== undefined && isConversationalEvidence(event.completionEvidence);
		if (!evolutionEnabled || conversational || opts.signal?.aborted) return;
		// Each advisory learning channel is failure-isolated.
		if (learningExposed && learningReceipt) {
			try {
				applyOutcome({ home: learningHome, receipt: learningReceipt, episode });
			} catch {
				/* advisory learning is fail-open */
			}
		}
		try {
			runAutoHarness({ home: learningHome, episode, taskContext });
		} catch {
			/* advisory learning is fail-open */
		}
		try {
			const history = readEpisodeOutcomes({ home: learningHome }).filter(
				(item) => item.episodeId !== episode.episodeId,
			);
			const checkedHistory = history.filter(
				(item) => item.checks.length > 0 && item.outcome !== "INCONCLUSIVE",
			);
			const holdoutEpisodes: typeof checkedHistory = [];
			const otherEpisodes: typeof history = [];
			for (let i = 0; i < history.length; i++) {
				const item = history[i]!;
				if (item.checks.length > 0 && item.outcome !== "INCONCLUSIVE" && i >= 3 && i % 4 === 3) {
					holdoutEpisodes.push(item);
				} else {
					otherEpisodes.push(item);
				}
			}
			runSelfImprove({
				episode,
				otherEpisodes: otherEpisodes.slice(-12),
				holdoutEpisodes: holdoutEpisodes.slice(-6),
				home: learningHome,
				cwd: resolvedCwd,
			});
		} catch {
			/* advisory learning is fail-open */
		}
		try {
			createSkill({ home: learningHome, episode, taskContext });
		} catch {
			/* advisory learning is fail-open */
		}
	};

	return {
		observer,
		executionProvider,
		isTerminalRecorded: () => terminalRecorded,
		finishEpisode,
	};
}
