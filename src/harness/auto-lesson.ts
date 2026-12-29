// Continual Harness — auto-learning layer (facade & closed-loop consolidation/scoring/retrieval).
//
// Design intent:
//   - AUTOMATIC & LLM-FREE: deterministically learns, consolidates, scores, and
//     retrieves durable lessons without calling an LLM.
//   - Store & locking live in ./auto-lesson-store.ts; deterministic derivation &
//     stop-reason classification live in ./auto-lesson-derivation.ts.
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import {
	autoHarnessEpisode,
	classifyStopReason,
	deriveLessonFromEpisode,
	summarizeEpisodeSignals,
	topicTagsFromTaskContext,
} from "./auto-lesson-derivation.ts";
import {
	type AgentLessonRecord,
	DEFAULT_MAX_ACTIVE_LESSONS,
	LESSON_TRIAL_MIN_EVIDENCE,
	type LessonApplicability,
	type LessonKind,
	type LessonPaths,
	type LessonProvenance,
	normalizeSupportingEpisodeIds,
	ROLLING_HARMFUL_RATIO,
	ROLLING_MIN_USES,
	ROLLING_WINDOW,
	UNVERIFIED_STALE_MS,
	VERIFIED_STALE_MS,
	archiveAgentLesson,
	archiveAgentLessonUnlocked,
	assertLessonPathsSafe,
	createAgentLesson,
	ensureLessonPaths,
	getLastInjectedLessons,
	lessonHasCheckableClaim,
	lessonLearningPaths,
	lessonRecordPath,
	lessonRollingRatio,
	listAgentLessons,
	listAgentLessonsReadOnly,
	primeAgentLessonsReadOnly,
	recordLessonInjection,
	recordLessonUse,
	recordLessonUseUnlocked,
	safeLessonName,
	setLastInjectedLessons,
	verifyLesson,
	withLessonLock,
	writeLessonRecord,
} from "./auto-lesson-store.ts";

export {
	DEFAULT_MAX_ACTIVE_LESSONS,
	LESSON_TRIAL_MIN_EVIDENCE,
	ROLLING_HARMFUL_RATIO,
	ROLLING_MIN_USES,
	ROLLING_WINDOW,
	UNVERIFIED_STALE_MS,
	VERIFIED_STALE_MS,
	archiveAgentLesson,
	autoHarnessEpisode,
	classifyStopReason,
	createAgentLesson,
	deriveLessonFromEpisode,
	getLastInjectedLessons,
	lessonHasCheckableClaim,
	lessonLearningPaths,
	lessonRollingRatio,
	listAgentLessons,
	listAgentLessonsReadOnly,
	normalizeSupportingEpisodeIds,
	primeAgentLessonsReadOnly,
	recordLessonInjection,
	recordLessonUse,
	setLastInjectedLessons,
	verifyLesson,
	type AgentLessonRecord,
	type LessonApplicability,
	type LessonKind,
	type LessonPaths,
	type LessonProvenance,
};

/**
 * Utility score for a lesson to prioritize retention during capacity pruning (arXiv:2610.34938).
 * Verified lessons receive high priority (+50); net successes add weight;
 * recent usage adds up to +30 decaying over 30 days; harmful rolling ratios penalize.
 */
export function lessonUtilityScore(lesson: AgentLessonRecord, now = Date.now()): number {
	const verifiedBonus = lesson.verified ? 50 : 0;
	const netSuccess = lesson.successCount * 3 - lesson.failureCount * 2;
	const lastUsedMs = new Date(lesson.lastUsedAt).getTime();
	const ageDays = Number.isFinite(lastUsedMs)
		? Math.max(0, (now - lastUsedMs) / (24 * 60 * 60 * 1000))
		: 90;
	const recencyScore = Math.max(0, 30 - ageDays);
	const rolling = lessonRollingRatio(lesson);
	const rollingPenalty =
		rolling !== null && rolling <= ROLLING_HARMFUL_RATIO
			? Math.round((1 - rolling) * 40)
			: 0;
	return verifiedBonus + netSuccess + recencyScore - rollingPenalty;
}

/** Merge duplicates, archive stale/harmful lessons, and enforce capacity cap. */
export function consolidateLessons(
	home: string = runtimeHome(),
	options?: { maxActiveLessons?: number },
): { merged: string[]; archived: string[]; kept: number } {
	const empty = { merged: [] as string[], archived: [] as string[], kept: 0 };
	try {
		const paths = lessonLearningPaths(home);
		if (!existsSync(paths.records)) return empty;
		return withLessonLock(paths, () => consolidateLessonsUnlocked(home, options));
	} catch {
		return empty;
	}
}

