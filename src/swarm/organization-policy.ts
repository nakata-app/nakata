import { planCommunication, type CommunicationMode, type CommunicationOutcome } from "./communication-policy.ts";

export type CollaborationPhase =
	| "explore"
	| "challenge"
	| "repair"
	| "synthesize"
	| "verify";

export type OrganizationTopology =
	| "direct"
	| "parallel-discovery"
	| "challenge-repair"
	| "research-synthesis";

export interface OrganizationOutcome {
	topology: OrganizationTopology;
	taskClass: string;
	success: boolean;
	/** Runtime cost proxy in milliseconds; lower is better for equal evidence. */
	cost: number;
	/** Actual peak concurrent participants when known. */
	participants?: number;
	taskCount?: number;
	recognition: boolean;
	verification: boolean;
	communicationMode?: CommunicationMode;
	discoveries?: number;
	novelContributions?: number;
	communicationCostMs?: number;
}

export interface OrganizationInput {
	taskCount: number;
	writeTaskCount: number;
	uncertainty: number;
	risk: number;
	taskClass?: string;
	prior?: readonly OrganizationOutcome[];
	feedbackClarity?: number;
	informationReusePotential?: number;
	computeBudget?: number;
}

export interface OrganizationPlan {
	topology: OrganizationTopology;
	phases: CollaborationPhase[];
	roles: string[];
	maxParticipants: number;
	reason: string;
	communication?: ReturnType<typeof planCommunication>;
}

function historicalScore(
	topology: OrganizationTopology,
	rows: readonly OrganizationOutcome[],
	taskClass?: string,
): number {
	const scoped = taskClass
		? rows.filter((row) => row.taskClass === taskClass)
		: rows;
	const same = scoped.filter((row) => row.topology === topology);
	if (same.length < 2) return 0;
	const success =
		same.filter((row) => row.success && row.verification).length / same.length;
	const recognition =
		same.filter((row) => row.recognition).length / same.length;
	const cost = same.reduce((sum, row) => sum + row.cost, 0) / same.length;
	const participantRows = same.filter((row) => row.participants !== undefined);
	const participants = participantRows.length
		? participantRows.reduce((sum, row) => sum + (row.participants ?? 0), 0) / participantRows.length
		: 0;
	return success * 0.7 +
		recognition * 0.2 -
		Math.min(0.1, cost / 100000) -
		Math.min(0.08, participants * 0.01);
}

function learnedParticipation(
	plan: OrganizationPlan,
	input: OrganizationInput,
	rows: readonly OrganizationOutcome[],
): OrganizationPlan {
	const successful = rows.filter((row) =>
		row.topology === plan.topology &&
		(!input.taskClass || row.taskClass === input.taskClass) &&
		row.success &&
		row.verification &&
		row.participants !== undefined,
	);
	if (successful.length < 2) return plan;
	const average = successful.reduce((sum, row) => sum + (row.participants ?? 0), 0) / successful.length;
	const maxParticipants = Math.max(1, Math.min(input.taskCount, Math.round(average)));
	return {
		...plan,
		maxParticipants,
		reason: plan.reason + "; participation cap learned from verified history",
	};
}

function withCommunication(plan: OrganizationPlan, input: OrganizationInput): OrganizationPlan {
	const communicationHistory: CommunicationOutcome[] = (input.prior ?? [])
		.filter((row) => row.communicationMode !== undefined)
		.map((row) => ({
			mode: row.communicationMode!,
			taskClass: row.taskClass,
			success: row.success,
			verification: row.verification,
			recognition: row.recognition,
			discoveries: row.discoveries ?? 0,
			novelContributions: row.novelContributions ?? 0,
			communicationCostMs: row.communicationCostMs ?? 0,
		}));
	return {
		...plan,
		communication: planCommunication({
			taskCount: input.taskCount,
			uncertainty: input.uncertainty,
			risk: input.risk,
			topology: plan.topology,
			prior: communicationHistory,
			...(input.taskClass ? { taskClass: input.taskClass } : {}),
			...(input.feedbackClarity !== undefined ? { feedbackClarity: input.feedbackClarity } : {}),
			...(input.informationReusePotential !== undefined ? { informationReusePotential: input.informationReusePotential } : {}),
			...(input.computeBudget !== undefined ? { computeBudget: input.computeBudget } : {}),
		}),
	};
}

