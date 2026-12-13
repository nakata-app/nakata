import { expect, test } from "bun:test";
import { fleetOutcome, makeDispatchFleet, type FleetWorkerResult } from "./fleet.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { LLMProvider } from "../provider/provider.ts";

function result(type: "scout" | "verifier", verdict?: "pass" | "fail", isError = false): FleetWorkerResult {
	return {
		type, task: "inspect", summary: "observed", confidence: 100, findings: "src/x.ts",
		tokens: { input: 0, output: 0 }, isError,
		evidence: {
			summary: "observed", claims: [{ claim: "guard exists", evidence: ["src/x.ts:1"] }],
			verification: ["read"], uncertainties: [], ...(verdict ? { verdict } : {}),
		},
	};
}

test("successful scout cannot override failed or missing required verifier", () => {
	expect(fleetOutcome([result("scout"), result("verifier", "fail", true)], true)).toBe("verification_failed");
	expect(fleetOutcome([result("scout")], true)).toBe("verification_failed");
	expect(fleetOutcome([result("scout"), result("verifier")], true)).toBe("verification_failed");
});

test("partial discovery is distinct from completed acceptance", () => {
	expect(fleetOutcome([result("scout"), result("scout", undefined, true)])).toBe("partial");
	// A well-formed model-only pass is not a host-certified execution.
	expect(fleetOutcome([result("scout"), result("verifier", "pass")], true)).toBe("verification_failed");
	expect(fleetOutcome([], false)).toBe("failed");
	expect(fleetOutcome([result("scout")], false, true)).toBe("cancelled");
});

test("real Fleet dispatch reports verifier rejection and retains negative evidence", async () => {
	const provider = {
		type: "openai", model: "test",
		async *complete(request: unknown) {
			const requestText = JSON.stringify(request);
			const text = requestText.includes("You are a task router")
				? '[{"type":"scout","task":"inspect x"},{"type":"verifier","task":"verify x"}]'
				: requestText.includes("This is a verifier task.")
					? 'Rejected\nSVELKA_EVIDENCE: {"summary":"counterexample: missing guard","claims":[{"claim":"guard absent","evidence":["src/x.ts:4"]}],"verification":["read"],"uncertainties":[],"verdict":"fail"}'
					: 'Observed\nSVELKA_EVIDENCE: {"summary":"mapped x","claims":[{"claim":"file exists","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[]}';
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["test"]; },
	} as unknown as LLMProvider;
	const dispatch = makeDispatchFleet({
		provider, workerModel: "test", maxTokens: 512,
		baseRegistry: new ToolRegistry(),
		baseCtx: { cwd: process.cwd(), env: {}, readFileState: new Map() },
	});
	const actual = await dispatch("inspect x");
	expect(actual.isError).toBe(true);
	expect(actual.content).toContain("verification_failed");
	expect(actual.content).toContain("counterexample: missing guard");
	expect(actual.content).toContain("mapped x");
	expect(actual.content).toContain("router 1+1");
});
