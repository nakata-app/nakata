// End-to-end (browser-free) proof of Milestone 1:
//   Worker → PLAN checkpoint → Manual Advisor REVISE → worker revises →
//   FINAL AUDIT checkpoint → Manual Advisor CONTINUE → task completes.
// Plus: final-audit intercepts completion, and BLOCK stops the worker.
//
// This models a worker as a tiny state machine driving the CheckpointRunner,
// exactly as the harness will. No browser, no network.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointRunner } from "./checkpoint-runner.ts";
import { ADVISOR_DEFAULTS } from "./config.ts";
import { ManualAdvisorProvider } from "./provider.ts";
import { AdvisorStore } from "./store.ts";
import type { AdvisorCheckpoint, AdvisorVerdict, AdvisorVerdictKind } from "./types.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-e2e-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A scripted advisor: returns queued verdict kinds in order. */
function scriptedProvider(script: AdvisorVerdictKind[]) {
	let i = 0;
	return new ManualAdvisorProvider(async (cp): Promise<AdvisorVerdict> => {
		const kind = script[Math.min(i, script.length - 1)];
		i += 1;
		return {
			checkpointId: cp.id,
			verdict: kind,
			confidence: 0.85,
			summary: `${kind} for ${cp.reason}`,
			findings:
				kind === "REVISE"
					? [{ severity: "warning", title: "tighten the plan" }]
					: [],
			createdAt: new Date().toISOString(),
		};
	});
}

function checkpoint(reason: AdvisorCheckpoint["reason"], n: number): AdvisorCheckpoint {
	return {
		id: `cp-${reason}-${n}`,
		taskId: "task-e2e",
		createdAt: new Date().toISOString(),
		goal: "implement the widget",
		reason,
		workerSummary: `attempt ${n}`,
	};
}

describe("Advisor Bridge M1 end-to-end", () => {
	test("plan REVISE → worker revises → final audit CONTINUE → completes", async () => {
		const store = new AdvisorStore({ root });
		const runner = new CheckpointRunner(
			store,
			scriptedProvider(["REVISE", "CONTINUE"]),
			{ ...ADVISOR_DEFAULTS, enabled: true },
		);

		const log: string[] = [];
		let revisions = 0;
		let completed = false;

		// 1. Worker submits a PLAN checkpoint.
		let plan = await runner.run({ checkpoint: checkpoint("plan_review", 1) });
		log.push(`plan#1:${plan.action}`);

		// 2. Worker reacts to REVISE deterministically: revise, then re-plan.
		while (plan.action === "revise" && revisions < ADVISOR_DEFAULTS.maxReviewsPerTask) {
			revisions += 1;
			log.push(`worker:revise#${revisions}`);
			plan = await runner.run({ checkpoint: checkpoint("plan_review", revisions + 1) });
			log.push(`plan#${revisions + 1}:${plan.action}`);
		}
		expect(plan.action).toBe("proceed");

		// 3. Worker implements, then raises FINAL AUDIT before completing.
		log.push("worker:implement");
		const audit = await runner.run({ checkpoint: checkpoint("final_audit", 1) });
		log.push(`audit:${audit.action}`);

		// 4. Only CONTINUE lets the worker complete.
		if (audit.action === "proceed") {
			completed = true;
			log.push("worker:complete");
		}

		expect(revisions).toBe(1);
		expect(completed).toBe(true);
		expect(log).toEqual([
			"plan#1:revise",
			"worker:revise#1",
			"plan#2:proceed",
			"worker:implement",
			"audit:proceed",
			"worker:complete",
		]);
	});

	test("final audit BLOCK prevents completion", async () => {
		const store = new AdvisorStore({ root });
		const runner = new CheckpointRunner(store, scriptedProvider(["BLOCK"]), {
			...ADVISOR_DEFAULTS,
			enabled: true,
		});
		let completed = false;
		const audit = await runner.run({ checkpoint: checkpoint("final_audit", 1) });
		if (audit.action === "proceed") completed = true;
		expect(audit.action).toBe("stop");
		expect(completed).toBe(false);
	});

	test("REVISE loop is bounded by the review budget (no infinite loop)", async () => {
		const store = new AdvisorStore({ root });
		const runner = new CheckpointRunner(store, scriptedProvider(["REVISE"]), {
			...ADVISOR_DEFAULTS,
			enabled: true,
			maxReviewsPerTask: 3,
		});
		let iterations = 0;
		let out = await runner.run({ checkpoint: checkpoint("plan_review", 0) });
		while (out.reviewed && out.action === "revise" && iterations < 50) {
			iterations += 1;
			out = await runner.run({ checkpoint: checkpoint("plan_review", iterations) });
		}
		// After budget exhausts, the runner stops reviewing (skipped → proceed).
		expect(out.reviewed).toBe(false);
		expect(out.action).toBe("proceed");
		expect(iterations).toBeLessThanOrEqual(3);
	});
});
