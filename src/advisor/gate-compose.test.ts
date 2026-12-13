import { describe, expect, test } from "bun:test";
import type {
	CompletionGate,
	CompletionGateContext,
	CompletionGateDecision,
} from "../evolution/types.ts";
import { composeCompletionGates } from "./gate-compose.ts";

function stubGate(decision: CompletionGateDecision, max = 2, spy?: () => void): CompletionGate {
	return {
		maxCorrectiveRetries: max,
		async evaluate(): Promise<CompletionGateDecision> {
			spy?.();
			return decision;
		},
	};
}
const complete: CompletionGateDecision = {
	action: "complete",
	outcome: "VERIFIED",
	evidence: "ok",
	completionEvidence: {
		evidenceComplete: true,
		expectedMutation: false,
		mutations: [],
		tests: [],
		userInputRequired: false,
	},
};
const retry: CompletionGateDecision = { action: "retry", evidence: "not yet" };
const ctx: CompletionGateContext = { messages: [], attempt: 0, stopReason: "end_turn" };

describe("composeCompletionGates", () => {
	test("no base → returns advisor gate unchanged", async () => {
		const advisor = stubGate(complete, 3);
		const composed = composeCompletionGates(undefined, advisor);
		expect(composed).toBe(advisor);
	});

	test("base retry short-circuits: advisor is NOT consulted", async () => {
		let advisorCalled = false;
		const base = stubGate(retry);
		const advisor = stubGate(complete, 2, () => {
			advisorCalled = true;
		});
		const d = await composeCompletionGates(base, advisor).evaluate(ctx);
		expect(d.action).toBe("retry");
		expect(advisorCalled).toBe(false);
	});

	test("base complete → advisor decides (advisor retry wins)", async () => {
		const d = await composeCompletionGates(stubGate(complete), stubGate(retry)).evaluate(ctx);
		expect(d.action).toBe("retry");
	});

	test("base complete + advisor complete → complete", async () => {
		const d = await composeCompletionGates(stubGate(complete), stubGate(complete)).evaluate(ctx);
		expect(d.action).toBe("complete");
	});

	test("advisor approval preserves base repository and workspace evidence", async () => {
		const baseDecision: CompletionGateDecision = {
			...complete,
			completionEvidence: {
				...complete.completionEvidence,
				repository: { initialHead: "before-head", currentHead: "after-head" },
				workspace: { beforeHash: "before-workspace", afterHash: "after-workspace" },
			},
		};
		const d = await composeCompletionGates(
			stubGate(baseDecision),
			stubGate(complete),
		).evaluate(ctx);
		expect(d.action).toBe("complete");
		if (d.action === "complete") {
			expect(d.completionEvidence.repository).toEqual({
				initialHead: "before-head",
				currentHead: "after-head",
			});
			expect(d.completionEvidence.workspace).toEqual({
				beforeHash: "before-workspace",
				afterHash: "after-workspace",
			});
		}
	});

	test("maxCorrectiveRetries is the max of both", () => {
		const composed = composeCompletionGates(stubGate(complete, 1), stubGate(complete, 4));
		expect(composed.maxCorrectiveRetries).toBe(4);
	});
});
