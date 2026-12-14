// Attack graph: RECON -> ENUMERATION -> HYPOTHESIS -> SELECTION ->
// EXECUTION -> VERIFY -> EVIDENCE -> RETASK -> DONE. Every transition is
// validated; the pipeline drives one hypothesis against one fixture.

import type { AuditTrail } from "./audit.ts";
import { FixtureCapabilityDiscovery } from "./capability.ts";
import { EvidenceCollector } from "./evidence.ts";
import { normalize } from "./normalize.ts";
import { InProcessAdapter, type SandboxAdapter } from "./sandbox-adapter.ts";
import {
	selectTechniques,
	type TechniqueRegistry,
} from "./technique.ts";
import { runTechnique } from "./technique-runner.ts";
import type { FixtureTarget, NormalizedFinding, ResourceLimits } from "./types.ts";
import { DEFAULT_LIMITS } from "./types.ts";
import { crossCheck } from "./verify.ts";

export type AttackStage =
	| "RECON"
	| "ENUMERATION"
	| "HYPOTHESIS"
	| "SELECTION"
	| "EXECUTION"
	| "CODE_EXECUTION"
	| "VERIFY"
	| "EVIDENCE"
	| "RETASK"
	| "DONE"
	| "FAILED";

const GRAPH: Record<AttackStage, AttackStage[]> = {
	RECON: ["ENUMERATION", "FAILED"],
	ENUMERATION: ["HYPOTHESIS", "FAILED"],
	HYPOTHESIS: ["SELECTION", "FAILED"],
	SELECTION: ["EXECUTION", "FAILED"],
	EXECUTION: ["CODE_EXECUTION", "FAILED"],
	// CODE EXECUTION is technique code running inside OUR sandbox runner
	// under timeout with rollback. It never means code running on a target.
	CODE_EXECUTION: ["VERIFY", "FAILED"],
	VERIFY: ["EVIDENCE", "RETASK", "FAILED"],
	EVIDENCE: ["DONE", "RETASK"],
	RETASK: ["EXECUTION", "FAILED"],
	DONE: [],
	FAILED: [],
};

export function canAttackMove(from: AttackStage, to: AttackStage): boolean {
	return GRAPH[from].includes(to);
}

export interface AttackReport {
	runId: string;
	stages: AttackStage[];
	findings: NormalizedFinding[];
	confirmed: NormalizedFinding[];
	retasks: number;
}

export interface AttackPipelineOptions {
	limits?: ResourceLimits;
	sandbox?: SandboxAdapter;
	maxRetasks?: number;
	/** ruleId -> verifier technique ids. */
	verifyTechniques?: Record<string, string[]>;
	maxRetries?: number;
}

/** Run one hypothesis pipeline against one fixture. Real execution. */
export async function runAttackPipeline(
	techniques: TechniqueRegistry,
	audit: AuditTrail,
	runId: string,
	techniqueId: string,
	fixture: FixtureTarget,
	opts: AttackPipelineOptions = {},
): Promise<AttackReport> {
	const limits = opts.limits ?? DEFAULT_LIMITS;
	const sandbox = opts.sandbox ?? new InProcessAdapter();
	const maxRetasks = opts.maxRetasks ?? 2;
	const verifyMap = opts.verifyTechniques ?? {};
	const stages: AttackStage[] = [];
	const move = (to: AttackStage): void => {
		const from = stages[stages.length - 1];
		if (from !== undefined && !canAttackMove(from, to)) {
			throw new Error(`illegal attack transition ${from} -> ${to}`);
		}
		stages.push(to);
		audit.append(runId, techniqueId, `attack:${to.toLowerCase()}`);
	};

	const collector = new EvidenceCollector();
	const fail = (reason: string): AttackReport => {
		move("FAILED");
		audit.append(runId, techniqueId, "attack:failed", { reason });
		const findings = crossCheck(normalize(collector.list(), limits.maxFindings));
		return { runId, stages, findings, confirmed: findings.filter((f) => f.confirmed), retasks: 0 };
	};

	move("RECON");
	const caps = new FixtureCapabilityDiscovery().discover(fixture);
	move("ENUMERATION");
	const runnable = selectTechniques(techniques, caps);
	move("HYPOTHESIS");
	const primary = runnable.find((t) => t.id === techniqueId);
	if (!primary) return fail("technique-not-runnable");
	move("SELECTION");
	const order = [primary.id, ...(verifyMap[primary.ruleIds[0] ?? ""] ?? [])];
	const usedIds = new Set<string>([primary.id]);
	let retasks = 0;
	let current = primary.id;
	move("EXECUTION");
	for (;;) {
		const attempt = await runTechnique(techniques, sandbox, audit, runId, current, fixture, {
			limits,
			maxRetries: opts.maxRetries ?? 2,
		});
		// The technique's code has now executed inside the sandbox runner.
		move("CODE_EXECUTION");
		for (const hit of attempt.hits) collector.add(current, hit);
		if (attempt.outcome === "error" || attempt.outcome === "timeout") {
			return fail(`execution-${attempt.outcome}`);
		}
		move("VERIFY");
		const checked = crossCheck(normalize(collector.list(), limits.maxFindings));
		if (checked.some((f) => f.confirmed)) {
			move("EVIDENCE");
			move("DONE");
			return { runId, stages, findings: checked, confirmed: checked.filter((f) => f.confirmed), retasks };
		}
		const next = order.find((id) => id !== current && !usedIds.has(id));
		if (!next || retasks >= maxRetasks) {
			move("EVIDENCE");
			move("DONE");
			return { runId, stages, findings: checked, confirmed: [], retasks };
		}
		usedIds.add(next);
		current = next;
		retasks += 1;
		move("RETASK");
		move("EXECUTION");
	}
}