function consolidateLessonsUnlocked(
	home: string,
	options?: { maxActiveLessons?: number },
): { merged: string[]; archived: string[]; kept: number } {
	const merged: string[] = [];
	const archived: string[] = [];
	try {
		const paths = lessonLearningPaths(home);
		if (!existsSync(paths.records)) return { merged, archived, kept: 0 };
		const lessons = listAgentLessons(home).sort(
			(a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name),
		);
		if (lessons.length === 0) return { merged, archived, kept: 0 };
		ensureLessonPaths(paths);

		// 1) Merge duplicates by normalized description + repository/schema scope.
		const byKey = new Map<string, AgentLessonRecord>();
		const order: string[] = [];
		for (const lesson of lessons) {
			const key = `${lesson.description.trim().toLowerCase()}::${lesson.applicability?.cwdDigest ?? ""}::${lesson.applicability?.toolSchemaDigest ?? ""}`;
			const existing = byKey.get(key);
			if (!existing) {
				byKey.set(key, lesson);
				order.push(key);
				continue;
			}
			const existingApp = existing.applicability ?? lesson.applicability;
			const mergedSupporting = normalizeSupportingEpisodeIds([
				...(existing.applicability?.supportingEpisodeIds ?? []),
				...(lesson.applicability?.supportingEpisodeIds ?? []),
			]);
			const mergedRecord: AgentLessonRecord = {
				...existing,
				name: existing.name,
				kind: existing.kind,
				description: existing.description,
				body: existing.body,
				createdAt: existing.createdAt < lesson.createdAt ? existing.createdAt : lesson.createdAt,
				lastUsedAt: existing.lastUsedAt > lesson.lastUsedAt ? existing.lastUsedAt : lesson.lastUsedAt,
				useCount: existing.useCount + lesson.useCount,
				successCount: existing.successCount + lesson.successCount,
				failureCount: existing.failureCount + lesson.failureCount,
				recentUses: [...existing.recentUses, ...lesson.recentUses]
					.sort((a, b) => a.at.localeCompare(b.at))
					.slice(-ROLLING_WINDOW),
				tags: [...new Set([...lesson.tags, ...existing.tags])],
				provenance: existing.provenance ?? lesson.provenance,
				injectionCount: existing.injectionCount + lesson.injectionCount,
				lastInjectedAt:
					existing.lastInjectedAt && lesson.lastInjectedAt
						? existing.lastInjectedAt > lesson.lastInjectedAt
							? existing.lastInjectedAt
							: lesson.lastInjectedAt
						: (existing.lastInjectedAt ?? lesson.lastInjectedAt),
				verified: false,
				...(existingApp
					? {
							applicability: {
								...existingApp,
								triggerTokens: [
									...new Set([
										...(existing.applicability?.triggerTokens ?? []),
										...(lesson.applicability?.triggerTokens ?? []),
									]),
								],
								requiredChecks: [
									...new Set([
										...(existing.applicability?.requiredChecks ?? []),
										...(lesson.applicability?.requiredChecks ?? []),
									]),
								],
								supportingEpisodeIds: mergedSupporting,
							},
						}
					: {}),
			};
			byKey.set(key, verifyLesson(mergedRecord));
			merged.push(lesson.name);
			const dupPath = lessonRecordPath(paths, lesson.name);
			assertLessonPathsSafe(paths, lesson.name);
			if (existsSync(dupPath)) {
				const stamp = `${Date.now()}-${process.pid}`;
				renameSync(dupPath, join(paths.archive, `${lesson.name}-dup-${stamp}`));
			}
		}

		for (const key of order) {
			const record = byKey.get(key)!;
			writeLessonRecord(paths, verifyLesson(record));
		}

		// 2) Archive stale / harmful lessons.
		const now = Date.now();
		const MIN_HARMFUL_USES = 5;
		const HARMFUL_RATIO = 0.3;
		const activeSurvivors: AgentLessonRecord[] = [];

		for (const key of order) {
			const record = byKey.get(key)!;
			const lastUsed = new Date(record.lastUsedAt).getTime();
			const ttl =
				record.verified || record.successCount > 0 ? VERIFIED_STALE_MS : UNVERIFIED_STALE_MS;
			const stale = Number.isFinite(lastUsed) && now - lastUsed > ttl;
			const ratio = record.useCount > 0 ? record.successCount / record.useCount : 0;
			const rolling = lessonRollingRatio(record);
			const harmful =
				(record.useCount >= MIN_HARMFUL_USES && ratio < HARMFUL_RATIO) ||
				(rolling !== null && rolling <= ROLLING_HARMFUL_RATIO);
			if (stale || harmful) {
				const res = archiveAgentLessonUnlocked(paths, record.name, 0, true);
				if (res.archived) archived.push(record.name);
			} else {
				activeSurvivors.push(record);
			}
		}

		// 3) Enforce capacity cap.
		const envMax = Number(
			process.env.NAKATA_MAX_ACTIVE_LESSONS ?? process.env.SVELKA_MAX_ACTIVE_LESSONS,
		);
		const maxActive =
			options?.maxActiveLessons ??
			(Number.isFinite(envMax) && envMax > 0 ? envMax : DEFAULT_MAX_ACTIVE_LESSONS);

		if (activeSurvivors.length > maxActive) {
			activeSurvivors.sort(
				(a, b) =>
					lessonUtilityScore(b, now) - lessonUtilityScore(a, now) ||
					a.createdAt.localeCompare(b.createdAt) ||
					a.name.localeCompare(b.name),
			);
			for (const record of activeSurvivors.slice(maxActive)) {
				const res = archiveAgentLessonUnlocked(paths, record.name, 0, true);
				if (res.archived) archived.push(record.name);
			}
		}

		const kept = Math.max(0, order.length - archived.length);
		return { merged, archived, kept };
	} catch {
		return { merged, archived, kept: 0 };
	}
}

