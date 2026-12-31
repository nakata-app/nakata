import { describe, it, expect } from "bun:test";
import {
	compactObservationDilation,
	contextBudgetFits,
	DEFAULT_THRESHOLD_TOKENS,
	estimateTokens,
	fitContextBudget,
	messageTokens,
	OBSERVATION_DILATION_THRESHOLD_TOKENS,
	observationTokens,
	parseToolResultTrimMode,
	resolveCompactionThreshold,
	resolveRecentToolOutputCap,
	sanitizeToolPairs,
	shouldCompact,
	toolCallsJsonLength,
	trimAgedToolResults,
	trimAgedToolResultsDependencyAware,
	trimToolOutputs,
} from "./compaction.ts";
import { rememberContextWindow } from "./context-window.ts";
import type { ConversationMessage } from "../types/core.ts";

const big = "x".repeat(10_000);
const small = "y".repeat(100);

function msg(partial: Partial<ConversationMessage>): ConversationMessage {
	return {
		type: "user",
		content: "",
		...partial,
	} as ConversationMessage;
}

describe("trimAgedToolResults (in-run bound)", () => {
	it("keeps the most recent tool results verbatim and trims older oversized ones", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "user", content: "start" }),
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: big }),
			msg({ type: "assistant", content: "ok" }),
			msg({ type: "tool_result", toolCallId: "2", toolName: "read", content: big }),
			msg({ type: "assistant", content: "done" }),
			msg({ type: "tool_result", toolCallId: "3", toolName: "read", content: big }),
		];
		const out = trimAgedToolResults(messages, { keepRecent: 2, maxToolOutputChars: 1000 });
		// newest two (ids 3 and 2) verbatim
		expect(out[5]!.content).toBe(big);
		expect(out[3]!.content).toBe(big);
		// oldest oversized (id 1) trimmed
		expect(out[1]!.content).not.toBe(big);
		expect(out[1]!.content).toContain("[truncated");
		expect(out[1]!.content.length).toBeLessThan(2000);
	});

	it("leaves small tool results untouched even when old", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: small }),
			msg({ type: "assistant", content: "ok" }),
			msg({ type: "tool_result", toolCallId: "2", toolName: "read", content: small }),
		];
		const out = trimAgedToolResults(messages, { keepRecent: 1, maxToolOutputChars: 1000 });
		expect(out[0]!.content).toBe(small);
		expect(out[2]!.content).toBe(small);
	});

	it("is a no-op when everything is within the window", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: big }),
			msg({ type: "assistant", content: "ok" }),
			msg({ type: "tool_result", toolCallId: "2", toolName: "read", content: big }),
		];
		const out = trimAgedToolResults(messages, { keepRecent: 2, maxToolOutputChars: 1000 });
		expect(out[0]!.content).toBe(big);
		expect(out[2]!.content).toBe(big);
	});

	it("compacts cumulative observation dilation above 32K tokens while keeping assistant decisions and recent observations intact (arXiv:2610.22192)", () => {
		expect(OBSERVATION_DILATION_THRESHOLD_TOKENS).toBe(32_000);
		// 10 tool_result blobs of 10,000 chars (~4,000 tokens each) = ~40,000 observation tokens (> 32,000)
		// Each blob is < 60,000 chars, so without observation dilation guard none would be trimmed.
		const messages: ConversationMessage[] = [];
		for (let i = 1; i <= 10; i++) {
			messages.push(
				msg({
					type: "assistant",
					content: `decision-${i}`,
					toolCalls: [{ id: String(i), name: "Bash", input: { command: `step ${i}` } } as any],
				}),
			);
			messages.push(
				msg({
					type: "tool_result",
					toolCallId: String(i),
					toolName: "Bash",
					content: `line-${i}\n`.repeat(1500),
				}),
			);
		}
		const beforeObs = observationTokens(messages);
		expect(beforeObs).toBeGreaterThan(OBSERVATION_DILATION_THRESHOLD_TOKENS);

		const res = compactObservationDilation(messages, { keepRecent: 2, dilatedMaxChars: 1200 });
		expect(res.compacted).toBe(true);
		expect(res.observationTokensAfter).toBeLessThan(res.observationTokensBefore);
		// Older tool_result (index 1) is compressed to <= 1200 chars
		expect(messages[1]!.content.length).toBeLessThanOrEqual(1200);
		expect(messages[1]!.content).toContain("[truncated");
		// Assistant decisions are untouched
		expect(messages[0]!.content).toBe("decision-1");
		// Most recent 2 tool_results (indices 17 and 19) remain verbatim
		expect(messages[17]!.content).not.toContain("[truncated");
		expect(messages[19]!.content).not.toContain("[truncated");
	});
});

