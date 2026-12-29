// Continual Harness — deterministic, LLM-free episode signal extraction,
// stop-reason classification, and lesson derivation.
import { createHash } from "node:crypto";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	createAgentLesson,
	type LessonApplicability,
	type LessonKind,
	type LessonProvenance,
	normalizeSupportingEpisodeIds,
	redactLessonText,
} from "./auto-lesson-store.ts";

export type StopReasonClass =
	| "rate_limit"
	| "provider_overload"
	| "context_overflow"
	| "loop_detected"
	| "turn_cap"
	| "stream_stall"
	| "aborted"
	| "terminal_error";

const STOP_REASON_GUIDANCE: Record<StopReasonClass, string> = {
	rate_limit:
		"Provider rate limit/quota (429): the identical request will keep failing. Switch provider/model or back off and retry later; do not blindly repeat the same call.",
	provider_overload:
		"Provider overloaded (503/529): stop repeated requests, respect backoff or Retry-After, and retry only when capacity recovers or use a healthy alternative provider.",
	context_overflow:
		"Context overflow: compact old observations, remove irrelevant history, and retry with a bounded prompt within the model context window.",
	loop_detected:
		"Agent loop detected: stop repeated tool or reasoning calls, inspect the last distinct result, and change strategy before retrying.",
	turn_cap:
		"Turn cap exceeded: narrow the task into smaller steps or raise the cap for this kind of work.",
	stream_stall:
		"Provider stream stalled: the connection hung. Retry with a fresh request and prefer a more reliable provider.",
	aborted:
		"Request was aborted/timed out: check provider reliability and retry deliberately, not in a tight loop.",
	terminal_error:
		"The turn ended in a terminal error. Verify provider state and the last action before retrying.",
};

function classifyStopReasonClass(stopReason: string | undefined): StopReasonClass | null {
	const reason = (stopReason ?? "").trim();
	if (!reason) return null;
	const lower = reason.toLowerCase();
	if (/^(stop|end_turn|tool_use|unknown|user_input_required)$/.test(lower)) return null;
	if (lower.includes("429") || lower.includes("rate limit") || lower.includes("quota")) {
		return "rate_limit";
	}
	if (
		/\b(?:503|529)\b/.test(lower) ||
		lower.includes("model şu anda dolu") ||
		lower.includes("overloaded")
	) {
		return "provider_overload";
	}
	if (
		lower.includes("context window") ||
		lower.includes("context_length_exceeded") ||
		lower.includes("prompt is too long") ||
		lower.includes("too many tokens")
	) {
		return "context_overflow";
	}
	if (
		lower.includes("reasoning loop") ||
		lower.includes("continuation loop") ||
		lower.includes("doom loop") ||
		lower.includes("tool loop")
	) {
		return "loop_detected";
	}
	if (lower.includes("max turns") || lower.includes("max_turns")) return "turn_cap";
	if (lower.includes("stream stalled") || lower.includes("hung connection")) return "stream_stall";
	if (lower.includes("aborted") || lower.includes("timeout")) return "aborted";
	return "terminal_error";
}

/** Classify an error-like stop reason into a stable slug for tag matching and guidance. */
export function classifyStopReason(stopReason: string | undefined): string | null {
	return classifyStopReasonClass(stopReason);
}

function stopReasonGuidance(stopReason: string): string {
	const reasonClass = classifyStopReasonClass(stopReason);
	return reasonClass ? STOP_REASON_GUIDANCE[reasonClass] : STOP_REASON_GUIDANCE.terminal_error;
}

/** Extract normalized topic tags (compound identifier + component words), capped at 12. */
export function topicTagsFromTaskContext(context: string): string[] {
	const stopwords = new Set(["the", "this", "that", "with", "from", "task", "fix", "repair"]);
	const tags = new Set<string>();
	const add = (word: string) => {
		const token = word
			.toLowerCase()
			.normalize("NFKD")
			.replace(/\p{M}/gu, "")
			.replace(/ı/g, "i");
		if (token.length >= 3 && !stopwords.has(token)) tags.add(`topic:${token}`);
	};
	for (const compound of context.slice(0, 240).match(/[A-Za-z0-9_-]{3,}/g) ?? []) {
		add(compound);
		// Preserve SQLite before splitting conventional camel/acronym edges.
		const words = compound
			.replace(/SQLite(?=[A-Z]|$)/g, "Sqlite")
			.replace(/([A-Z]{2,})([A-Z][a-z])/g, "$1 $2")
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.split(/[\s_-]+/);
		for (const word of words) add(word);
		if (tags.size >= 12) break;
	}
	return [...tags].slice(0, 12);
}