/** Score closing episode outcomes against active injected/matching lessons and consolidate. */
export function closeLessonLoop(options: {
	home?: string;
	episode: EpisodeOutcome;
	injectedLessonNames?: string[];
}): {
	scored: string[];
	archived: string[];
} {
	const scored: string[] = [];
	const archived: string[] = [];
	try {
		const home = options.home ?? runtimeHome();
		const paths = lessonLearningPaths(home);
		if (!existsSync(paths.records)) return { scored, archived };
		return withLessonLock(paths, () => {
			const lessons = listAgentLessons(home);
			if (lessons.length === 0) return { scored, archived };

			const sig = summarizeEpisodeSignals(options.episode);
			const succeeded =
				options.episode.outcome === "VERIFIED" &&
				sig.failedTools.length === 0 &&
				sig.failedChecks.length === 0;
			const episodeTags = succeeded ? sig.positiveTags : sig.negativeTags;
			const episodeTagSet = new Set(episodeTags.map((tag) => tag.toLowerCase()));
			const hasMutations = options.episode.mutations.length > 0;
			const desiredKind: LessonKind = succeeded ? "do" : "avoid";
			const scoreable = !succeeded || hasMutations;
			const injectedSet =
				options.injectedLessonNames !== undefined
					? new Set(options.injectedLessonNames)
					: undefined;

			for (const [index, lesson] of lessons.entries()) {
				if (!scoreable) break;
				if (lesson.kind !== desiredKind) continue;
				if (injectedSet !== undefined && !injectedSet.has(lesson.name)) continue;
				const matches = lesson.tags.some((tag) => episodeTagSet.has(tag.toLowerCase()));
				if (!matches) continue;
				const updated = recordLessonUseUnlocked(paths, safeLessonName(lesson.name), succeeded);
				lessons[index] = updated;
				scored.push(lesson.name);
			}

			for (const lesson of lessons) {
				if (lesson.useCount < 2) continue;
				const ratio = lesson.successCount / lesson.useCount;
				const rolling = lessonRollingRatio(lesson);
				const rollingHarmful = rolling !== null && rolling <= ROLLING_HARMFUL_RATIO;
				if (ratio >= 0.5 && !rollingHarmful) continue;
				const res = archiveAgentLessonUnlocked(
					paths,
					safeLessonName(lesson.name),
					0.5,
					rollingHarmful,
				);
				if (res.archived) archived.push(lesson.name);
			}

			const consolidated = consolidateLessonsUnlocked(home);
			for (const name of consolidated.archived) {
				if (!archived.includes(name)) archived.push(name);
			}
			return { scored, archived };
		});
	} catch {
		return { scored, archived };
	}
}

/** Retrieve lessons relevant to the current episode by tag and topic overlap. */
export function suggestLessonsForEpisode(options: {
	home?: string;
	episode: Pick<EpisodeOutcome, "outcome" | "toolTrace" | "checks"> & { stopReason?: string };
	taskContext?: string;
	limit?: number;
}): AgentLessonRecord[] {
	const home = options.home ?? runtimeHome();
	const lessons = listAgentLessons(home);
	if (lessons.length === 0) return [];
	const sig = summarizeEpisodeSignals(options.episode);
	const succeeded = options.episode.outcome === "VERIFIED";
	const strongTags = new Set(
		(succeeded ? sig.positiveTags : sig.negativeTags).map((tag) => tag.toLowerCase()),
	);
	const topicTags = new Set(topicTagsFromTaskContext(options.taskContext ?? ""));
	const limit = options.limit ?? 4;
	return lessons
		.filter((lesson) => {
			if (succeeded ? lesson.kind !== "do" : lesson.kind !== "avoid") return false;
			const rolling = lessonRollingRatio(lesson);
			return rolling === null || rolling > ROLLING_HARMFUL_RATIO;
		})
		.map((lesson) => {
			const normalizedTags = new Set(lesson.tags.map((tag) => tag.toLowerCase()));
			const strongOverlap = [...normalizedTags].filter((tag) => strongTags.has(tag)).length;
			const topicOverlap =
				strongOverlap > 0 || strongTags.size === 0
					? [...normalizedTags].filter((tag) => topicTags.has(tag)).length
					: 0;
			return { lesson, overlap: strongOverlap * 2 + topicOverlap };
		})
		.filter((entry) => entry.overlap > 0)
		.sort(
			(a, b) =>
				b.overlap - a.overlap ||
				Number(b.lesson.verified) - Number(a.lesson.verified) ||
				lessonUtilityScore(b.lesson) - lessonUtilityScore(a.lesson) ||
				b.lesson.useCount - a.lesson.useCount ||
				a.lesson.name.localeCompare(b.lesson.name),
		)
		.slice(0, limit)
		.map((entry) => entry.lesson);
}