describe("trimToolOutputs (marker length budget)", () => {
	it("produces output that fits within maxChars including the marker", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: big }),
		];
		const maxChars = 1000;
		const out = trimToolOutputs(messages, maxChars);
		expect(out[0]!.content.length).toBeLessThanOrEqual(maxChars);
		expect(out[0]!.content).toContain("[truncated");
	});

	it("leaves small tool results untouched", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: small }),
		];
		const out = trimToolOutputs(messages, 1000);
		expect(out[0]!.content).toBe(small);
	});

	it("never splits UTF-16 surrogate pairs (emoji/CJK) at head/tail cuts", () => {
		// 100 emoji = 200 code units; odd maxChars forces a surrogate boundary
		const emoji = "😀".repeat(100);
		const messages: ConversationMessage[] = [
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: emoji }),
		];
		const out = trimToolOutputs(messages, 51); // odd → half lands between surrogates
		const text = out[0]!.content;
		expect(text).toContain("[truncated");
		expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
		expect(text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
	});
});

describe("sanitizeToolPairs", () => {
	it("drops orphaned tool_result whose owning assistant was summarised away", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "system", content: "[summary]" }),
			// orphaned tool_result: no assistant with tool_call id "99" in the list
			msg({ type: "tool_result", toolCallId: "99", toolName: "read", content: "data" }),
			msg({ type: "user", content: "next" }),
		];
		const out = sanitizeToolPairs(messages);
		expect(out.length).toBe(2);
		expect(out.find((m) => m.type === "tool_result")).toBeUndefined();
	});

	it("strips tool_calls from assistant when the results are absent", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "system", content: "[summary]" }),
			msg({
				type: "assistant",
				content: "I called a tool",
				toolCalls: [{ id: "abc", name: "read", arguments: {} } as any],
			}),
			msg({ type: "user", content: "next" }),
		];
		const out = sanitizeToolPairs(messages);
		const asst = out.find((m) => m.type === "assistant")!;
		expect(asst.toolCalls).toBeUndefined();
		expect(asst.content).toBe("I called a tool");
	});

	it("drops assistant with no content and no surviving tool_calls", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "system", content: "[summary]" }),
			msg({
				type: "assistant",
				content: "",
				toolCalls: [{ id: "abc", name: "read", arguments: {} } as any],
			}),
			msg({ type: "user", content: "next" }),
		];
		const out = sanitizeToolPairs(messages);
		expect(out.length).toBe(2);
		expect(out.find((m) => m.type === "assistant")).toBeUndefined();
	});

	it("keeps matched assistant + tool_result pairs intact", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "system", content: "[summary]" }),
			msg({
				type: "assistant",
				content: "reading",
				toolCalls: [{ id: "1", name: "read", arguments: {} } as any],
			}),
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: "data" }),
			msg({ type: "user", content: "next" }),
		];
		const out = sanitizeToolPairs(messages);
		expect(out.length).toBe(4);
		const asst = out.find((m) => m.type === "assistant")!;
		expect(asst.toolCalls).toHaveLength(1);
	});
});

describe("dependency-aware aged tool trimming", () => {
	it("retains a larger excerpt when a concrete artifact is reused later", () => {
		const reused = `src/agent/critical-file.ts\n${"A".repeat(9_000)}`;
		const unrelated = `src/agent/unused-file.ts\n${"B".repeat(9_000)}`;
		const messages: ConversationMessage[] = [
			msg({ type: "tool_result", toolCallId: "1", toolName: "Read", content: reused }),
			msg({ type: "assistant", content: "using that file", toolCalls: [{
				id: "a", name: "Read", input: { path: "src/agent/critical-file.ts" },
			} as any] }),
			msg({ type: "tool_result", toolCallId: "2", toolName: "Read", content: unrelated }),
			msg({ type: "assistant", content: "continue" }),
			msg({ type: "tool_result", toolCallId: "3", toolName: "Read", content: big }),
		];
		const out = trimAgedToolResultsDependencyAware(messages, {
			keepRecent: 1,
			maxToolOutputChars: 1_000,
			dependencyMaxToolOutputChars: 4_000,
		});
		expect(out[0]!.content.length).toBeGreaterThan(1_000);
		expect(out[0]!.content.length).toBeLessThanOrEqual(4_000);
		expect(out[2]!.content.length).toBeLessThanOrEqual(1_000);
		expect(out[4]!.content).toBe(big);
	});

	it("keeps legacy as default and rejects unknown modes", () => {
		expect(parseToolResultTrimMode(undefined)).toBe("legacy");
		expect(parseToolResultTrimMode(" dependency ")).toBe("dependency");
		expect(() => parseToolResultTrimMode("smart")).toThrow("INVALID_TOOL_RESULT_TRIM_MODE");
	});
});

