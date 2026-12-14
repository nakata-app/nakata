// Turns measured harness gaps into RSI work items.
//
// The RSI cycle (rsi-cycle.ts) verifies a candidate against a frozen proof
// specification, but somebody has to decide *what* to improve. Deciding that from
// vibes is how a self-improvement loop drifts. Here a task exists only when a
// probe over the real gate code fails, and the task carries the probe id so the
// cycle re-checks that same invariant before accepting a candidate.
import { isAbsolute, resolve } from "node:path";
import { existsSync } from "node:fs";
import {
	assertProofPathExists,
	formatBacklogReport,
	hardeningProbes,
	openGaps,
	type HardeningProbe,
} from "./rsi-invariants.ts";
import { validateRsiTasks, type RsiTask } from "./rsi-cycle.ts";

export { formatBacklogReport, hardeningProbes, openGaps, type HardeningProbe };

export type BacklogOptions = {
	maxTasks?: number;
	/** Injection point for tests; the default catalogue reads the real modules. */
	probes?: HardeningProbe[];
	/** File existence check, injectable so a missing proof fails loudly in tests. */
	fileExists?: (path: string) => boolean;
};

/**
 * Derive the bounded RSI backlog. A task carries the probe's own wording only, so
 * nothing from a model, a peer or a diff can inject work here.
 */
export function deriveRsiTasks(options: BacklogOptions = {}): RsiTask[] {
	const maxTasks = options.maxTasks ?? 2;
	const probes = options.probes ?? hardeningProbes();
	const fileExists = options.fileExists ?? ((path: string) => existsSync(resolve(path)));
	const tasks: RsiTask[] = [];
	for (const probe of openGaps(probes)) {
		if (tasks.length >= maxTasks) break;
		if (isAbsolute(probe.proofPath)) throw Error(`RSI_PROOF_PATH_NOT_RELATIVE:${probe.id}`);
		if (fileExists === undefined || options.probes === undefined) assertProofPathExists(probe.proofPath, probe.id);
		else if (!fileExists(probe.proofPath)) throw Error(`RSI_PROOF_PATH_MISSING:${probe.proofPath}`);
		tasks.push({
			id: probe.id,
			goal: `Close the measured gap "${probe.id}": ${probe.invariant} Evidence: ${probe.evidence} The proof file ${probe.proofPath} must pass unchanged, so the invariant cannot be satisfied by editing its own test.`,
			proof: ["bun", "test", probe.proofPath],
			invariant: probe.id,
		});
	}
	if (tasks.length > 0) validateRsiTasks(tasks, Math.max(1, Math.min(maxTasks, 3)));
	return tasks;
}
