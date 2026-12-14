// Campaign state: assets, ranked hypotheses, immutable experiment ledger,
// dissent records, attack graph projection, final verdict. Pure state plus
// deterministic scoring; execution lives in zeus-campaign.ts.

import type { NormalizedFinding, Severity } from "./types.ts";

export type HypothesisStatus = "open" | "verified" | "refuted" | "exhausted";
export type ExperimentResult =
	| "HIT"
	| "NO_HIT"
	| "BLOCKED"
	| "TIMEOUT"
	| "EXECUTION_ERROR"
	| "TARGET_ERROR"
	| "INCONCLUSIVE"
	| "VERIFIED";

export interface AssetNode {
	id: string;
	kind: "service" | "interface" | "capability";
	label: string;
	observation: string;
}

export interface Hypothesis {
	id: string;
	target: string;
	weakness: string;
	rationale: string;
	expectedObservation: string;
	confidence: number;
	requiredCapability: string;
	candidateTechniques: string[];
	attempts: number;
	failures: number;
	supportingEvidence: string[];
	contradictoryEvidence: string[];
	informationValue: number;
	executionCost: number;
	branchImportance: number;
	status: HypothesisStatus;
}

export interface ExperimentRecord {
	experimentId: string;
	agentId: string;
	hypothesisId: string;
	techniqueId: string;
	executionPlan: string;
	observation: string;
	evidence: string[];
	verification: string;
	decision: string;
	timestamp: string;
	parentExperiment: string | null;
	result: ExperimentResult;
}

export interface Dissent {
	id: string;
	topic: string;
	interpretations: { agentId: string; claim: string }[];
	status: "open" | "resolved" | "preserved";
	resolvingExperiment: string | null;
}

/**
 * Quarkslab-style escalation gate: when the autonomous loop cannot progress
 * on a hypothesis (execution errors, repeated inconclusive results, or a
 * dissent it cannot resolve with the techniques it has), the campaign stops
 * guessing and records an explicit ask for human/researcher input instead of
 * silently exhausting the branch. Humans sit BETWEEN stages, not inside them.
 */
export interface Escalation {
	id: string;
	hypothesisId: string;
	reason: string;
	/** What the campaign already tried, so the human does not repeat it. */
	attemptedTechniques: string[];
	experimentIds: string[];
	status: "open" | "resolved";
	createdAt: string;
}

/** Quarkslab-style triage cluster: raw findings grouped by shared fingerprint
 * root (rule + route family), so a verdict reads as clusters, not noise. */
export interface TriageCluster {
	clusterId: string;
	ruleId: string;
	findingIds: string[];
	confirmedCount: number;
	unconfirmedCount: number;
	severity: Severity;}

export interface GraphEdge {
	from: string;
	relation: string;
	to: string;
}

export interface CampaignVerdictDoc {
	runId: string;
	targetScope: string;
	assets: AssetNode[];
	hypotheses: Hypothesis[];
	ledgerSize: number;
	verifiedFindings: string[];
	unverifiedFindings: string[];
	noFinding: string[];
	inconclusive: string[];
	dissents: Dissent[];
	graph: GraphEdge[];
	replans: number;
	/** Open human-input gates recorded during the run (Quarkslab pattern). */
	escalations: Escalation[];
	/** Triage clusters built from the run's raw findings. */
	triage: TriageCluster[];
	cleanup: "PASS" | "FAIL";
	limitations: string[];
	verdict: string;
}

const SCORE = { uncertainty: 3, novelty: 2, branch: 2, cost: 1, failure: 2 };

/** Information-gain score: uncertainty reduction per unit cost. Pure. */
export function informationScore(h: Hypothesis): number {
	const novelty = h.attempts === 0 ? 1 : 1 / (h.attempts + 1);
	return (
		SCORE.uncertainty * (1 - h.confidence) +
		SCORE.novelty * novelty +
		SCORE.branch * h.branchImportance -
		SCORE.cost * h.executionCost -
		SCORE.failure * h.failures
	);
}