describe("fitContextBudget cache prefix stability", () => {
	const big = "a".repeat(2_800);
	const smallTurn = "b".repeat(300);
	function bigTurn(i: number) {
		return [
			msg({ type: "user", content: `u${i} ${big}` }),
			msg({ type: "assistant", content: `a${i} ${big}` }),
		];
	}
	function grow(i: number) {
		return [
			msg({ type: "user", content: `q${i} ${smallTurn}` }),
			msg({ type: "assistant", content: `r${i} ${smallTurn}` }),
		];
	}

	it("kesim sonrası önek en az 10 tur sabit kalır (hysteresis)", () => {
		const budget = 20_000;
		const hist: ConversationMessage[] = [];
		for (let i = 0; i < 20; i++) hist.push(...bigTurn(i));
		const first = fitContextBudget(hist, budget);
		expect(first.changed).toBe(true);

		let msgs = first.messages;
		let stableTurns = 0;
		for (let i = 0; i < 20; i++) {
			msgs = [...msgs, ...grow(i)];
			const r = fitContextBudget(msgs, budget);
			if (r.changed) break;
			msgs = r.messages;
			stableTurns++;
		}
		expect(stableTurns).toBeGreaterThanOrEqual(10);
	});

	it("büyüyen geçmişte mesaj içerikleri yeniden yazılmaz", () => {
		const budget = 8_000;
		let msgs: ConversationMessage[] = [msg({ type: "user", content: "start" })];
		for (let i = 0; i < 8; i++) {
			msgs.push(msg({ type: "tool_result", toolCallId: `t${i}`, toolName: "read", content: `${i}:${"z".repeat(9_000)}` }));
			msgs.push(msg({ type: "assistant", content: `ok ${i} ${smallTurn}` }));
			msgs.push(msg({ type: "user", content: `next ${i} ${smallTurn}` }));
		}
		let rewrites = 0;
		for (let i = 0; i < 12; i++) {
			msgs = [...msgs, ...grow(i)];
			const r = fitContextBudget(msgs, budget);
			msgs = r.messages;
			const inner = msgs.slice(1).filter(m => String(m.content).includes("[Context budget"));
			rewrites += inner.length;
		}
		expect(rewrites).toBe(0);
	});

	it("kesim payı birkaç karakter kayınca önceki araç çıktıları bayt bayt aynı kalır", () => {
		const budget = 8_000;
		const base: ConversationMessage[] = [msg({ type: "user", content: "start" })];
		for (let i = 0; i < 8; i++) {
			base.push(msg({ type: "tool_result", toolCallId: `t${i}`, toolName: "read", content: `${i}:${"z".repeat(9_000)}` }));
			base.push(msg({ type: "assistant", content: `ok ${i} ${smallTurn}` }));
			base.push(msg({ type: "user", content: `next ${i} ${smallTurn}` }));
		}
		// One more small turn shifts the per-blob fair share by a few dozen chars.
		const before = fitContextBudget(base, budget).messages;
		const after = fitContextBudget([...base, ...grow(0)], budget).messages;
		const blobs = (ms: ConversationMessage[]) =>
			new Map(ms.filter(m => m.type === "tool_result").map(m => [m.toolCallId, String(m.content)]));
		const a = blobs(before), b = blobs(after);
		const shared = [...a.keys()].filter(id => b.has(id));
		expect(shared.length).toBeGreaterThan(0);
		for (const id of shared) {
			expect(a.get(id)!.length).toBeLessThan(9_002);
			expect(b.get(id)).toBe(a.get(id));
		}
	});

	it("diskten tam geçmiş yeniden yüklendiğinde önek birden fazla tur boyunca bayt bayt sabit kalır", () => {
		const budget = 20_000;
		const diskHistory: ConversationMessage[] = [];
		// Build a history that just exceeds 20,000 tokens (~22,720 tokens = 10 bigTurns)
		for (let i = 0; i < 10; i++) diskHistory.push(...bigTurn(i));
		const first = fitContextBudget(diskHistory, budget).messages;
		let identicalPrefixTurns = 0;
		for (let i = 0; i < 8; i++) {
			diskHistory.push(...grow(i));
			const current = fitContextBudget(diskHistory, budget).messages;
			const samePrefix = first.every(
				(m, idx) => current[idx]?.type === m.type && current[idx]?.content === m.content,
			);
			if (!samePrefix) break;
			identicalPrefixTurns++;
		}
		expect(identicalPrefixTurns).toBeGreaterThanOrEqual(5);
	});
});

