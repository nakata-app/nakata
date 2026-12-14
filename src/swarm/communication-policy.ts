import type { OrganizationTopology } from "./organization-policy.ts";

export type CommunicationMode =
	| "single"
	| "independent"
	| "communicating"
	| "structured";

export interface CommunicationOutcome {
	mode: CommunicationMode;
	taskClass: string;
	success: boolean;
	verification: boolean;
	recognition: boolean;
	discoveries: number;
	novelContributions: number;
	communicationCostMs: number;
}

export interface CommunicationInput {
	taskCount: number;
	uncertainty: number;
	risk: number;
	topology: OrganizationTopology;
	taskClass?: string;
	feedbackClarity?: number;
	informationReusePotential?: number;
	computeBudget?: number;
	prior?: readonly CommunicationOutcome[];
}

export interface CommunicationPlan {
	mode: CommunicationMode;
	sharedDiscoveryLimit: number;
	waveSize: number;
	reason: string;
}

function clamp01(value: number | undefined, fallback: number): number {
	const actual = value ?? fallback;
	return Math.max(0, Math.min(1, Number.isFinite(actual) ? actual : fallback));
}

function historicalScore(
	mode: CommunicationMode,
	rows: readonly CommunicationOutcome[],
	taskClass?: string,
): number | null {
	const scoped = rows.filter((row) =>
		row.mode === mode && (!taskClass || row.taskClass === taskClass),
	);
	if (scoped.length < 2) return null;
	const success = scoped.filter((row) => row.success && row.verification).length / scoped.length;
	const recognition = scoped.filter((row) => row.recognition).length / scoped.length;
	const novelty = scoped.reduce(
		(sum, row) => sum + row.novelContributions / Math.max(1, row.discoveries),
		0,
	) / scoped.length;
	const overhead = scoped.reduce((sum, row) => sum + row.communicationCostMs, 0) / scoped.length;
	return success * 0.65 + recognition * 0.2 + novelty * 0.15 - Math.min(0.12, overhead / 120000);
}

export function planCommunication(input: CommunicationInput): CommunicationPlan {
	if (!Number.isInteger(input.taskCount) || input.taskCount < 1) {
		throw new Error("invalid communication task count");
	}
	const feedback = clamp01(input.feedbackClarity, 0.5);
	const reuse = clamp01(input.informationReusePotential, 0.5);
	const compute = clamp01(input.computeBudget, Math.min(1, input.taskCount / 4));
	const prior = input.prior ?? [];

	let mode: CommunicationMode;
	let reason: string;
	if (input.taskCount === 1) {
		mode = "single";
		reason = "one task does not benefit from inter-agent communication";
	} else if (input.topology === "challenge-repair" || input.topology === "research-synthesis") {
		mode = "structured";
		reason = "role dependencies require staged evidence transfer";
	} else if (
		input.taskCount >= 3 &&
		input.uncertainty >= 0.45 &&
		feedback >= 0.55 &&
		reuse >= 0.55 &&
		compute >= 0.5
	) {
		mode = "communicating";
		reason = "open-ended search has enough feedback, reuse potential, and compute for test-time sharing";
	} else {
		mode = "independent";
		reason = "preserve independent diversity when communication benefit is not established";
	}

	const lockedByShape =
		input.taskCount === 1 ||
		input.topology === "challenge-repair" ||
		input.topology === "research-synthesis";
	if (!lockedByShape) {
		const compatible: CommunicationMode[] = ["independent", "communicating"];
		const preferredScore = historicalScore(mode, prior, input.taskClass) ?? 0;
		const learned = compatible
			.map((candidate) => ({
				candidate,
				score: historicalScore(candidate, prior, input.taskClass),
			}))
			.filter((row): row is { candidate: CommunicationMode; score: number } => row.score !== null)
			.sort((a, b) => b.score - a.score || a.candidate.localeCompare(b.candidate))[0];
		if (learned && learned.candidate !== mode && learned.score > preferredScore + 0.12) {
			mode = learned.candidate;
			reason += "; overridden by repeated verified communication history";
		}
	}

	const waveSize = mode === "communicating"
		? Math.max(1, Math.min(input.taskCount, Math.ceil(input.taskCount / 2)))
		: mode === "structured"
			? Math.max(1, Math.min(input.taskCount, 2))
			: mode === "single" ? 1 : input.taskCount;
	return {
		mode,
		sharedDiscoveryLimit: mode === "independent" || mode === "single"
			? 0
			: Math.min(64, Math.max(8, input.taskCount * 4)),
		waveSize,
		reason,
	};
}