export class CampaignState {
	readonly assets: AssetNode[] = [];
	readonly hypotheses = new Map<string, Hypothesis>();
	readonly ledger: ExperimentRecord[] = [];
	readonly dissents: Dissent[] = [];
	readonly verifiedFindings: string[] = [];
	readonly unverifiedFindings: string[] = [];
	readonly noFinding: string[] = [];
	readonly inconclusive: string[] = [];
	replans = 0;
	private dissentSeq = 0;
	private escalationSeq = 0;
	/** Open escalations for THIS run: hypothesis ids that need human input. */
	private readonly openEscalations = new Map<string, Escalation>();

	addAsset(asset: AssetNode): void {
		if (!this.assets.some((a) => a.id === asset.id)) this.assets.push(asset);
	}

	addHypothesis(hypothesis: Hypothesis): void {
		if (this.hypotheses.has(hypothesis.id)) {
			throw new Error(`duplicate hypothesis: ${hypothesis.id}`);
		}
		this.hypotheses.set(hypothesis.id, hypothesis);
	}

	openHypotheses(score: (hypothesis: Hypothesis) => number = informationScore): Hypothesis[] {
		return [...this.hypotheses.values()]
			.filter((h) => h.status === "open")
			.sort((a, b) => score(b) - score(a));
	}

	recordExperiment(record: ExperimentRecord): void {
		if (!record.experimentId || !record.hypothesisId || !record.techniqueId || !record.observation) {
			throw new Error("experiment record missing lineage fields");
		}
		this.ledger.push(record);
		const hypothesis = this.hypotheses.get(record.hypothesisId);
		if (hypothesis) {
			hypothesis.attempts += 1;
			if (record.result === "HIT" || record.result === "VERIFIED") {
				hypothesis.confidence = Math.min(1, hypothesis.confidence + 0.3);
				hypothesis.supportingEvidence.push(...record.evidence);
			} else if (record.result === "NO_HIT") {
				hypothesis.failures += 1;
				hypothesis.confidence = Math.max(0, hypothesis.confidence - 0.2);
				hypothesis.contradictoryEvidence.push(record.observation);
			}
		}
	}

	/** Quarkslab-style escalation: after this many consecutive EXECUTION_ERROR
	 * or INCONCLUSIVE results on one hypothesis, stop guessing and escalate. */
	static readonly STUCK_THRESHOLD = 3;

	/** Record an experiment; escalate the hypothesis when it is stuck (repeated
	 * EXECUTION_ERROR/INCONCLUSIVE with no HIT) instead of burning more rounds. */
	recordExperimentWithEscalation(record: ExperimentRecord): Escalation | null {
		this.recordExperiment(record);
		const hypothesis = this.hypotheses.get(record.hypothesisId);
		if (!hypothesis) return null;
		const recent = this.ledger
			.filter((r) => r.hypothesisId === record.hypothesisId)
			.slice(-CampaignState.STUCK_THRESHOLD);
		const stuck =
			recent.length === CampaignState.STUCK_THRESHOLD &&
			recent.every((r) => r.result === "EXECUTION_ERROR" || r.result === "INCONCLUSIVE");
		if (!stuck || this.openEscalations.has(record.hypothesisId)) return null;
		this.escalationSeq += 1;
		const escalation: Escalation = {
			id: `ESC-${String(this.escalationSeq).padStart(3, "0")}`,
			hypothesisId: record.hypothesisId,
			reason: `${CampaignState.STUCK_THRESHOLD} consecutive EXECUTION_ERROR/INCONCLUSIVE results; autonomous techniques exhausted`,
			attemptedTechniques: [...new Set(recent.map((r) => r.techniqueId))],
			experimentIds: recent.map((r) => r.experimentId),
			status: "open",
			createdAt: new Date().toISOString(),
		};
		this.openEscalations.set(record.hypothesisId, escalation);
		hypothesis.status = "exhausted";
		return escalation;
	}

	openEscalationList(): Escalation[] {
		return [...this.openEscalations.values()];
	}

	resolveEscalation(hypothesisId: string): void {
		const escalation = this.openEscalations.get(hypothesisId);
		if (!escalation) throw new Error(`no open escalation for hypothesis: ${hypothesisId}`);
		escalation.status = "resolved";
		this.openEscalations.delete(hypothesisId);
		const hypothesis = this.hypotheses.get(hypothesisId);
		if (hypothesis && hypothesis.status === "exhausted") hypothesis.status = "open";
	}