describe("maxRecentToolOutputChars (B4 harness bound)", () => {
	it("caps oversized tool results even within the recent window when configured", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "user", content: "start" }),
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: big }),
			msg({ type: "assistant", content: "ok" }),
		];
		// With maxRecentToolOutputChars set, recent tool results cannot exceed this bound
		const out = trimAgedToolResults(messages, {
			keepRecent: 5,
			maxToolOutputChars: 500,
			maxRecentToolOutputChars: 2_000,
		});
		expect(out[1]!.content.length).toBeLessThanOrEqual(2_000);
		expect(out[1]!.content).toContain("[truncated");
	});

	it("leaves recent tool results under maxRecentToolOutputChars verbatim", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "user", content: "start" }),
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: small }),
			msg({ type: "assistant", content: "ok" }),
		];
		const out = trimAgedToolResults(messages, {
			keepRecent: 5,
			maxToolOutputChars: 50,
			maxRecentToolOutputChars: 2_000,
		});
		expect(out[1]!.content).toBe(small);
	});

	it("keeps recent results verbatim when maxRecentToolOutputChars is omitted", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "user", content: "start" }),
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: big }),
			msg({ type: "assistant", content: "ok" }),
		];
		const out = trimAgedToolResults(messages, {
			keepRecent: 5,
			maxToolOutputChars: 500,
		});
		expect(out[1]!.content).toBe(big);
	});

	it("supports maxRecentToolOutputChars in dependency-aware mode", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "user", content: "start" }),
			msg({ type: "tool_result", toolCallId: "1", toolName: "read", content: big }),
			msg({ type: "assistant", content: "ok" }),
		];
		const out = trimAgedToolResultsDependencyAware(messages, {
			keepRecent: 5,
			maxToolOutputChars: 500,
			maxRecentToolOutputChars: 1_500,
		});
		expect(out[1]!.content.length).toBeLessThanOrEqual(1_500);
		expect(out[1]!.content).toContain("[truncated");
	});
});

describe("resolveCompactionThreshold & dynamic shouldCompact (B3)", () => {
	it("defaults to DEFAULT_THRESHOLD_TOKENS when no options provided", () => {
		expect(resolveCompactionThreshold()).toBe(DEFAULT_THRESHOLD_TOKENS);
		expect(resolveCompactionThreshold({})).toBe(DEFAULT_THRESHOLD_TOKENS);
	});

	it("honors explicit thresholdTokens override", () => {
		expect(resolveCompactionThreshold({ thresholdTokens: 50_000 })).toBe(50_000);
		expect(resolveCompactionThreshold({ thresholdTokens: 200_000 })).toBe(200_000);
	});

	it("adapts dynamically to modelWindow", () => {
		// 32_768 * 0.85 = 27852.8 -> floor = 27852
		const t32k = resolveCompactionThreshold({ modelWindow: 32_768 });
		expect(t32k).toBe(27_852);
		expect(t32k).toBeLessThan(32_768);

		// 64_000 * 0.85 = 54400
		const t64k = resolveCompactionThreshold({ modelWindow: 64_000 });
		expect(t64k).toBe(54_400);

		// large windows (e.g. 1M tokens) are clamped to DEFAULT_THRESHOLD_TOKENS (110k)
		const t1m = resolveCompactionThreshold({ modelWindow: 1_000_000 });
		expect(t1m).toBe(DEFAULT_THRESHOLD_TOKENS);
	});

	it("adapts dynamically to learnedContextWindow for a known model", () => {
		rememberContextWindow("test-small-context-model", 40_000);
		const thresh = resolveCompactionThreshold({ model: "test-small-context-model" });
		expect(thresh).toBe(Math.floor(40_000 * 0.85));
	});

	it("shouldCompact respects dynamic threshold with actualTokens and modelWindow", () => {
		const emptyMessages: ConversationMessage[] = [];
		// actualTokens exceeds model threshold (27,852 for 32k window)
		expect(shouldCompact(emptyMessages, { actualTokens: 28_000, modelWindow: 32_768 })).toBe(true);
		// actualTokens below model threshold
		expect(shouldCompact(emptyMessages, { actualTokens: 25_000, modelWindow: 32_768 })).toBe(false);
	});
});

