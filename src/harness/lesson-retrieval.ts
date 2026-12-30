// Continual Harness — embedding-style lesson retrieval (G3).
//
// There is no embedding model in this repo (8GB RAM, LLM-free harness), so we
// implement a lightweight lexical similarity scorer that stands in for a real
// embedding lookup: token overlap / Jaccard over normalized tokens. It ranks
// lessons by how well their description + tags match a free-text query, which
// complements the existing toolset-tag matching in auto-lesson.ts (GAP C).
// Deterministic and cheap — no network, no model, no flakiness.

import {
	LESSON_TRIAL_MIN_EVIDENCE,
	lessonHasCheckableClaim,
	lessonRollingRatio,
	ROLLING_HARMFUL_RATIO,
	type AgentLessonRecord,
} from "./auto-lesson.ts";

// Preserve the exact compound symbol AND its words. Split before case folding:
// XMLHttpParser -> xml, http, parser; auth_gateway -> auth, gateway.
// NFKD + explicit dotless-i handles both dotted/dotless Turkish identifiers.
const IDENTIFIER_RE = /[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu;
const ACRONYM_BOUNDARY = /([\p{Lu}])([\p{Lu}][\p{Ll}])/gu;
const CAMEL_BOUNDARY = /([\p{Ll}\p{N}])([\p{Lu}])/gu;

function foldToken(value: string): string {
	return value.replace(/ı/g, "I").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Shared Unicode/identifier-aware lexical atoms, before per-consumer filtering. */
export function identifierTokens(text: string, minLength = 2): Set<string> {
	const result = new Set<string>();
	for (const compound of text.match(IDENTIFIER_RE) ?? []) {
		const parts = compound
			.replace(ACRONYM_BOUNDARY, "$1 $2")
			.replace(CAMEL_BOUNDARY, "$1 $2")
			.split(/[-_\s]+/)
			.map(foldToken);
		const full = foldToken(compound);
		if (parts.length > 1 && full.length >= minLength) result.add(full);
		for (const part of parts) if (part.length >= minLength) result.add(part);
	}
	return result;
}

const STOPWORDS = new Set([
	"a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with",
	"by", "from", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had",
	"it", "its", "that", "this", "these", "those", "when", "where", "why", "how", "all",
	"any", "not", "only", "so", "than", "too", "very", "can", "will", "do", "does",
]);

/** Unicode/Turkish-safe tokens with exact compound IDs and meaningful parts. */
export function normalizeTokens(text: string): Set<string> {
	return new Set([...identifierTokens(text, 2)].filter((token) => !STOPWORDS.has(token)));
}

export interface LessonContext {
	cwdDigest?: string;
	toolSchemaDigest?: string;
	requiredChecks?: readonly string[];
}

/**
 * Unverified "do" lessons earn a scoped trial slot once backed by independent
 * VERIFIED episodes with checkable claims and required checks. Repeated "avoid"
 * failures never unlock trial admission.
 */
export function isLessonTrialEligible(lesson: AgentLessonRecord): boolean {
	if (lesson.kind !== "do") return false;
	if (lesson.provenance?.outcome !== "VERIFIED") return false;
	if (lesson.failureCount > 0) return false;
	const app = lesson.applicability;
	if (!app?.cwdDigest) return false;
	if ((app.supportingEpisodeIds?.length ?? 0) < LESSON_TRIAL_MIN_EVIDENCE) return false;
	const reqChecks =
		app.requiredChecks.length > 0 ? app.requiredChecks : (lesson.provenance.checks ?? []);
	if (reqChecks.length === 0) return false;
	return lessonHasCheckableClaim(lesson.description) || lessonHasCheckableClaim(lesson.body);
}

/** Enforce repository, tool-schema, and check boundaries; scoped/unverified lessons fail closed on missing context. */
export function isLessonApplicable(lesson: AgentLessonRecord, context?: LessonContext): boolean {
	const app = lesson.applicability;
	if (!lesson.verified) {
		if (!context?.cwdDigest) return false;
		if (app?.toolSchemaDigest && !context.toolSchemaDigest) return false;
	}
	if (!app) return true;
	if (app.cwdDigest && (!context?.cwdDigest || app.cwdDigest !== context.cwdDigest)) {
		return false;
	}
	if (
		app.toolSchemaDigest &&
		(!context?.toolSchemaDigest || app.toolSchemaDigest !== context.toolSchemaDigest)
	) {
		return false;
	}
	if (
		context?.requiredChecks &&
		context.requiredChecks.length > 0 &&
		app.requiredChecks.length > 0
	) {
		const available = new Set(context.requiredChecks.map((check) => check.toLowerCase()));
		if (!app.requiredChecks.every((check) => available.has(check.toLowerCase()))) return false;
	}
	return true;
}

/** Only lessons safe enough for direct worker-prompt injection. */
export function injectableLessons(
	lessons: AgentLessonRecord[],
	context?: LessonContext,
): AgentLessonRecord[] {
	return lessons.filter((lesson) => {
		if (!lesson.verified && !isLessonTrialEligible(lesson)) return false;
		const rolling = lessonRollingRatio(lesson);
		if (rolling !== null && rolling <= ROLLING_HARMFUL_RATIO) return false;
		return isLessonApplicable(lesson, context);
	});
}

/**
 * Lexical similarity between a free-text query and a lesson. The lesson is
 * represented by its name + description + semantic tags (the same tags the
 * toolset matcher uses), so a query that shares vocabulary with a lesson's
 * description or tags scores higher. Returns bounded query-coverage + Jaccard.
 */
export function scoreLesson(query: string, lesson: AgentLessonRecord): number {
	const queryTokens = normalizeTokens(query);
	if (queryTokens.size === 0) return 0;
	const lessonTokens = normalizeTokens(
		[lesson.name, lesson.description, ...lesson.tags].join(" "),
	);
	if (lessonTokens.size === 0) return 0;

	let overlap = 0;
	for (const token of queryTokens) {
		if (lessonTokens.has(token)) overlap++;
	}
	if (overlap === 0) return 0;
	const union = queryTokens.size + lessonTokens.size - overlap;
	const coverage = overlap / queryTokens.size;
	const jaccard = overlap / union;
	return Math.min(1, 0.65 * coverage + 0.35 * jaccard);
}

/**
 * Rank lessons by lexical similarity to the query and return the top `topK`.
 * Lessons with zero overlap are dropped. Ties are broken first by verified status,
 * then successCount, and finally name so the result is deterministic and quality-prioritized.
 */
export function retrieveLessonsBySimilarity(
	query: string,
	lessons: AgentLessonRecord[],
	topK = 5,
): AgentLessonRecord[] {
	return [...lessons]
		.map((lesson) => ({ lesson, score: scoreLesson(query, lesson) }))
		.filter((s) => s.score > 0)
		.sort(
			(a, b) =>
				b.score - a.score ||
				(b.lesson.verified ? 1 : 0) - (a.lesson.verified ? 1 : 0) ||
				b.lesson.successCount - a.lesson.successCount ||
				a.lesson.name.localeCompare(b.lesson.name),
		)
		.slice(0, topK)
		.map((s) => s.lesson);
}