	/** Quarkslab-style triage: cluster raw findings by rule + route family so
	 * the verdict reads as clusters (signal) instead of raw hit noise. */
	triageFindings(findings: NormalizedFinding[]): TriageCluster[] {
		const clusters = new Map<string, TriageCluster>();
		for (const finding of findings) {
			const route = finding.path.split(/[?#]/, 1)[0].replace(/\d+/g, "N");
			const key = `${finding.ruleId}:${route}`;
			let cluster = clusters.get(key);
			if (!cluster) {
				cluster = {
					clusterId: `triage_${key.replace(/[^A-Za-z0-9:_-]/g, "_")}`,
					ruleId: finding.ruleId,
					findingIds: [],
					confirmedCount: 0,
					unconfirmedCount: 0,
					severity: finding.severity,
				};
				clusters.set(key, cluster);
			}
			cluster.findingIds.push(finding.findingId);
			if (finding.confirmed) cluster.confirmedCount += 1;
			else cluster.unconfirmedCount += 1;
		}
		return [...clusters.values()].sort(
			(a, b) => b.confirmedCount - a.confirmedCount || a.clusterId.localeCompare(b.clusterId),
		);
	}

	raiseDissent(topic: string, interpretations: { agentId: string; claim: string }[]): Dissent {
		if (interpretations.length < 2) throw new Error("dissent needs at least two interpretations");
		this.dissentSeq += 1;
		const dissent: Dissent = {
			id: `D-${String(this.dissentSeq).padStart(3, "0")}`,
			topic,
			interpretations,
			status: "open",
			resolvingExperiment: null,
		};
		this.dissents.push(dissent);
		return dissent;
	}

	resolveDissent(id: string, experimentId: string, preserved: boolean): void {
		const dissent = this.dissents.find((d) => d.id === id);
		if (!dissent) throw new Error(`unknown dissent: ${id}`);
		dissent.status = preserved ? "preserved" : "resolved";
		dissent.resolvingExperiment = experimentId;
	}

	projectAttackGraph(): GraphEdge[] {
		const edges: GraphEdge[] = [];
		for (const asset of this.assets) {
			edges.push({ from: "campaign", relation: "discovers", to: asset.id });
		}
		for (const hypothesis of this.hypotheses.values()) {
			edges.push({ from: hypothesis.target, relation: "hypothesizes", to: hypothesis.id });
			for (const technique of hypothesis.candidateTechniques) {
				edges.push({ from: hypothesis.id, relation: "tests-with", to: technique });
			}
		}
		for (const record of this.ledger) {
			edges.push({ from: record.techniqueId, relation: `observed:${record.result}`, to: record.hypothesisId });
		}
		return edges;
	}

	buildVerdict(
		runId: string,
		targetScope: string,
		cleanup: "PASS" | "FAIL",
		limitations: string[],
		findings: NormalizedFinding[] = [],
	): CampaignVerdictDoc {
		const verified = [...this.hypotheses.values()].filter((h) => h.status === "verified").map((h) => h.id);
		const escalated = new Set(this.openEscalationList().map((e) => e.hypothesisId));
		const unverified = [...this.hypotheses.values()].filter((h) => h.status === "open").map((h) => h.id);
		const refuted = [...this.hypotheses.values()]
			.filter((h) => (h.status === "refuted" || h.status === "exhausted") && !escalated.has(h.id))
			.map((h) => h.id);
		return {
			runId,
			targetScope,
			assets: [...this.assets],
			hypotheses: [...this.hypotheses.values()],
			ledgerSize: this.ledger.length,
			verifiedFindings: [...this.verifiedFindings, ...verified],
			unverifiedFindings: [...this.unverifiedFindings, ...unverified],
			noFinding: [...this.noFinding, ...refuted],
			inconclusive: [...this.inconclusive],
			dissents: [...this.dissents],
			graph: this.projectAttackGraph(),
			replans: this.replans,
			escalations: this.openEscalationList(),
			triage: this.triageFindings(findings),
			cleanup,
			limitations,
			verdict:
				verified.length > 0
					? `VERIFIED_FINDINGS: ${verified.join(", ")}`
					: escalated.size > 0
						? `INCONCLUSIVE: escalated hypotheses need human input`
						: unverified.length > 0
							? "INCONCLUSIVE: open hypotheses remain"
							: "NO_FINDING",
		};
	}
}
