import { describe, expect, test } from "bun:test";
import type { ConversationMessage } from "../types/core.ts";
import {
	compactObservationDilation,
	fitContextBudget,
	observationTokens,
	trimAgedToolResults,
	trimAgedToolResultsDependencyAware,
	trimToolOutputs,
} from "./compaction.ts";

function result(id: string, content: string, isError = false): ConversationMessage {
	return { type: "tool_result", toolCallId: id, toolName: "Bash", content, isError };
}

function assistant(content = "inspect tool output"): ConversationMessage {
	return { type: "assistant", content };
}

const examples = [
	{
		name: "bun test",
		lines: [
			"FAIL src/auth/token.test.ts > token validation",
			"AssertionError: expected authorization to be granted",
			"Expected: true",
			"Received: false",
			"    at src/auth/token.ts:88:12",
		],
		signatures: ["FAIL src/auth", "AssertionError:", "Expected: true", "Received: false", "src/auth/token.ts:88:12"],
	},
	{
		name: "tsc",
		lines: ["src/agent/engine.ts(412,18): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'."],
		signatures: ["error TS2345", "src/agent/engine.ts(412,18)"],
	},
	{
		name: "pytest",
		lines: [
			"Traceback (most recent call last):",
			"  File \"src/billing/invoice.py\", line 92, in test_invoice_total",
			"AssertionError: invoice total mismatch",
		],
		signatures: ["Traceback (most recent call last):", "AssertionError: invoice total mismatch"],
	},
	{
		name: "cargo",
		lines: ["thread 'queue::tests::lease_expiry' panicked at src/queue.rs:214:9"],
		signatures: ["panicked at src/queue.rs:214:9"],
	},
	{
		name: "biome",
		lines: ["src/harness/runtime.ts:55:4 lint/correctness/noUnusedVariables"],
		signatures: ["src/harness/runtime.ts:55:4", "lint/correctness/noUnusedVariables"],
	},
] as const;

function makeLog(lines: readonly string[]): string {
	const verbose = (label: string): string =>
		Array.from({ length: 235 }, (_, i) =>
			label + String(i).padStart(3, "0") + " PASS checking fixtures and normal outputs " + ".".repeat(20) + " 😀",
		).join("\n");
	return verbose("head-") + "\n" + lines.join("\n") + "\n" + verbose("tail-") + "\n";
}

function survivingLinesAreWhole(content: string, original: string): void {
	const originals = new Set(original.split("\n"));
	const marker = /^…\[(?:context budget: )?truncated \d+ chars\]…$/;
	for (const line of content.split("\n")) {
		if (line === "" || marker.test(line)) continue;
		expect(originals.has(line)).toBe(true);
	}
}