export function planOrganization(input: OrganizationInput): OrganizationPlan {
	if (
		input.taskCount < 1 ||
		input.writeTaskCount < 0 ||
		input.writeTaskCount > input.taskCount
	) {
		throw new Error("invalid organization input");
	}
	const prior = input.prior ?? [];
	if (
		input.taskCount === 1 &&
		input.uncertainty < 0.35 &&
		input.risk < 0.5
	) {
		return withCommunication(learnedParticipation({
			topology: "direct",
			phases: ["verify"],
			roles: ["worker", "verifier"],
			maxParticipants: 1,
			reason: "simple low-uncertainty work uses the smallest team",
		}, input, prior), input);
	}

	const candidates: OrganizationPlan[] = [
		{
			topology: "parallel-discovery",
			phases: ["explore", "synthesize", "verify"],
			roles: ["explorer", "explorer", "synthesizer", "verifier"],
			maxParticipants: input.taskCount,
			reason: "independent discovery can fan out before synthesis",
		},
		{
			topology: "challenge-repair",
			phases: ["explore", "challenge", "repair", "verify"],
			roles: ["analyst", "challenger", "repairer", "verifier"],
			maxParticipants: input.taskCount,
			reason: "high uncertainty or risk benefits from counterexample-driven repair",
		},
		{
			topology: "research-synthesis",
			phases: ["explore", "challenge", "synthesize", "verify"],
			roles: ["researcher", "researcher", "critic", "synthesizer", "verifier"],
			maxParticipants: input.taskCount,
			reason: "broad read-heavy work benefits from diverse evidence and synthesis",
		},
	];

	let preferred = candidates[0]!;
	if (input.risk >= 0.65 || input.uncertainty >= 0.7) {
		preferred = candidates[1]!;
	} else if (input.writeTaskCount === 0 && input.taskCount >= 4) {
		preferred = candidates[2]!;
	}
	const preferredValue = historicalScore(preferred.topology, prior, input.taskClass);
	let best = preferred;
	let bestValue = preferredValue;
	for (const plan of candidates) {
		const value = historicalScore(plan.topology, prior, input.taskClass);
		if (value > bestValue) {
			best = plan;
			bestValue = value;
		}
	}
	if (bestValue > preferredValue + 0.12) {
		return withCommunication(learnedParticipation({
			...best,
			reason: best.reason + "; selected by verified organization history",
		}, input, prior), input);
	}
	return withCommunication(learnedParticipation(preferred, input, prior), input);
}

export function organizationLearningSummary(rows: readonly OrganizationOutcome[]) {
	const topologies: OrganizationTopology[] = ["direct", "parallel-discovery", "challenge-repair", "research-synthesis"];
	return Object.fromEntries(topologies.map((topology) => {
		const matching = rows.filter((row) => row.topology === topology);
		return [topology, {
			runs: matching.length,
			verifiedSuccessRate: matching.length ? matching.filter((row) => row.success && row.verification).length / matching.length : 0,
			recognitionRate: matching.length ? matching.filter((row) => row.recognition).length / matching.length : 0,
			avgCost: matching.length ? matching.reduce((sum, row) => sum + row.cost, 0) / matching.length : 0,
			avgParticipants: matching.length
				? matching.reduce((sum, row) => sum + (row.participants ?? 0), 0) / matching.length
				: 0,
		}];
	}));
}


export function communicationLearningSummary(rows: readonly OrganizationOutcome[]) {
	const modes: CommunicationMode[] = ["single", "independent", "communicating", "structured"];
	return Object.fromEntries(modes.map((mode) => {
		const matching = rows.filter((row) => row.communicationMode === mode);
		return [mode, {
			runs: matching.length,
			verifiedSuccessRate: matching.length
				? matching.filter((row) => row.success && row.verification).length / matching.length
				: 0,
			recognitionRate: matching.length
				? matching.filter((row) => row.recognition).length / matching.length
				: 0,
			avgDiscoveries: matching.length
				? matching.reduce((sum, row) => sum + (row.discoveries ?? 0), 0) / matching.length
				: 0,
			avgNovelContributions: matching.length
				? matching.reduce((sum, row) => sum + (row.novelContributions ?? 0), 0) / matching.length
				: 0,
			avgCommunicationMs: matching.length
				? matching.reduce((sum, row) => sum + (row.communicationCostMs ?? 0), 0) / matching.length
				: 0,
		}];
	}));
}
