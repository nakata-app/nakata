import { expect, test } from "bun:test";
import { planCommunication, type CommunicationOutcome } from "./communication-policy.ts";

test("simple work stays single or independent instead of paying communication overhead", () => {
	expect(planCommunication({
		taskCount: 1,
		uncertainty: 0.1,
		risk: 0.1,
		topology: "direct",
	}).mode).toBe("single");
	expect(planCommunication({
		taskCount: 2,
		uncertainty: 0.2,
		risk: 0.2,
		topology: "parallel-discovery",
		feedbackClarity: 0.2,
		informationReusePotential: 0.2,
		computeBudget: 0.3,
	}).mode).toBe("independent");
});

test("clear-feedback open-ended search can use communicating waves", () => {
	const plan = planCommunication({
		taskCount: 6,
		uncertainty: 0.7,
		risk: 0.3,
		topology: "parallel-discovery",
		feedbackClarity: 0.8,
		informationReusePotential: 0.9,
		computeBudget: 0.8,
	});
	expect(plan.mode).toBe("communicating");
	expect(plan.waveSize).toBe(3);
	expect(plan.sharedDiscoveryLimit).toBeGreaterThan(0);
});

test("dependency-heavy organization remains structured", () => {
	expect(planCommunication({
		taskCount: 5,
		uncertainty: 0.8,
		risk: 0.8,
		topology: "challenge-repair",
	}).mode).toBe("structured");
});

test("repeated verified history can override a weak default", () => {
	const prior: CommunicationOutcome[] = [
		{ mode: "communicating", taskClass: "read:large:normal", success: true, verification: true, recognition: true, discoveries: 5, novelContributions: 3, communicationCostMs: 10 },
		{ mode: "communicating", taskClass: "read:large:normal", success: true, verification: true, recognition: true, discoveries: 4, novelContributions: 3, communicationCostMs: 12 },
	];
	const plan = planCommunication({
		taskCount: 4,
		uncertainty: 0.2,
		risk: 0.2,
		topology: "parallel-discovery",
		taskClass: "read:large:normal",
		feedbackClarity: 0.2,
		informationReusePotential: 0.2,
		computeBudget: 0.3,
		prior,
	});
	expect(plan.mode).toBe("communicating");
	expect(plan.reason).toContain("history");
});


test("history cannot override a structured safety shape or invent single-agent mode for many tasks", () => {
	const misleading: CommunicationOutcome[] = [
		{ mode: "independent", taskClass: "risky", success: true, verification: true, recognition: true, discoveries: 0, novelContributions: 0, communicationCostMs: 0 },
		{ mode: "independent", taskClass: "risky", success: true, verification: true, recognition: true, discoveries: 0, novelContributions: 0, communicationCostMs: 0 },
	];
	const structured = planCommunication({
		taskCount: 4,
		uncertainty: 0.9,
		risk: 0.9,
		topology: "challenge-repair",
		taskClass: "risky",
		prior: misleading,
	});
	expect(structured.mode).toBe("structured");

	const singleHistory: CommunicationOutcome[] = [
		{ mode: "single", taskClass: "parallel", success: true, verification: true, recognition: true, discoveries: 0, novelContributions: 0, communicationCostMs: 0 },
		{ mode: "single", taskClass: "parallel", success: true, verification: true, recognition: true, discoveries: 0, novelContributions: 0, communicationCostMs: 0 },
	];
	const parallel = planCommunication({
		taskCount: 4,
		uncertainty: 0.2,
		risk: 0.2,
		topology: "parallel-discovery",
		taskClass: "parallel",
		prior: singleHistory,
	});
	expect(parallel.mode).not.toBe("single");
});
