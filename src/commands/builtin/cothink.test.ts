import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../../provider/provider.ts";
import type { CompletionEvent, CompletionRequest, ProviderType } from "../../types/core.ts";
import { cothinkCommand, expectedAnswer, grade, runCondition, summarize } from "./cothink.ts";

/** Minimal scripted provider: each complete() call plays the next queued
 *  event batch (so a multi-round tool loop can be scripted), and records
 *  every request. */
function scripted(batches: CompletionEvent[][]): LLMProvider & { requests: CompletionRequest[] } {
	const requests: CompletionRequest[] = [];
	let call = 0;
	return {
		type: "deepseek" as ProviderType,
		model: "test",
		requests,
		async *complete(request) {
			requests.push(request);
			const batch = batches[Math.min(call, batches.length - 1)] ?? [];
			call++;
			for (const ev of batch) yield ev;
		},
		async completeSync(request) {
			requests.push(request);
			return "synced";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	};
}

describe("cothink expectedAnswer", () => {
	test("matches the claims as written", () => {
		expect(expectedAnswer()).toEqual({ A: true, B: false, C: false });
	});
});

describe("cothink grade", () => {
	test("grades a correct verdict line at the end of a long report", () => {
		const report = `long report...\n\n{"A": true, "B": false, "C": false}`;
		expect(grade(report, expectedAnswer())).toBe("correct");
	});
	test("flags wrong verdicts, missing JSON and malformed lines", () => {
		expect(grade("{\"A\": false, \"B\": false, \"C\": false}", expectedAnswer())).toContain("incorrect");
		expect(grade("{\"A\": true, \"B\": true, \"C\": false}", expectedAnswer())).toContain("incorrect");
		expect(grade("just a report without json", expectedAnswer())).toBe("missing verdict JSON");
		expect(grade("{\"A\": true, \"B\": false, \"C\": \"x\"}", expectedAnswer())).toContain("incorrect");
		expect(grade("{\"A\": true, \"B\": tru", expectedAnswer())).toContain("missing verdict JSON");
		expect(grade("{\"A\": true, \"B\": false, \"C\": false}\ntrailing", expectedAnswer())).toBe("missing verdict JSON");
		expect(grade("{\"A\": true, \"B\": false}", expectedAnswer())).toBe("wrong JSON shape");
	});
});

describe("cothink runCondition", () => {
	test("forces the think tool on the first assisted round (toolChoice required)", async () => {
		const provider = scripted([
			[
				{ type: "tool_call", toolCall: { id: "t1", name: "think", input: { thoughts: "first pass" } } },
				{ type: "done" },
			],
			[
				{ type: "text", content: `report...\n\n{"A": true, "B": false, "C": false}` },
				{ type: "done" },
			],
		]);
		const outcome = await runCondition(provider, "test", "low", true);
		expect(outcome.error).toBeNull();
		expect(outcome.notes).toEqual(["first pass"]);
		expect(provider.requests[0]!.toolChoice).toBe("required");
		expect(provider.requests[1]!.toolChoice).toBeUndefined();
		expect(provider.requests[0]!.tools.length).toBe(1);
		expect(provider.requests[1]!.tools.length).toBe(1);
		expect(grade(outcome.text ?? "", expectedAnswer())).toBe("correct");
	});

	test("rejects assisted output when the think tool was not called", async () => {
		const provider = scripted([[{ type: "text", content: "report without scratchpad" }, { type: "done" }]]);
		const outcome = await runCondition(provider, "test", "low", true);
		expect(outcome.error).toBe("think tool was not called");
		expect(outcome.text).toBeNull();
	});

	test("rejects an unexpected assisted tool call", async () => {
		const provider = scripted([[{ type: "tool_call", toolCall: { id: "t1", name: "other", input: {} } }, { type: "done" }]]);
		const outcome = await runCondition(provider, "test", "low", true);
		expect(outcome.error).toBe("unexpected tool call: other");
		expect(outcome.text).toBeNull();
	});

	test("control condition sends no tools and no toolChoice", async () => {
		const provider = scripted([[{ type: "text", content: "answer" }, { type: "done" }]]);
		const outcome = await runCondition(provider, "test", "off", false);
		expect(outcome.error).toBeNull();
		expect(outcome.text).toBe("answer");
		expect(provider.requests[0]!.tools).toHaveLength(0);
		expect(provider.requests[0]!.toolChoice).toBeUndefined();
	});

	test("effort off is forwarded as undefined (reasoning knob omitted)", async () => {
		const provider = scripted([[{ type: "text", content: "x" }, { type: "done" }]]);
		await runCondition(provider, "test", "off", false);
		expect(provider.requests[0]!.reasoningEffort).toBeUndefined();
	});

	test("provider error surfaces instead of hanging", async () => {
		const provider = scripted([[{ type: "error", error: "boom" }]]);
		const outcome = await runCondition(provider, "test", "low", false);
		expect(outcome.error).toBe("boom");
		expect(outcome.text).toBeNull();
	});

	test("exceeding the tool round cap reports an error", async () => {
		const batches: CompletionEvent[][] = [];
		for (let i = 0; i < 20; i++) {
			batches.push([
				{
					type: "tool_call",
					toolCall: { id: `t${i}`, name: "think", input: { thoughts: "loop" } },
				},
				{ type: "done" },
			]);
		}
		const provider = scripted(batches);
		const outcome = await runCondition(provider, "test", "low", true);
		expect(outcome.error).toContain("exceeded 8 tool rounds");
	});
});

describe("cothink arg parsing", () => {
	const ctx = { model: "test-model" };
	const run = (args: string[]) =>
		cothinkCommand.execute({ args, raw: `/cothink ${args.join(" ")}` }, ctx as never);

	test("flag-as-value is rejected with a clear message, not swallowed", async () => {
		const r = await run(["--model", "--effort", "low"]);
		expect(r.isError).toBe(true);
		expect(r.content).toContain("--model needs a value");
	});
	test("orphan value (previous --effort eaten elsewhere) reports the orphan", async () => {
		const r = await run(["low"]);
		expect(r.isError).toBe(true);
		expect(r.content).toContain('Unknown argument "low"');
	});
	test("free text is not accepted as args", async () => {
		const r = await run(["Bu", "mimari", "yaklaşımın", "riskleri", "neler?"]);
		expect(r.isError).toBe(true);
		expect(r.content).toContain("accepts flags only, not free text");
	});
	test("valid flags pass parsing and reach the benchmark", async () => {
		const r = await run(["--effort", "off"]);
		// Parsing succeeded: the run proceeds (and fails later for a fake model
		// without a provider, but NOT with an argument error).
		expect(r.content).not.toContain("Unknown argument");
		expect(r.content).not.toContain("needs a value");
	});
});

describe("cothink summary", () => {
	test("includes scratchpad text so the reasoning trace is observable", () => {
		const lines = summarize(
			{
				text: "report",
				notes: ["checked the boundary case"],
				nativeThinkingChars: 0,
				error: null,
			},
			expectedAnswer(),
		);
		expect(lines).toContain("scratchpad 1: checked the boundary case");
	});
});

describe("cothink native reasoning separation", () => {
	test("native thinking chars are counted separately from the scratchpad", async () => {
		const provider = scripted([
			[
				{ type: "thinking", content: "hmm step one" },
				{ type: "tool_call", toolCall: { id: "t1", name: "think", input: { thoughts: "scratch" } } },
				{ type: "done" },
			],
			[
				{ type: "thinking", content: "more native thought" },
				{ type: "text", content: "{\"A\": true, \"B\": false, \"C\": false}" },
				{ type: "done" },
			],
		]);
		const outcome = await runCondition(provider, "test", "low", true);
		expect(outcome.nativeThinkingChars).toBe("hmm step one".length + "more native thought".length);
		expect(outcome.notes).toEqual(["scratch"]); // scratchpad stays separate
	});
});