describe("resolveRecentToolOutputCap (Adaptive B4 Guard)", () => {
	it("defaults to undefined when no options are provided or window is large", () => {
		expect(resolveRecentToolOutputCap()).toBeUndefined();
		expect(resolveRecentToolOutputCap({})).toBeUndefined();
		expect(resolveRecentToolOutputCap({ contextWindowTokens: 128_000 })).toBeUndefined();
		expect(resolveRecentToolOutputCap({ contextWindowTokens: 200_000 })).toBeUndefined();
	});

	it("honors explicit maxRecentChars override regardless of window", () => {
		expect(resolveRecentToolOutputCap({ maxRecentChars: 50_000 })).toBe(50_000);
		expect(resolveRecentToolOutputCap({ maxRecentChars: 30_000, contextWindowTokens: 128_000 })).toBe(30_000);
	});

	it("adaptively caps recent output for windows < 100k tokens", () => {
		// 32_000 * 1.5 = 48_000
		expect(resolveRecentToolOutputCap({ contextWindowTokens: 32_000 })).toBe(48_000);
		// 64_000 * 1.5 = 96_000
		expect(resolveRecentToolOutputCap({ contextWindowTokens: 64_000 })).toBe(96_000);
		// safe floor of 16_000 for tiny windows
		expect(resolveRecentToolOutputCap({ contextWindowTokens: 8_000 })).toBe(16_000);
	});

	it("keeps prefix byte-for-byte stable across 12 tool turns when maxToolOutputChars matches maxRecentToolOutputChars", () => {
		const entryCap = 60_000;
		const messages: ConversationMessage[] = [msg({ type: "user", content: "research 12 sources" })];
		const snapshots = new Map<string, string>();

		for (let turn = 1; turn <= 12; turn++) {
			const id = `tool-${turn}`;
			// 15K-char WebFetch output (or 80K oversized output on turn 1)
			const rawContent = turn === 1 ? `source-${turn}:${"x".repeat(80_000)}` : `source-${turn}:${"y".repeat(15_000)}`;
			messages.push(
				msg({
					type: "assistant",
					content: `fetching ${turn}`,
					toolCalls: [{ id, name: "WebFetch", input: { url: `https://example.com/${turn}` } } as any],
				}),
			);
			messages.push(msg({ type: "tool_result", toolCallId: id, toolName: "WebFetch", content: rawContent }));

			trimAgedToolResults(messages, {
				keepRecent: 6,
				maxToolOutputChars: entryCap,
				maxRecentToolOutputChars: entryCap,
			});

			for (const m of messages) {
				if (m.type !== "tool_result") continue;
				const prev = snapshots.get(m.toolCallId);
				if (prev === undefined) {
					snapshots.set(m.toolCallId, m.content);
				} else {
					// Must never be rewritten in-place as it ages past keepRecent=6
					expect(m.content).toBe(prev);
				}
			}
		}
		expect(snapshots.get("tool-1")!.length).toBeLessThanOrEqual(entryCap);
		expect(snapshots.get("tool-2")!.length).toBeGreaterThan(15_000);
	});
});

const budgetCost = (messages: ConversationMessage[]) => estimateTokens(messages)
	+ messages.reduce((n, m) => n + 16 + (m.type === "user" ? (m.images?.length ?? 0) * 4096 : 0), 0);

