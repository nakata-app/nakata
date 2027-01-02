import { createHash } from "node:crypto";
import { readEpisodeOutcomes } from "../evolution/store.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";

export type ExecutionStrategy = "explore-first" | "verify-first" | "minimal-change";
export const EXECUTION_STRATEGIES: readonly ExecutionStrategy[] = ["explore-first", "verify-first", "minimal-change"];

export interface StrategyRecommendation {
	readonly strategy: ExecutionStrategy;
	readonly confidence: number;
	readonly sampleSize: number;
	readonly reason: string;
}

function normalizeTask(task: string): string {
	return task.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/ı/g, "i")
		.replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

export function taskFingerprint(task: string): string {
	return createHash("sha256").update(normalizeTask(task)).digest("hex");
}

/** Tool inputs are hashed: classify from ordering and independently recorded checks. */
export function inferExecutionStrategy(episode: EpisodeOutcome): ExecutionStrategy {
	const hasVerification = episode.checks.some((check) => check.status === "passed" || check.status === "failed");
	if (episode.toolTrace.length === 0) {
		return episode.mutations.length > 0 && hasVerification ? "verify-first" : "minimal-change";
	}
	const trace = [...episode.toolTrace].sort((a, b) => a.sequence - b.sequence);
	const toolName = (name: string) => name.toLowerCase().split(/[./:]/).at(-1) ?? "";
	const mutating = new Set(["edit", "write", "multiedit", "applypatch"]);
	const exploring = new Set(["read", "grep", "glob", "ls", "search"]);
	const firstMutation = trace.findIndex((tool) => mutating.has(toolName(tool.name)));
	const beforeMutation = trace.slice(0, firstMutation < 0 ? trace.length : firstMutation);
	const explorationCount = beforeMutation.filter((tool) => exploring.has(toolName(tool.name))).length;
	const explicitCheck = beforeMutation.some((tool) =>
		/^(test|check|typecheck|lint|build|runtests|run_test)$/.test(toolName(tool.name)));
	// Bash may be verification only if a real check was recorded; its input is hashed.
	const earlyShellCheck = hasVerification && explorationCount <= 1 &&
		beforeMutation.some((tool) => ["bash", "shell", "terminal"].includes(toolName(tool.name)));
	if (explicitCheck || earlyShellCheck) return "verify-first";
	if (explorationCount >= 2) return "explore-first";
	if (firstMutation >= 0 && episode.mutations.length <= 2) return "minimal-change";
	if (firstMutation < 0 && hasVerification && explorationCount <= 1) return "verify-first";
	return "minimal-change";
}

const GENERIC_TOKENS = new Set([
	"a", "an", "and", "add", "all", "after", "before", "build", "change", "check", "code",
	"debug", "do", "documentation", "edit", "file", "files", "fix", "for", "from", "in",
	"into", "issue", "js", "jsx", "md", "new", "of", "on", "optimize", "or", "package",
	"patch", "project", "readme", "refactor", "regression", "repair", "run", "script",
	"scripts", "src", "spec", "task", "test", "tests", "the", "to", "ts", "tsx",
	"update", "verify", "with",
]);

function artifactTokens(value: string): Set<string> {
	const expanded = value.replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
		.normalize("NFKD").replace(/\p{M}/gu, "").replace(/ı/g, "i").toLowerCase();
	return new Set(expanded.split(/[^\p{L}\p{N}]+/u)
		.filter((token) => token.length >= 3 && !GENERIC_TOKENS.has(token)));
}

// Ordered like the old regex alternation `tsx?|jsx?|py|go|rs|json|md|css|scss|html|java|kt|swift`
// so prefix matches stay identical: "a.json" resolves to "a.js" (jsx? wins over json).
const PATH_EXTENSIONS: ReadonlyArray<readonly [string, number]> = [
	["tsx", 3], ["ts", 2], ["jsx", 3], ["js", 2], ["py", 2], ["go", 2], ["rs", 2],
	["json", 4], ["md", 2], ["css", 3], ["scss", 4], ["html", 4], ["java", 4],
	["kt", 2], ["swift", 5],
];