export interface EpisodeSignalSummary {
	failedTools: string[];
	usedTools: string[];
	passedCheckRecords: EpisodeOutcome["checks"];
	passedChecks: string[];
	failedChecks: string[];
	stopClass: StopReasonClass | null;
	positiveTags: string[];
	negativeTags: string[];
}

/** Shared structural signal extractor for derivation, loop scoring, and suggestions. */
export function summarizeEpisodeSignals(
	episode: Pick<EpisodeOutcome, "toolTrace" | "checks"> & { stopReason?: string },
): EpisodeSignalSummary {
	const dedup = (items: string[]): string[] =>
		items.filter((name, index, all) => all.indexOf(name) === index);

	const failedTools = dedup(episode.toolTrace.filter((entry) => entry.isError).map((e) => e.name));
	const usedTools = dedup(episode.toolTrace.filter((entry) => !entry.isError).map((e) => e.name));
	const passedCheckRecords = episode.checks.filter((check) => check.status === "passed");
	const passedChecks = passedCheckRecords.map((check) => check.name);
	const failedChecks = episode.checks
		.filter((check) => check.status === "failed")
		.map((check) => check.name);
	const stopClass = classifyStopReasonClass(episode.stopReason);

	const negativeTags = [
		...failedTools.map((t) => `tool:${t}`),
		...failedChecks.map((c) => `check:${c}`),
		...(stopClass ? [`reason:${stopClass}`] : []),
	];
	const positiveTags = [
		...passedChecks.map((c) => `check:${c}`),
		...usedTools.map((t) => `tool:${t}`),
	];

	return {
		failedTools,
		usedTools,
		passedCheckRecords,
		passedChecks,
		failedChecks,
		stopClass,
		positiveTags,
		negativeTags,
	};
}