describe("GEN-006 dependency reference index and exact path boundaries", () => {
	const artifact = "src/a.ts\n" + "R".repeat(10_000);
	const opts = { keepRecent: 1, maxToolOutputChars: 1_000, dependencyMaxToolOutputChars: 4_000 };
	const run = (later: ConversationMessage): string => {
		const messages: ConversationMessage[] = [
			msg({ type: "tool_result", toolCallId: "old", toolName: "Read", content: artifact }),
			later,
			msg({ type: "tool_result", toolCallId: "recent", toolName: "Read", content: big }),
		];
		return trimAgedToolResultsDependencyAware(messages, opts)[0]!.content;
	};

	it("retains exact references with quotes, colon/line, parentheses, whitespace and tool arguments", () => {
		const positives = [
			"open src/a.ts:12",
			'open "src/a.ts"',
			"read (src/a.ts) now",
			"revisit src/a.ts\nthen continue",
			"use 'src/a.ts' for edits",
		];
		for (const content of positives) {
			const retained = run(msg({ type: "assistant", content }));
			expect(retained.length).toBeGreaterThan(1_000);
			expect(retained.length).toBeLessThanOrEqual(4_000);
		}
		const fromArgs = run(msg({
			type: "assistant", content: "using the artifact",
			toolCalls: [{ id: "call", name: "Read", input: { path: "src/a.ts" } } as any],
		}));
		expect(fromArgs.length).toBeGreaterThan(1_000);
	});

	it("rejects suffixes and concatenated/prefixed path substrings", () => {
		const nonReferences = [
			"src/a.ts.bak",
			"foo_src/a.ts",
			"my-src/a.ts",
			"other_src/a.ts",
			"src/a.tsx",
			"src/a.ts.bak and foo_src/a.ts",
		];
		for (const content of nonReferences) {
			const shortened = run(msg({ type: "assistant", content }));
			expect(shortened.length).toBeLessThanOrEqual(1_000);
		}
	});

	it("preserves 96k raw-length forward window and the per-message 24k visible slice", () => {
		const largeLater = (prefix: string) => {
			const messages: ConversationMessage[] = [
				msg({ type: "tool_result", toolCallId: "old", toolName: "Read", content: artifact }),
				msg({ type: "assistant", content: prefix }),
				msg({ type: "assistant", content: "src/a.ts" }),
				msg({ type: "tool_result", toolCallId: "recent", toolName: "Read", content: big }),
			];
			return trimAgedToolResultsDependencyAware(messages, opts)[0]!.content.length;
		};
		expect(largeLater("Z".repeat(96_000))).toBeLessThanOrEqual(1_000);
		expect(largeLater("Z".repeat(95_999))).toBeGreaterThan(1_000);
		expect(largeLater("Z".repeat(30_000) + " src/a.ts")).toBeGreaterThan(1_000);
		const beyondVisible = [
			msg({ type: "tool_result", toolCallId: "old", toolName: "Read", content: artifact }),
			msg({ type: "assistant", content: "Z".repeat(25_000) + " src/a.ts" }),
			msg({ type: "tool_result", toolCallId: "recent", toolName: "Read", content: big }),
		];
		expect(trimAgedToolResultsDependencyAware(beyondVisible, opts)[0]!.content.length).toBeLessThanOrEqual(1_000);
	});

	it("120 messages/60 aged results serialize each later assistant toolCalls at most once, within 50ms", () => {
		let serialized = 0;
		const messages: ConversationMessage[] = [];
		for (let i = 0; i < 60; i++) {
			const path = "src/agent/file-" + String(i) + ".ts";
			messages.push(msg({
				type: "tool_result", toolCallId: "r" + String(i), toolName: "Read",
				content: path + "\n" + "X".repeat(9_000),
			}));
			messages.push(msg({
				type: "assistant", content: "Inspecting another artifact",
				toolCalls: [{ id: "c" + String(i), name: "Read",
					input: { toJSON: () => { serialized++; return { path }; } } } as any],
			}));
		}
		const before = performance.now();
		const out = trimAgedToolResultsDependencyAware(messages, {
			keepRecent: 0, maxToolOutputChars: 1_000, dependencyMaxToolOutputChars: 4_000,
		});
		const elapsed = performance.now() - before;
		expect(out).toBe(messages);
		expect(serialized).toBe(60);
		for (let i = 0; i < 60; i++) {
			const result = out[i * 2]!;
			expect(result.content.length).toBeGreaterThan(1_000);
			expect(result.content.length).toBeLessThanOrEqual(4_000);
		}
		expect(elapsed).toBeLessThan(50);
	});
});