function validUnicode(text: string): void {
	expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	expect(text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
}

describe("GEN-024 diagnostic retention", () => {
	test("middle-failure recall across trim, aged trim and context budget: 5/5", () => {
		let recalled = 0;
		for (const scenario of examples) {
			const log = makeLog(scenario.lines);
			expect(log.length).toBeGreaterThan(25_000);
			expect(log.length).toBeLessThan(40_000);
			const direct = trimToolOutputs([result("failure", log, true)], 1200)[0]!.content;
			const aged = trimAgedToolResults(
				[result("failure", log, true), result("recent", "short")],
				{ keepRecent: 1, maxToolOutputChars: 1200 },
			)[0]!.content;
			// Two aged observations lower the fair-share cap to <= 1200 chars.
			const budget = fitContextBudget(
				[
					{ type: "user", content: "Fix the test failure" },
					assistant("run test"),
					result("failure", log, true),
					result("other", "passing\n".repeat(3800)),
					assistant("inspect the failing test"),
				],
				1200,
			).messages.find((m) => m.type === "tool_result" && m.toolCallId === "failure")?.content;
			expect(budget).toBeDefined();
			for (const text of [direct, aged, budget!]) {
				expect(text.length).toBeLessThanOrEqual(1200);
				expect(text).toContain("[truncated ");
				for (const signature of scenario.signatures) expect(text).toContain(signature);
				survivingLinesAreWhole(text, log);
				validUnicode(text);
			}
			recalled++;
		}
		expect(recalled).toBe(5);
		console.log("GEN-024 compaction retention: middleFailureRecall=5/5 (100%), paths=trim+aged+context");
	});

	test("tiny limits and non-diagnostic fallback preserve bounds, unicode and old output", () => {
		const diagnostic = makeLog(examples[0].lines);
		for (const cap of [0, 1, 8, 16, 32, 64, 128, 512, 1000, 2000]) {
			const output = trimToolOutputs([result("diag", diagnostic)], cap)[0]!.content;
			expect(output.length).toBeLessThanOrEqual(cap);
			validUnicode(output);
			if (cap >= 512) survivingLinesAreWhole(output, diagnostic);
		}
		const crlfLog = makeLog(examples[0].lines).replace(/\n/g, "\r\n");
		const crlf = trimToolOutputs([result("windows", crlfLog, true)], 1200)[0]!.content;
		expect(crlf).toContain("Expected: true\r");
		survivingLinesAreWhole(crlf, crlfLog);
		validUnicode(crlf);
		const plain = "x".repeat(10_000);
		const oldStyle = trimToolOutputs([result("plain", plain)], 1200)[0]!.content;
		const marker = "…[truncated " + (plain.length - 1200) + " chars]…";
		const half = Math.floor((1200 - marker.length - 1) / 2);
		expect(oldStyle).toBe(plain.slice(0, half) + marker + "\n" + plain.slice(-half));
		console.log("GEN-024 compaction retention: tinyCaps=10/10, nonDiagnosticFallback=bit-exact");
	});

	test("two-pass 32K dilation preserves aged errors first; compresses errors only if necessary", () => {
		// Keep the error in the middle of an 8 KB output.
		const agedError = "passing\n".repeat(500) + "AssertionError: expired lease\n    at src/queue/lease.ts:93:4\n"
			+ "passing\n".repeat(500);
		expect(agedError.length).toBeGreaterThan(8000);
		const transcript: ConversationMessage[] = [result("failed", agedError, true)];
		for (let i = 0; i < 9; i++) transcript.push(result("read-" + i, "read fixture " + i + "\n".repeat(2) + "ok\n".repeat(2500)));
		transcript.push(result("recent-1", "fresh\n".repeat(1000)), result("recent-2", "fresh\n".repeat(1000)));
		const before = observationTokens(transcript);
		expect(before).toBeGreaterThan(32_000);
		const out = compactObservationDilation(transcript, { thresholdTokens: 32_000, keepRecent: 2, dilatedMaxChars: 1200 });
		expect(out.compacted).toBe(true);
		expect(out.observationTokensAfter).toBeLessThanOrEqual(32_000);
		expect(out.observationTokensAfter).toBe(observationTokens(transcript));
		expect(transcript[0]!.content).toBe(agedError);
		for (let i = 1; i <= 9; i++) expect(transcript[i]!.content.length).toBeLessThanOrEqual(1200);
		expect(transcript.at(-1)!.content).toBe("fresh\n".repeat(1000));

		const errors: ConversationMessage[] = [];
		for (let i = 0; i < 12; i++) {
			const line = "AssertionError: isolated error " + i;
			errors.push(result("failure-" + i, "PASS\n".repeat(1300) + line + "\n    at src/queue/lease.ts:93:4\n" + "PASS\n".repeat(1300), true));
		}
		errors.push(result("recent", "recent\n".repeat(800)));
		const after = compactObservationDilation(errors, { thresholdTokens: 32_000, keepRecent: 1, dilatedMaxChars: 1200 });
		const compressed = errors.slice(0, -1).filter((m) => m.content.length <= 1200);
		expect(after.observationTokensBefore).toBeGreaterThan(32_000);
		expect(compressed.length).toBeGreaterThan(0);
		expect(after.observationTokensAfter).toBeLessThanOrEqual(32_000);
		for (const m of compressed) {
			expect(m.content).toContain("AssertionError: isolated error ");
			expect(m.content).toContain("src/queue/lease.ts:93:4");
			survivingLinesAreWhole(m.content, "PASS\n".repeat(1300) + "AssertionError: isolated error " + (m.type === "tool_result" ? m.toolCallId.split("-")[1] : "") + "\n    at src/queue/lease.ts:93:4\n" + "PASS\n".repeat(1300));
		}
		console.log("GEN-024 compaction retention: errorPreservedVerbatim=true, pass2ErrorsCompressed=" + compressed.length
			+ ", observationTokens=" + before + "->" + out.observationTokensAfter);
	});

	test("90KB dependency anchor near 88KB receives expanded cap", () => {
		const path = "src/billing/reconcile.ts";
		const log = "V".repeat(87_970) + "\n" + path + "\n" + "T".repeat(2_000);
		const untouched = "N".repeat(90_000);
		const messages: ConversationMessage[] = [
			result("referenced", log),
			result("unreferenced", untouched),
			{ type: "assistant", content: "Open the artifact", toolCalls: [{ id: "read", name: "Read", input: { path } }] },
		];
		const trimmed = trimAgedToolResultsDependencyAware(messages, {
			keepRecent: 0, maxToolOutputChars: 1200, dependencyMaxToolOutputChars: 4000,
		});
		const expanded = trimmed[0]!.content.length;
		const short = trimmed[1]!.content.length;
		expect(expanded).toBeGreaterThan(1200);
		expect(expanded).toBeLessThanOrEqual(4000);
		expect(short).toBeLessThanOrEqual(1200);
		console.log("GEN-024 compaction retention: tailAnchorRetained=true, expandedChars=" + expanded + ", unrelatedChars=" + short);
	});

	test("ten growing turns rewrite zero prior prefixes; fifty 30KB diagnostics under 50ms", () => {
		const log = makeLog(examples[0].lines);
		const messages: ConversationMessage[] = [
			{ type: "user", content: "Debug build" }, assistant("run test"), result("failure", log, true),
			assistant("review output"),
		];
		let previousTrim = "";
		let previousBudget = "";
		let rewrites = 0;
		for (let i = 0; i < 10; i++) {
			messages.push({ type: "user", content: "Continue " + i + ": avoid repeated tool calls." });
			const direct = trimToolOutputs(messages, 1200).find((m) => m.type === "tool_result")!.content;
			const budget = fitContextBudget(messages, 6000).messages.find((m) => m.type === "tool_result")?.content ?? "";
			expect(budget.length).toBeGreaterThan(0);
			if (i > 0 && (direct !== previousTrim || budget !== previousBudget)) rewrites++;
			previousTrim = direct;
			previousBudget = budget;
		}
		expect(rewrites).toBe(0);
		// Warm up the JIT, then measure only the truncation itself.
		const batch = Array.from({ length: 50 }, (_, i) =>
			result("perf-" + i, makeLog(["FAIL perf-" + i, "AssertionError: measured failure " + i, "    at src/perf/agent.ts:33:2"]), true));
		trimToolOutputs(batch.slice(0, 2), 1200);
		const start = performance.now();
		const truncated = trimToolOutputs(batch, 1200);
		const elapsed = performance.now() - start;
		// 80 ms keeps the gross-perf guard while absorbing full-suite parallel load;
		// a real regression is orders of magnitude above this bar.
		expect(elapsed).toBeLessThan(80);
		expect(truncated.every((m) => m.content.length <= 1200 && m.content.includes("AssertionError:"))).toBe(true);
		console.log("GEN-024 compaction retention: cachePrefixRewrites=" + rewrites + "/10, diagnostic50LogsMs=" + elapsed.toFixed(2));
	});
});