function extensionEnd(rest: string): number {
	for (const [ext, length] of PATH_EXTENSIONS) {
		if (rest.startsWith(ext)) return length;
	}
	return -1;
}

/** Greedy per-segment match end of `[...chars]+\.(?:ext)` within one path segment. */
function segmentMatchEnd(segment: string): number {
	for (let dot = segment.length - 2; dot >= 1; dot--) {
		if (segment.charCodeAt(dot) !== 46) continue;
		const extLength = extensionEnd(segment.slice(dot + 1));
		if (extLength > 0) return dot + 1 + extLength;
	}
	return -1;
}

/**
 * Replace the old `(?:[chars]+\/)*[chars]+\.(?:ext)` global regex. That pattern
 * backtracked catastrophically on very long slashless tokens (a 400KB pasted
 * user message never returned from selectStrategyEvidence). This scan walks each
 * maximal path-character run once, keeping the same greedy matches: a path is
 * the chain of non-empty `/` segments up to the last segment that ends in a
 * known extension (a leading non-matching remainder is skipped, and any leftover
 * suffix after the extension is rescanned as a new candidate token).
 */
function pathsIn(value: string): Set<string> {
	const normalized = value.normalize("NFKD").replace(/\p{M}/gu, "").replace(/ı/g, "i").toLowerCase();
	const paths = new Set<string>();
	for (const run of normalized.split(/[^\p{L}\p{N}_.\/-]+/u)) {
		let tail = run;
		while (tail.length > 0) {
			const segments = tail.split("/");
			let index = 0;
			let matched = false;
			while (index < segments.length) {
				const head = segments[index]!;
				if (head === "") {
					index++;
					continue;
				}
				let end = index;
				while (end + 1 < segments.length && segments[end + 1] !== "") end++;
				let hitSegment = -1;
				let hitLength = -1;
				for (let j = index; j <= end; j++) {
					const len = segmentMatchEnd(segments[j]!);
					if (len > 0) {
						hitSegment = j;
						hitLength = len;
					}
				}
				if (hitSegment >= 0) {
					const matchedSegments = segments.slice(index, hitSegment);
					const hit = segments[hitSegment]!.slice(0, hitLength);
					paths.add([...matchedSegments, hit].join("/"));
					const remainder = segments[hitSegment]!.slice(hitLength);
					tail = [...(remainder ? [remainder] : []), ...segments.slice(hitSegment + 1)].join("/");
					matched = true;
					break;
				}
				index = end + 1;
			}
			if (!matched) break;
		}
	}
	return paths;
}

/** Task-side artifacts are identical for every episode; compute them once per query. */
interface TaskArtifacts {
	queryTokens: Set<string>;
	paths: Set<string>;
	bases: Set<string>;
}

function taskArtifacts(task: string): TaskArtifacts {
	const paths = pathsIn(task);
	const bases = new Set<string>();
	for (const path of paths) {
		const base = path.split("/").at(-1);
		if (base && !["index.ts", "index.js", "utils.ts", "test.ts"].includes(base)) bases.add(base);
	}
	return { queryTokens: artifactTokens(task), paths, bases };
}

/** Episode-side artifacts are stable across queries (the store is append-only);
 *  normalize and tokenize each episode once instead of on every turn's scan. */
interface EpisodeArtifacts {
	paths: Set<string>;
	tokens: Set<string>;
}

const episodeArtifactCache = new WeakMap<EpisodeOutcome, EpisodeArtifacts>();

function episodeArtifacts(episode: EpisodeOutcome): EpisodeArtifacts {
	const cached = episodeArtifactCache.get(episode);
	if (cached) return cached;
	const artifacts = [...episode.mutations.map((mutation) => mutation.path),
		...episode.checks.map((check) => check.name)];
	const paths = new Set<string>();
	for (const mutation of episode.mutations) {
		const normalized = mutation.path.normalize("NFKD").replace(/\p{M}/gu, "")
			.replace(/ı/g, "i").toLowerCase().replace(/\\/g, "/");
		paths.add(normalized);
	}
	const computed: EpisodeArtifacts = { paths, tokens: artifactTokens(artifacts.join(" ")) };
	episodeArtifactCache.set(episode, computed);
	return computed;
}

