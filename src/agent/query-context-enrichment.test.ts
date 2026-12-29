import { describe, expect, test } from "bun:test";
import type { ConversationMessage } from "../types/core.ts";
import {
	appendUniqueDynamicTail,
	filterCorrectionSectionForTurn,
	findLastUserMessage,
	hasMeaningfulCorrectionRules,
	isAutonomousActionDirective,
} from "./query-context-enrichment.ts";

describe("query-context-enrichment", () => {
	test("appendUniqueDynamicTail deduplicates against prior turns without mutating history", () => {
		const prior: ConversationMessage[] = [
			{ type: "user", content: "Earlier prompt\n\nDate: 2026-12-05" },
			{ type: "assistant", content: "Sure" },
			{ type: "user", content: "Current prompt" },
		];
		const snapshotBefore = prior.map((m) => ({ ...m }));

		const out = appendUniqueDynamicTail(
			prior,
			["Date: 2026-12-05", "New Memory A", "  ", "New Memory A", "New Memory B"],
			"Reply briefly.",
		);

		// Original array & objects untouched (append-only cache safety).
		expect(prior).toEqual(snapshotBefore);
		expect(out).not.toBe(prior);
		expect(out[0]).toBe(prior[0]);
		const tail = out[2];
		expect(tail?.type === "user" && tail.content).toContain("[dynamic task context]");
		expect(tail?.type === "user" && tail.content).not.toContain("Date: 2026-12-05");
		expect(tail?.type === "user" && tail.content).toContain("New Memory A\n\nNew Memory B");
		expect(tail?.type === "user" && tail.content).toContain("[turn boundary]\nReply briefly.");

		// Idempotent when markers are already present.
		const again = appendUniqueDynamicTail(out, ["New Memory C"], "Other boundary.");
		expect(again).toBe(out);
	});

	test("appendUniqueDynamicTail never modifies historical user messages on non-user continuations", () => {
		const msgs: ConversationMessage[] = [
			{ type: "user", content: "Start" },
			{ type: "assistant", content: "Working" },
		];
		expect(appendUniqueDynamicTail(msgs, ["Extra"], "Boundary")).toBe(msgs);
	});

	test("filterCorrectionSectionForTurn strips autonomous directives on non-task turns and caps learned lines at 3", () => {
		const section = [
			"# Learned",
			"- [learned] Use Turkish concise replies",
			"- [learned] Otonom devam et durma",
			"- [learned] Always include markdown tables",
			"- [learned] Keep going on backlog autonomously",
			"- [learned] Link files with file://",
			"- [learned] Fourth preference beyond cap",
		].join("\n");

		expect(isAutonomousActionDirective("Otonom devam et")).toBe(true);
		expect(isAutonomousActionDirective("Always use tabs")).toBe(false);

		const nonTask = filterCorrectionSectionForTurn(section, true);
		expect(nonTask.safeSection).not.toContain("Otonom");
		expect(nonTask.safeSection).not.toContain("backlog");
		expect(nonTask.learnedLines).toEqual([
			"Use Turkish concise replies",
			"Always include markdown tables",
			"Link files with file://",
		]);

		const task = filterCorrectionSectionForTurn(section, false);
		expect(task.safeSection).toContain("Otonom");
		expect(task.learnedLines.length).toBe(3);
	});

	test("findLastUserMessage picks the latest user entry or returns undefined", () => {
		expect(findLastUserMessage([{ type: "assistant", content: "hi" }])).toBeUndefined();
		const last = findLastUserMessage([
			{ type: "user", content: "first" },
			{ type: "assistant", content: "mid" },
			{ type: "user", content: "second" },
			{ type: "system", content: "note" },
		]);
		expect(last?.type === "user" ? last.content : null).toBe("second");
	});

	test("hasMeaningfulCorrectionRules skips empty (none) boilerplate and keeps real preferences", () => {
		const empty = [
			"Learned user preferences:",
			"[explicit]",
			"- The current user request overrides conflicting learned preferences.",
			"[repo]",
			"- (none)",
			"[project]",
			"- (none)",
			"[personal]",
			"- (none)",
			"[global]",
			"- (none)",
			"[orchestration]",
			"- (none)",
		].join("\n");
		expect(hasMeaningfulCorrectionRules(empty)).toBe(false);
		expect(hasMeaningfulCorrectionRules(`${empty}\n- [learned] Keep answers brief`)).toBe(true);
		expect(hasMeaningfulCorrectionRules(empty.replace("[repo]\n- (none)", "[repo]\n- Always run bun test"))).toBe(true);
	});
});