/** Derive a deterministic lesson from an EpisodeOutcome without calling an LLM. */
export function deriveLessonFromEpisode(
	episode: EpisodeOutcome,
	taskContext?: string,
): {
	name: string;
	kind: LessonKind;
	description: string;
	body: string;
	provenance: LessonProvenance;
	tags: string[];
	applicability?: LessonApplicability;
} | null {
	const sig = summarizeEpisodeSignals(episode);
	const task = redactLessonText(taskContext ?? "").trim().slice(0, 240);
	const taskTags = topicTagsFromTaskContext(task);
	const stableSuffix = (signal: unknown) =>
		createHash("sha256").update(JSON.stringify(signal)).digest("hex").slice(0, 10);
	const episodeSuffix = episode.episodeId.replace(/[^a-z0-9]/gi, "").slice(0, 10).toLowerCase();
	const kind: LessonKind = episode.outcome === "VERIFIED" ? "do" : "avoid";

	const repoAttestation =
		episode.repository?.initialHead ?? episode.repository?.attestation ?? undefined;
	const cwdDigest = episode.repository?.cwdDigest?.trim() ?? "";
	const toolSchemaDigest = episode.hashes?.toolSchema?.trim() || undefined;
	const supportingEpisodeIds = normalizeSupportingEpisodeIds(undefined, episode.episodeId);
	const provenanceBase = {
		episodeId: episode.episodeId,
		outcome: episode.outcome,
		initialHead: repoAttestation ?? null,
		attestation: episode.repository?.attestation,
	} as const;

	if (episode.outcome === "VERIFIED") {
		if (episode.mutations.length === 0) return null;
		if (task && !sig.passedCheckRecords.some((check) => check.required)) return null;
		const requiredChecks = [
			...new Set(sig.passedCheckRecords.filter((check) => check.required).map((check) => check.name)),
		];
		const baseFailureTags = [
			...sig.failedTools.map((t) => `tool:${t}`),
			...sig.failedChecks.map((c) => `check:${c}`),
		];
		const doTags = [...new Set([...baseFailureTags, ...sig.positiveTags, ...taskTags])];
		const mutationLines = episode.mutations.map((m) => `${m.path} (${m.kind})`);
		const bodyLines = [
			...(requiredChecks.length
				? [`Preconditions: matching repo scope; required checks: ${requiredChecks.join("; ")}.`]
				: []),
			...(task ? [`Task context: ${task}.`] : []),
			"Repeat this verified sequence as a starting point, then inspect the current repository before acting.",
			mutationLines.length
				? `Files changed: ${mutationLines.join("; ")}.`
				: "No file mutations were recorded.",
			sig.passedChecks.length
				? `Checks that passed: ${sig.passedChecks.join("; ")}.`
				: "Repeat the repository's applicable checks before claiming completion.",
			"Never treat this lesson as permission to skip normal review, permissions, or verification.",
		];
		const triggerTokens = [
			...new Set(
				[
					...taskTags.map((t) => t.replace(/^topic:/, "")),
					...requiredChecks.map((c) => c.toLowerCase()),
				].filter(Boolean),
			),
		];
		return {
			name: `verified-do-${
				task
					? stableSuffix({
							task,
							cwdDigest,
							toolSchemaDigest: toolSchemaDigest ?? "",
							mutations: episode.mutations.map((m) => m.path).sort(),
							passedChecks: [...sig.passedChecks].sort(),
						})
					: episodeSuffix || "episode"
			}`,
			kind,
			description: task
				? `Verified evidence for: ${task.slice(0, 120)}`
				: "A verified sequence that produced working mutations",
			tags: doTags,
			body: bodyLines.join("\n\n"),
			provenance: {
				...provenanceBase,
				checks: sig.passedChecks,
				failedTools: [],
			},
			applicability: {
				cwdDigest,
				triggerTokens,
				requiredChecks,
				...(toolSchemaDigest ? { toolSchemaDigest } : {}),
				supportingEpisodeIds,
			},
		};
	}

	if (episode.outcome === "INCONCLUSIVE") return null;
	const hasConcreteSignal =
		sig.failedTools.length > 0 || sig.failedChecks.length > 0 || sig.stopClass !== null;
	if (!hasConcreteSignal) return null;

	const bodyLines: string[] = [];
	if (task) bodyLines.push(`Task context: ${task}.`);
	if (sig.failedTools.length) {
		bodyLines.push(`Tools that errored in the failed episode: ${sig.failedTools.join(", ")}.`);
	}
	if (sig.failedChecks.length) {
		bodyLines.push(`Checks that failed: ${sig.failedChecks.join("; ")}.`);
	}
	if (episode.mutations.length === 0) {
		bodyLines.push("No workspace mutation was produced — verify tool effects before declaring progress.");
	}
	if (sig.stopClass && episode.stopReason) {
		bodyLines.push(`The turn failed with: ${redactLessonText(episode.stopReason)}.`);
		bodyLines.push(stopReasonGuidance(episode.stopReason));
	}
	bodyLines.push(
		"Treat this as a signal to slow down, verify each step, and not repeat the same failed action.",
	);
	return {
		name: `avoid-failure-${
			task
				? stableSuffix({
						task,
						cwdDigest,
						toolSchemaDigest: toolSchemaDigest ?? "",
						failedTools: [...sig.failedTools].sort(),
						failedChecks: [...sig.failedChecks].sort(),
						stopClass: sig.stopClass,
					})
				: episodeSuffix || "episode"
		}`,
		kind,
		description: task
			? `Failure evidence for: ${task.slice(0, 120)}`
			: "A failure/blocked episode — what to avoid next time",
		tags: [...new Set([...sig.negativeTags, ...taskTags])],
		body: bodyLines.join("\n\n"),
		provenance: {
			...provenanceBase,
			checks: sig.failedChecks,
			failedTools: sig.failedTools,
		},
		applicability: {
			cwdDigest,
			triggerTokens: [...new Set(taskTags.map((t) => t.replace(/^topic:/, "")).filter(Boolean))],
			requiredChecks: [...new Set(sig.failedChecks)],
			...(toolSchemaDigest ? { toolSchemaDigest } : {}),
			supportingEpisodeIds,
		},
	};
}

/** Episode observer entrypoint: idempotent, safe, never throws into caller. */
export function autoHarnessEpisode(options: {
	home?: string;
	episode: EpisodeOutcome;
	taskContext?: string;
}): { learned: boolean; name: string } | null {
	try {
		if (!options.taskContext?.trim()) return null;
		const derived = deriveLessonFromEpisode(options.episode, options.taskContext);
		if (!derived) return null;
		const result = createAgentLesson({
			home: options.home,
			...derived,
		});
		return {
			learned: result.created || result.strengthened,
			name: result.record.name,
		};
	} catch {
		return null;
	}
}