/** Historical task text is not persisted, so semantic transfer uses concrete artifacts only. */
function semanticSimilarity(task: TaskArtifacts, episode: EpisodeOutcome): number {
	const artifacts = episodeArtifacts(episode);
	if (artifacts.tokens.size === 0 && artifacts.paths.size === 0) return 0;
	if (task.queryTokens.size === 0) return 0;
	for (const path of task.paths) {
		const base = path.split("/").at(-1);
		for (const artifactPath of artifacts.paths) {
			if (path === artifactPath || artifactPath.endsWith("/" + path)) return 1;
			if (base && task.bases.has(base) && base === artifactPath.split("/").at(-1)) return 0.95;
		}
	}
	let shared = 0;
	for (const token of task.queryTokens) if (artifacts.tokens.has(token)) shared++;
	if (shared < 2 || artifacts.tokens.size === 0) return 0;
	const queryCoverage = shared / task.queryTokens.size;
	const evidenceCoverage = shared / artifacts.tokens.size;
	return queryCoverage >= 0.5 && evidenceCoverage >= 0.5
		? Math.min(queryCoverage, evidenceCoverage) : 0;
}

export interface StrategyEvidence {
	readonly matched: readonly EpisodeOutcome[];
	readonly verified: readonly EpisodeOutcome[];
	readonly transferred: boolean;
	readonly similarity: number;
}

/** Preserve exact fingerprint priority; only verified-empty exact histories can transfer. */
export function selectStrategyEvidence(task: string, episodes: readonly EpisodeOutcome[]): StrategyEvidence | null {
	const eligible = episodes.filter((episode) =>
		episode.outcome === "VERIFIED" || episode.outcome === "FAILED" || episode.outcome === "BLOCKED");
	const fingerprint = taskFingerprint(task);
	const exact = eligible.filter((episode) => episode.taskFingerprint === fingerprint);
	const exactVerified = exact.filter((episode) => episode.outcome === "VERIFIED");
	if (exactVerified.length > 0) {
		return { matched: exact, verified: exactVerified, transferred: false, similarity: 1 };
	}
	const taskView = taskArtifacts(task);
	const candidates = eligible.filter((episode) => episode.outcome === "VERIFIED")
		.map((episode) => ({ episode, similarity: semanticSimilarity(taskView, episode) }))
		.filter((candidate) => candidate.similarity > 0);
	if (candidates.length === 0) return null;
	const bestSimilarity = Math.max(...candidates.map((candidate) => candidate.similarity));
	// Bring along failures from the same historical task fingerprint, even with no artifacts.
	const related = candidates.filter((candidate) => candidate.similarity >= bestSimilarity - 0.1);
	const fingerprints = new Set(related.map((candidate) => candidate.episode.taskFingerprint)
		.filter((value): value is string => typeof value === "string"));
	const directlyMatched = new Set(related.map((candidate) => candidate.episode.episodeId));
	const matched = eligible.filter((episode) =>
		(episode.taskFingerprint !== undefined && fingerprints.has(episode.taskFingerprint)) ||
		directlyMatched.has(episode.episodeId));
	const verified = matched.filter((episode) => episode.outcome === "VERIFIED");
	return verified.length > 0
		? { matched, verified, transferred: true, similarity: bestSimilarity } : null;
}

export interface StrategyScore {
	readonly policy: ExecutionStrategy;
	readonly reliability: number;
	readonly verifiedCount: number;
	readonly attemptCount: number;
	readonly avgTokens: number | null;
	readonly avgDurationMs: number | null;
}

