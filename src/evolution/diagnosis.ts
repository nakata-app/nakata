import { createHash } from "node:crypto";
import type { EpisodeOutcome } from "./types.ts";

export type DiagnosticKind =
	| "perception"
	| "planning"
	| "reasoning"
	| "generation"
	| "execution"
	| "harness"
	| "artifact"
	| "recognition"
	| "verification"
	| "organization"
	| "tool"
	| "efficiency";

export interface DiagnosticProbability {
	kind: DiagnosticKind;
	probability: number;
}

export interface DiagnosticAssessment {
	id: string;
	episodeId: string;
	symptom: string;
	primary: DiagnosticKind;
	probabilities: DiagnosticProbability[];
	directEvidence: string[];
	counterEvidence: string[];
	alternatives: DiagnosticKind[];
	confidence: number;
}

const kinds: DiagnosticKind[] = [
	"perception", "planning", "reasoning", "generation", "execution", "harness",
	"artifact", "recognition", "verification", "organization", "tool", "efficiency",
];
const clamp = (value: number): number => Math.max(0, Math.min(1, value));

function stableId(episodeId: string, symptom: string): string {
	return "diag-" + createHash("sha256").update(episodeId + "\0" + symptom).digest("hex").slice(0, 16);
}
function add(weights: Map<DiagnosticKind, number>, kind: DiagnosticKind, amount: number): void {
	weights.set(kind, (weights.get(kind) ?? 0) + Math.max(0, amount));
}
function normalize(weights: Map<DiagnosticKind, number>): DiagnosticProbability[] {
	const total = [...weights.values()].reduce((sum, value) => sum + value, 0) || 1;
	return kinds
		.map((kind) => ({ kind, probability: (weights.get(kind) ?? 0) / total }))
		.filter((row) => row.probability > 0)
		.sort((a, b) => b.probability - a.probability || a.kind.localeCompare(b.kind));
}
function keywordWeights(text: string, weights: Map<DiagnosticKind, number>): void {
	// Fold Turkish dotted/dotless i and combining marks without losing ASCII keywords.
	const lower = text.normalize("NFKD").replace(/ı/g, "i").replace(/\p{M}/gu, "").toLowerCase();
	if (/\b(image|vision|visual|screenshot|ocr|diagram|figure|perceiv|misread)\b|gorsel|ekran goruntusu/.test(lower)) add(weights, "perception", 3.2);
	if (/\b(plan|planning|scope|decompos|strategy|wrong approach)\b|planlama|strateji|kapsam/.test(lower)) add(weights, "planning", 3);
	if (/\b(reason|infer|logic|contradict|assumption)\b|mantik|cikarim|varsayim/.test(lower)) add(weights, "reasoning", 2.8);
	if (/\b(generate|generation|empty result|no output|failed to produce)\b|bos yanit|cikti uretmedi/.test(lower)) add(weights, "generation", 2.8);
	if (/\b(timeout|abort|race|crash|process|execution|spawn|deadlock)\b|zaman asimi|iptal|coktu|yaris durumu/.test(lower)) add(weights, "execution", 2.6);
	if (/\b(harness|context|orchestrat|scheduler|runtime|provider turn)\b|baglam|orkestrasyon|oturum/.test(lower)) add(weights, "harness", 2.6);
	if (/\b(pptx|docx|pdf|artifact|editable|connector|layout|render|structure|overflow|font)\b/.test(lower)) add(weights, "artifact", 2);
	if (/\b(select|recogniz|rank|router|picked wrong|chose wrong)\b/.test(lower)) add(weights, "recognition", 1.5);
	if (/\b(verify|verification|check|assert|test|regression|evidence)\b|dogrulama|regresyon|kanit/.test(lower)) add(weights, "verification", 3.2);
	if (/\b(swarm|agent team|organization|topology|collaborat|communication)\b/.test(lower)) add(weights, "organization", 1.6);
	if (/\b(tool|bash|grep|read|write|edit|api)\b|arac|komut/.test(lower)) add(weights, "tool", 3.2);
	if (/\b(slow|latency|waste|repeated|duplicate|cost|token|idle)\b|yavas|gecikme|tekrar|maliyet/.test(lower)) add(weights, "efficiency", 3.2);
	// These are provider/harness failures, not evidence of a generation defect.
	if (/\b(429|503|529|rate[ -]?limit|quota|overload(?:ed)?|context_length_exceeded|context window|prompt is too long|too many tokens|cache[ -]?break)\b|model su anda dolu/.test(lower)) {
		add(weights, "harness", 6);
		add(weights, "efficiency", 2.4);
		add(weights, "execution", 1.4);
	}
	if (/\b(stream(?:ing)? stall(?:ed)?|hung connection|connection hung|stream timeout)\b/.test(lower)) {
		add(weights, "harness", 5);
		add(weights, "execution", 3);
		add(weights, "efficiency", 1.6);
	}
	if (/\b(reasoning loop|continuation loop|doom loop|tool loop|oscillat\w*|empty poll)\b|sonsuz dongu|dongu/.test(lower)) {
		add(weights, "reasoning", 6);
		add(weights, "efficiency", 4);
	}
}

