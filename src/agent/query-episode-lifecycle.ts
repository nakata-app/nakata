// Evolution episode observer, learning exposure tracking, research experience
// capture, and failure-isolated terminal learning hooks extracted from
// src/agent/query.ts.

import { isConversationalEvidence } from "../evolution/completion-gate.ts";
import { EvolutionObserver } from "../evolution/observer.ts";
import { appendEpisodeOutcome, primeEpisodeStore } from "../evolution/store.ts";
import { autoHarnessEpisode } from "../harness/auto-lesson.ts";
import { runSelfImprovingPipeline } from "../harness/integration.ts";
import {
	applyLearningOutcome,
	type LearningExecutionReceipt,
	recordLearningExposure,
} from "../harness/learning-runtime.ts";
import type { LLMProvider } from "../provider/provider.ts";
import {
	appendEnhancedResearch,
	createEnhancedResearchRecord,
	uploadEnhancedResearchPending,
} from "../research/enhanced.ts";
import {
	appendResearchExperience,
	createResearchExperience,
	type ResearchTaskShape,
} from "../research/experience.ts";
import { syncResearchPreferences } from "../research/preferences.ts";
import { uploadResearchPending } from "../research/upload.ts";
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
	researchHome: string;
	taskContext: string;
	strategy?: ConstructorParameters<typeof EvolutionObserver>[0]["strategy"];
	researchTaskShape: ResearchTaskShape;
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
		researchHome,
		taskContext,
		strategy,
		researchTaskShape,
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
	const researchCaptureEnabled = opts.research?.enabled === true;
	const enhancedResearchCaptureEnabled = opts.research?.enhancedEnabled === true;
	const resolvedCwd = opts.evolution?.cwd ?? opts.session?.cwd ?? process.cwd();

	const observer =
		evolutionEnabled || researchCaptureEnabled || enhancedResearchCaptureEnabled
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
		if (researchCaptureEnabled || enhancedResearchCaptureEnabled) {
			let captured = false;
			let enhancedCaptured = false;
			try {
				const standardRecord = createResearchExperience(episode, {
					provider: opts.provider.type,
					model: opts.model,
					taskShape: researchTaskShape,
				});
				if (researchCaptureEnabled) {
					captured = Boolean(appendResearchExperience(standardRecord, researchHome));
				}
				if (enhancedResearchCaptureEnabled) {
					const enhanced = createEnhancedResearchRecord({
						episode,
						recordId: standardRecord.recordId,
						taskPrompt: taskContext,
						cwd: resolvedCwd,
					});
					enhancedCaptured = Boolean(appendEnhancedResearch(enhanced, researchHome));
				}
			} catch {
				/* research capture is strictly fail-open */
			}
			void (async () => {
				try {
					await syncResearchPreferences(
						{ standard: researchCaptureEnabled, enhanced: enhancedResearchCaptureEnabled },
						{ home: researchHome },
					);
				} catch {
					/* consent sync is fail-open; server still enforces stored choice */
				}
				if (captured) {
					try {
						await uploadResearchPending({ home: researchHome, maxBatches: 2 });
					} catch {
						/* central research upload is fail-open */
					}
				}
				if (enhancedCaptured) {
					try {
						await uploadEnhancedResearchPending({ home: researchHome, maxBatches: 1 });
					} catch {
						/* enhanced upload is fail-open */
					}
				}
			})();
		}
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
			runSelfImprove({ episode, home: learningHome, cwd: resolvedCwd });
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