export function rankExecutionStrategies(matched: readonly EpisodeOutcome[]): StrategyScore[] {
	const window = matched.slice(-20);
	const scores = EXECUTION_STRATEGIES.map((policy): StrategyScore => {
		const attempts = window.filter((episode) =>
			(episode.strategy ?? inferExecutionStrategy(episode)) === policy);
		let successes = 0;
		let total = 0;
		for (const [index, episode] of attempts.entries()) {
			const weight = 0.7 + 0.3 * (index + 1) / attempts.length;
			total += weight;
			if (episode.outcome === "VERIFIED") successes += weight;
		}
		const verified = attempts.filter((episode) => episode.outcome === "VERIFIED");
		const tokens = verified.map((episode) => episode.tokens.input + episode.tokens.output)
			.filter((value) => Number.isFinite(value) && value > 0);
		const durations = verified.map((episode) => episode.durationMs)
			.filter((value) => Number.isFinite(value) && value > 0);
		const average = (values: number[]) => values.length > 0
			? values.reduce((sum, value) => sum + value, 0) / values.length : null;
		// Recency-weighted Laplace reliability plus verified-support signal.
		const ratio = (1 + successes) / (2 + total);
		const support = 0.85 + 0.15 * (1 - Math.exp(-successes));
		return { policy, reliability: attempts.length > 0 ? ratio * support : 0.4,
			verifiedCount: verified.length, attemptCount: attempts.length,
			avgTokens: average(tokens), avgDurationMs: average(durations) };
	});
	// Quantized reliability bands give a transitive, deterministic ranking.
	// Efficiency only breaks near-ties within the same 2.5-point band.
	return scores.sort((a, b) => {
		const reliabilityBand = Math.round(b.reliability / 0.025) - Math.round(a.reliability / 0.025);
		if (reliabilityBand !== 0) return reliabilityBand;
		const aTokens = a.avgTokens ?? Number.POSITIVE_INFINITY;
		const bTokens = b.avgTokens ?? Number.POSITIVE_INFINITY;
		if (aTokens !== bTokens) return aTokens - bTokens;
		const aDuration = a.avgDurationMs ?? Number.POSITIVE_INFINITY;
		const bDuration = b.avgDurationMs ?? Number.POSITIVE_INFINITY;
		if (aDuration !== bDuration) return aDuration - bDuration;
		if (a.reliability !== b.reliability) return b.reliability - a.reliability;
		return EXECUTION_STRATEGIES.indexOf(a.policy) - EXECUTION_STRATEGIES.indexOf(b.policy);
	});
}

export function recommendExecutionStrategy(options: {
	home: string;
	task: string;
}): StrategyRecommendation | null {
	let episodes: EpisodeOutcome[];
	try {
		episodes = readEpisodeOutcomes({ home: options.home });
	} catch {
		return null;
	}
	const evidence = selectStrategyEvidence(options.task, episodes);
	if (!evidence) return null;
	const best = rankExecutionStrategies(evidence.matched)[0]!;
	const confidence = Math.min(0.95, best.reliability) * (evidence.transferred ? 0.85 : 1);
	return {
		strategy: best.policy,
		confidence,
		sampleSize: evidence.verified.length,
		reason: best.verifiedCount + "/" + best.attemptCount + " recent " + best.policy +
			" runs verified; recency-weighted reliability " + Math.round(best.reliability * 100) + "% " +
			(evidence.transferred
				? "(similarity-transferred artifact evidence, match " + Math.round(evidence.similarity * 100) + "%, confidence discounted)"
				: "(exact task fingerprint evidence)"),
	};
}

export function strategyPrompt(recommendation: StrategyRecommendation): string {
	const instruction = recommendation.strategy === "explore-first"
		? "Start by building a compact map of the relevant files and dependencies before editing."
		: recommendation.strategy === "verify-first"
			? "Establish the acceptance checks early, then make the smallest change that can satisfy them and run those checks."
			: "Prefer the smallest targeted change; avoid broad refactors unless evidence requires them.";
	return [
		"# Learned execution strategy",
		"A bounded history of " + recommendation.sampleSize + " independently verified relevant runs favors **" +
			recommendation.strategy + "** (confidence " + Math.round(recommendation.confidence * 100) + "%).",
		instruction,
		"This is advisory evidence, not authority. Current repository state and current verification results override it.",
	].join("\n\n");
}
