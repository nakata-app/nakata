import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationMessage } from "../../types/core.ts";
import { appendMessage, createSession } from "../../session/jsonl-store.ts";
import { ctxCommand, estimateTokensByCategory } from "./ctx.ts";
import { messageTokens } from "../../agent/compaction.ts";

let home = "";

const realRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const realNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "svelka-ctx-cmd-"));
	process.env.SVELKA_RUNTIME_HOME = home;
	process.env.NAKATA_RUNTIME_HOME = home;
});
afterEach(() => {
	if (realRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = realRuntimeHome;
	if (realNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = realNakataRuntimeHome;
	rmSync(home, { recursive: true, force: true });
});

function sessionMessages(): ConversationMessage[] {
	return [
		{ type: "system", content: "You are a coding agent." },
		{ type: "user", content: "Fix the flaky test please." },
		{
			type: "assistant",
			content: "Let me look at the failing test.",
			thinking: "Check the assertions first.",
		},
		{
			type: "tool_result",
			toolCallId: "c1",
			toolName: "read_file",
			content: "exports function foo() { return 1; }",
		},
		{
			type: "assistant",
			content: "Done, the test is fixed.",
			toolCalls: [{ id: "c2", name: "edit_file", input: { path: "a.ts" } }],
		},
	];
}

describe("estimateTokensByCategory", () => {
	test("splits messages into system/conversation/tools buckets", () => {
		const messages = sessionMessages();
		const byCat = estimateTokensByCategory(messages);
		expect(byCat.system).toBeGreaterThan(0);
		expect(byCat.conversation).toBeGreaterThan(0);
		expect(byCat.tools).toBeGreaterThan(0);
		// Sum of buckets equals the plain estimate.
		expect(byCat.total).toBe(
			messages.reduce((sum, m) => sum + messageTokens(m), 0),
		);
	});

	test("conversation bucket includes assistant thinking + toolCalls", () => {
		const messages = sessionMessages();
		const byCat = estimateTokensByCategory(messages);
		const assistantOnly = messages.filter((m) => m.type === "assistant");
		const assistantTokens = assistantOnly.reduce(
			(sum, m) => sum + messageTokens(m),
			0,
		);
		expect(byCat.conversation).toBeGreaterThan(assistantTokens - 1);
	});

	test("empty session yields zeroed buckets", () => {
		const byCat = estimateTokensByCategory([]);
		expect(byCat).toEqual({ system: 0, conversation: 0, tools: 0, total: 0 });
	});
});	describe("ctxCommand --json", () => {
	test("returns a machine-readable category breakdown", async () => {
		const session = createSession(home, home);
		for (const m of sessionMessages()) {
			appendMessage(session, m as never);
		}
		const out = await ctxCommand.execute(
			{ args: ["--json"], raw: "/ctx --json" } as never,
			{ sessionId: session.id, cwd: home } as never,
		);
		const parsed = JSON.parse(out.content) as {
			total: number;
			threshold: number;
			pct: number;
			source: string;
			categories: { system: number; conversation: number; tools: number; total: number };
		};
		expect(parsed.threshold).toBe(110_000);
		expect(parsed.pct).toBeGreaterThanOrEqual(0);
		expect(parsed.categories.system).toBeGreaterThan(0);
		expect(parsed.categories.conversation).toBeGreaterThan(0);
		expect(parsed.categories.tools).toBeGreaterThan(0);
		expect(parsed.categories.total).toBe(parsed.total);
	});
});