describe("GEN-006 exact tiny truncation ceilings and multi-stage budget", () => {
	it("bounds every tiny tool-output cap including the marker and preserves UTF-16", () => {
		for (const limit of [0, 1, 8, 16, 32, 64, 128]) {
			const content = "😀".repeat(2_000) + "\n" + "text".repeat(1_000);
			const original = [msg({ type: "tool_result", toolCallId: "tc", toolName: "Read", content })];
			const out = trimToolOutputs(original, limit);
			expect(out[0]!.content.length).toBeLessThanOrEqual(limit);
			expect(out[0]!.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
			expect(out[0]!.content).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		}
	});

	it("older tool result crosses 128/64/32 shrinking without ever exceeding 32 chars", () => {
		const messages = [
			msg({ type: "user", content: "s" }),
			msg({ type: "tool_result", toolCallId: "old", toolName: "Read", content: "Z".repeat(20_000) }),
			msg({ type: "assistant", content: "a".repeat(1_100) }),
		];
		const limit = 512;
		const result = fitContextBudget(messages, limit);
		expect(result.changed).toBe(true);
		expect(budgetCost(result.messages)).toBeLessThanOrEqual(limit);
		const shortened = result.messages.find((m) => m.type === "tool_result")!;
		expect(shortened.content.length).toBeLessThanOrEqual(32);
	});

	it("image and thinking reductions preserve exact budget accounting", () => {
		const imageMessages = [
			msg({ type: "user", content: "photo", images: [{ url: "data:image/png;base64,a" }] } as any),
			msg({ type: "assistant", content: "seen" }),
		];
		const noImage = fitContextBudget(imageMessages, 512);
		expect(noImage.changed).toBe(true);
		expect(budgetCost(noImage.messages)).toBeLessThanOrEqual(512);
		expect(noImage.messages.find((m) => m.type === "user")?.images).toBeUndefined();
		const withThinking = [
			msg({ type: "user", content: "review" }),
			msg({ type: "assistant", content: "done", thinking: "internal reasoning ".repeat(3_000) }),
		];
		const noThinking = fitContextBudget(withThinking, 512);
		expect(budgetCost(noThinking.messages)).toBeLessThanOrEqual(512);
		expect(noThinking.messages.some((m) => m.type === "assistant" && m.thinking)).toBe(false);
	});

	it("latest tool-call arguments shrink at generous floors without breaking pairs", () => {
		const withArguments: ConversationMessage[] = [
			msg({ type: "user", content: "run" }),
			msg({ type: "assistant", content: "calling",
				toolCalls: [{ id: "x", name: "Bash", input: { command: "A".repeat(30_000) } } as any] }),
		];
		const after = fitContextBudget(withArguments, 1_500);
		expect(after.changed).toBe(true);
		expect(budgetCost(after.messages)).toBeLessThanOrEqual(1_500);
		const assistant = after.messages.find((m) => m.type === "assistant")!;
		expect(assistant.toolCalls?.[0]?.id).toBe("x");
		expect(String(assistant.toolCalls?.[0]?.input?.command).length).toBeLessThanOrEqual(2_000);
		const paired = [
			msg({ type: "user", content: "inspect" }),
			msg({ type: "assistant", content: "reading",
				toolCalls: [{ id: "y", name: "Read", input: { path: "a.ts" } } as any] }),
			msg({ type: "tool_result", toolCallId: "y", toolName: "Read", content: "Q".repeat(50_000) }),
		];
		const fitted = fitContextBudget(paired, 5_000);
		expect(budgetCost(fitted.messages)).toBeLessThanOrEqual(5_000);
		expect(fitted.messages.some((m) => m.type === "assistant" && m.toolCalls?.[0]?.id === "y")).toBe(true);
		expect(fitted.messages.some((m) => m.type === "tool_result" && m.toolCallId === "y")).toBe(true);
	});
});

describe("working set under pressure", () => {
	for (const kind of ["continue", "log", "image"]) {
		it("retains the correction before " + kind, () => {
			const turns = ["panel yap", "sadece CLI", "devam"];
			if (kind === "continue") turns.push("go");
			const history = turns.flatMap(content => [
				msg({ type: "user", content }),
				msg({ type: "assistant", content: "abc ".repeat(8000) }),
			]);
			const last = msg({ type: "user", content: kind === "log" ? "log ".repeat(4000) : kind === "image" ? "resme bak" : "devam",
				...(kind === "image" ? { images: [{ url: "data:image/png;base64,a" }] } : {}) } as any);
			const result = fitContextBudget([...history, last], 16000).messages;
			expect(result.some(m => m.content === "sadece CLI")).toBe(true);
			expect(result.at(-1)).toEqual(last);
			expect(budgetCost(result)).toBeLessThanOrEqual(16000);
		});
	}
});

it("fails explicitly when an unanswered image cannot fit", () => {
	const photo = msg({ type: "user", content: "inspect", images: [{ url: "data:image/png;base64,a" }] } as any);
	expect(() => fitContextBudget([photo], 512)).toThrow("context budget exceeded");
});

describe("toolCallsJsonLength memoization & mutation safety", () => {
	it("matches JSON.stringify().length for empty, normal, and mutated toolCalls", () => {
		const emptyMsg = msg({ type: "assistant", content: "none", toolCalls: [] });
		expect(toolCallsJsonLength([])).toBe(2);
		expect(messageTokens(emptyMsg)).toBe(Math.ceil((4 + 2) / 2.5));

		const tc = { id: "c1", name: "Write", input: { file_path: "a.ts", content: "hello" } };
		const assistant = msg({ type: "assistant", content: "ok", toolCalls: [tc] });
		if (assistant.type !== "assistant" || !assistant.toolCalls) throw new Error("expected assistant");

		expect(toolCallsJsonLength(assistant.toolCalls)).toBe(JSON.stringify(assistant.toolCalls).length);
		const t1 = messageTokens(assistant);

		// Replace input object reference in place -> cache must invalidate immediately.
		tc.input = { file_path: "a.ts", content: "x".repeat(5_000) };
		expect(toolCallsJsonLength(assistant.toolCalls)).toBe(JSON.stringify(assistant.toolCalls).length);
		expect(messageTokens(assistant)).toBeGreaterThan(t1 + 1_000);

		// Push an additional tool call -> array length change invalidates cache.
		assistant.toolCalls.push({ id: "c2", name: "Read", input: { file_path: "b.ts" } });
		expect(toolCallsJsonLength(assistant.toolCalls)).toBe(JSON.stringify(assistant.toolCalls).length);

		// Mutate id/name/element reference -> invalidates cache.
		assistant.toolCalls[1]!.name = "CustomVeryLongToolNameForInvalidation";
		expect(toolCallsJsonLength(assistant.toolCalls)).toBe(JSON.stringify(assistant.toolCalls).length);
		assistant.toolCalls[1] = { id: "c3", name: "Bash", input: { command: "echo ok" } };
		expect(toolCallsJsonLength(assistant.toolCalls)).toBe(JSON.stringify(assistant.toolCalls).length);

		// In-place mutation inside tc.input (property value, added/deleted key, nested array/object) -> invalidates cache.
		const multi = msg({
			type: "assistant",
			content: "multi",
			toolCalls: [
				{
					id: "m1",
					name: "MultiEdit",
					input: { file_path: "x.ts", edits: [{ old_string: "a", new_string: "b" }] },
				},
			],
		});
		if (multi.type !== "assistant" || !multi.toolCalls) throw new Error("expected assistant");
		expect(toolCallsJsonLength(multi.toolCalls)).toBe(JSON.stringify(multi.toolCalls).length);
		const multiTc = multi.toolCalls[0]!;
		(multiTc.input.edits as Array<{ old_string: string; new_string: string }>)[0]!.new_string = "y".repeat(3_000);
		expect(toolCallsJsonLength(multi.toolCalls)).toBe(JSON.stringify(multi.toolCalls).length);
		(multiTc.input.edits as Array<{ old_string: string; new_string: string }>).push({
			old_string: "c",
			new_string: "z".repeat(1_500),
		});
		expect(toolCallsJsonLength(multi.toolCalls)).toBe(JSON.stringify(multi.toolCalls).length);
		multiTc.input.extra = "added-in-place";
		expect(toolCallsJsonLength(multi.toolCalls)).toBe(JSON.stringify(multi.toolCalls).length);
		delete multiTc.input.extra;
		expect(toolCallsJsonLength(multi.toolCalls)).toBe(JSON.stringify(multi.toolCalls).length);
		multiTc.thoughtSignature = "sig-".repeat(200);
		expect(toolCallsJsonLength(multi.toolCalls)).toBe(JSON.stringify(multi.toolCalls).length);

		// Mutating assistant.content directly affects messageTokens immediately.
		const beforeContent = messageTokens(multi);
		multi.content = "w".repeat(1_000);
		expect(messageTokens(multi)).toBeGreaterThan(beforeContent + 300);
	});

	it("handles custom toJSON objects without stale caching", () => {
		let count = 0;
		const calls = [
			{
				id: "dyn",
				name: "Write",
				input: {
					toJSON() {
						count++;
						return { payload: "x".repeat(count * 100) };
					},
				},
			},
		] as unknown as NonNullable<Extract<ConversationMessage, { type: "assistant" }>["toolCalls"]>;
		const len1 = toolCallsJsonLength(calls);
		const len2 = toolCallsJsonLength(calls);
		expect(len2).toBeGreaterThan(len1);
	});

	it("contextBudgetFits matches fitContextBudget early return across boundary budgets", () => {
		const messages: ConversationMessage[] = [
			msg({ type: "user", content: "start" }),
			msg({
				type: "assistant",
				content: "writing",
				toolCalls: [{ id: "w1", name: "Write", input: { file_path: "f.ts", content: "a".repeat(2_000) } }],
			}),
			msg({ type: "tool_result", toolCallId: "w1", toolName: "Write", content: "ok" }),
		];
		const exactCost = messages.reduce((sum, m) => sum + messageTokens(m) + 16, 0);
		expect(contextBudgetFits(messages, exactCost)).toBe(true);
		expect(fitContextBudget(messages, exactCost).changed).toBe(false);
		expect(contextBudgetFits(messages, exactCost - 1)).toBe(false);
		expect(contextBudgetFits(messages, Number.NaN)).toBe(false);
	});

	it("60 assistant turns with 52KB Write toolCalls complete 20 fitContextBudget passes fast", () => {
		const payload = "x".repeat(52_000);
		const messages: ConversationMessage[] = [msg({ type: "user", content: "start" })];
		for (let i = 0; i < 60; i++) {
			messages.push(
				msg({
					type: "assistant",
					content: `turn ${i}`,
					toolCalls: [{ id: `w-${i}`, name: "Write", input: { file_path: `f${i}.ts`, content: payload } }],
				}),
			);
			messages.push(msg({ type: "tool_result", toolCallId: `w-${i}`, toolName: "Write", content: "ok" }));
		}
		const t0 = performance.now();
		for (let i = 0; i < 20; i++) {
			const res = fitContextBudget(messages, 2_000_000);
			expect(res.changed).toBe(false);
		}
		const elapsed = performance.now() - t0;
		expect(elapsed).toBeLessThan(50);
	});
});