export function diagnoseEpisode(episode: EpisodeOutcome): DiagnosticAssessment {
	const weights = new Map<DiagnosticKind, number>();
	const directEvidence: string[] = [];
	const counterEvidence: string[] = [];
	const stopReason = episode.stopReason?.trim() || "unspecified stop";
	keywordWeights(stopReason, weights);

	const failedToolCounts = new Map<string, { name: string; count: number }>();
	for (const tool of episode.toolTrace) {
		if (!tool.isError) continue;
		const fingerprint = tool.name + ":" + tool.inputHash;
		const count = (failedToolCounts.get(fingerprint)?.count ?? 0) + 1;
		failedToolCounts.set(fingerprint, { name: tool.name, count });
		const organization = /^(?:Swarm|Agent|Workflow|Zeus|Fleet|Nest)/i.test(tool.name);
		// The first failure can indicate a broken tool; unchanged retries indicate
		// a decision/control-loop failure and must not outvote that evidence.
		add(weights, organization ? "organization" : "tool", count === 1 ? (organization ? 2.2 : 1.8) : 0.35);
		add(weights, "execution", count === 1 ? 0.7 : 0.15);
		if (count === 1) directEvidence.push(`tool ${tool.name} failed`);
		if (count === 2) directEvidence.push(`retried failing tool ${tool.name} with identical input`);
	}
	for (const { count } of failedToolCounts.values()) {
		if (count < 2) continue;
		add(weights, "efficiency", 1.7 * (count - 1));
		add(weights, "planning", 0.6 + 0.3 * (count - 2));
	}

	const failedChecks = episode.checks.filter((check) => check.status === "failed");
	for (const check of failedChecks) {
		add(weights, "verification", check.required ? 2.5 : 1.2);
		directEvidence.push(`check ${check.name} failed`);
	}
	if (episode.checks.some((check) => check.status === "passed")) counterEvidence.push("at least one check passed");

	if (episode.outcome === "FAILED") {
		add(weights, "generation", 1.4);
		add(weights, "planning", 0.5);
		directEvidence.push("episode outcome is FAILED");
	} else if (episode.outcome === "BLOCKED") {
		add(weights, "reasoning", 1.2);
		add(weights, "planning", 1);
		add(weights, "execution", 0.6);
		directEvidence.push("episode outcome is BLOCKED");
	} else {
		counterEvidence.push("episode reached a non-failure outcome");
	}

	const totalTools = episode.toolTrace.length;
	const uniqueTools = new Set(episode.toolTrace.map((tool) => tool.name + ":" + tool.inputHash)).size;
	const repeated = totalTools - uniqueTools;
	if (totalTools >= 4 && repeated / totalTools >= 0.35) {
		add(weights, "efficiency", 2 + repeated / totalTools);
		directEvidence.push(`${repeated}/${totalTools} tool calls repeated the same tool/input fingerprint`);
	}

	if (episode.mutations.length === 0 && episode.outcome === "FAILED" && failedChecks.length === 0) {
		add(weights, "planning", 1);
		add(weights, "generation", 1);
		directEvidence.push("failed without a recorded workspace mutation or failed check");
	}
	if (episode.mutations.length > 0 && failedChecks.length > 0) {
		add(weights, "artifact", 0.4);
		add(weights, "verification", 0.5);
	}
	if (weights.size === 0) add(weights, episode.outcome === "VERIFIED" ? "recognition" : "reasoning", 1);

	const probabilities = normalize(weights);
	const primary = probabilities[0]?.kind ?? "reasoning";
	const first = probabilities[0]?.probability ?? 1;
	const second = probabilities[1]?.probability ?? 0;
	const confidence = clamp(0.45 + Math.max(0, first - second) * 0.8 + Math.min(0.2, directEvidence.length * 0.04));
	const symptom = episode.outcome + ":" + stopReason.slice(0, 200);
	return {
		id: stableId(episode.episodeId, symptom),
		episodeId: episode.episodeId,
		symptom,
		primary,
		probabilities,
		directEvidence: [...new Set(directEvidence)].slice(0, 12),
		counterEvidence: [...new Set(counterEvidence)].slice(0, 8),
		alternatives: probabilities.slice(1, 4).map((row) => row.kind),
		confidence,
	};
}

export function diagnosticProbability(assessment: DiagnosticAssessment, kind: DiagnosticKind): number {
	return assessment.probabilities.find((row) => row.kind === kind)?.probability ?? 0;
}
