import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCompletion, isConversationalEvidence } from "./completion-gate.ts";
import { EvolutionObserver } from "./observer.ts";

function observer() {
	return new EvolutionObserver({
		sessionId: "observer-tool-evidence",
		cwd: mkdtempSync(join(tmpdir(), "observer-evidence-")),
		model: "fixture",
		systemPrompt: "",
		tools: [],
		messages: [],
	});
}

describe("observer tool completion evidence", () => {
	test("failed or denied tool results are attempts, not completion evidence", () => {
		const o = observer();
		o.observe({
			type: "tool_call",
			toolCall: { id: "failed", name: "Read", input: { path: "x" } },
		});
		o.observe({
			type: "tool_result",
			toolResult: { toolCallId: "failed", content: "permission denied", isError: true },
		});

		const evidence = o.collect("stop");
		expect(evidence.toolCallCount).toBe(0);
		expect(evidence.attemptedToolCallCount).toBe(1);
		expect(evidence.authoritativeToolEvidence).toEqual([]);
		expect(isConversationalEvidence(evidence)).toBe(false);
		const decision = evaluateCompletion(evidence, 0, 0);
		expect(decision.action).toBe("complete");
		if (decision.action === "complete") expect(decision.outcome).toBe("INCONCLUSIVE");
	});

	test("only successful completed results increment tool evidence while pending calls remain attempts", () => {
		const o = observer();
		o.observe({
			type: "tool_call",
			toolCall: { id: "ok", name: "Read", input: { path: "x" } },
		});
		o.observe({
			type: "tool_result",
			toolResult: { toolCallId: "ok", content: "source", isError: false },
		});
		o.observe({
			type: "tool_call",
			toolCall: { id: "pending", name: "Read", input: { path: "y" } },
		});

		const evidence = o.collect("stop");
		expect(evidence.toolCallCount).toBe(1);
		expect(evidence.attemptedToolCallCount).toBe(2);
		expect(evidence.authoritativeToolEvidence).toHaveLength(1);
		expect(isConversationalEvidence(evidence)).toBe(false);
		const decision = evaluateCompletion(evidence, 0, 0);
		expect(decision.action).toBe("complete");
		if (decision.action === "complete") expect(decision.outcome).toBe("VERIFIED");
	});
	test("NAKATA_CHECK metadata is primary while legacy SVELKA_CHECK metadata remains accepted", () => {
		for (const prefix of ["NAKATA", "SVELKA"] as const) {
			const o = observer();
			o.observe({
				type: "tool_call",
				toolCall: {
					id: `check-${prefix}`,
					name: "Bash",
					input: {
						command: `${prefix}_CHECK_ID=check:brand ${prefix}_CHECK_SCOPE=GOAL bun test`,
					},
				},
			});
			o.observe({
				type: "tool_result",
				toolResult: { toolCallId: `check-${prefix}`, content: "ok", isError: false },
			});

			const check = o.collect("stop").tests.find((item) => item.checkId === "check:brand");
			expect(check).toBeDefined();
			expect(check?.scope).toBe("GOAL");
			expect(check?.name).toBe("bun test");
		}
	});

});