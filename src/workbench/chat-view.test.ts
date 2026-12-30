import { describe, expect, test } from "bun:test";
import { chatLines, type ChatViewState } from "./chat-view.ts";
import type { WorkbenchChatMessage } from "./snapshot.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function state(messages: WorkbenchChatMessage[], over: Partial<ChatViewState> = {}): ChatViewState {
	return { title: "workbench", messages, width: 70, height: 20, ...over };
}

function sample(): WorkbenchChatMessage[] {
	return [
		{ role: "user", text: "fix the login bug" },
		{ role: "assistant", text: "Looking at the auth handler now." },
		{ role: "tool", text: "→ Read" },
		{ role: "tool", text: "✓ Bash: tests pass" },
	];
}

describe("chatLines", () => {
	test("shows the session title and both roles", () => {
		const out = chatLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("chat");
		expect(out).toContain("workbench");
		expect(out).toContain("you");
		expect(out).toContain("fix the login bug");
		expect(out).toContain("svelka");
		expect(out).toContain("Looking at the auth handler");
	});

	test("folds tool lines compactly", () => {
		const out = chatLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("→ Read");
		expect(out).toContain("✓ Bash: tests pass");
	});

	test("empty conversation prompts to write", () => {
		const out = chatLines(state([])).map(strip).join("\n");
		expect(out).toContain("no messages yet");
	});

	test("busy shows a running indicator", () => {
		const out = chatLines(state(sample(), { busy: true })).map(strip).join("\n");
		expect(out).toContain("running");
	});

	test("input prompt takes over the bottom line", () => {
		const out = chatLines(state(sample(), { inputPrompt: "add a test" })).map(strip).join("\n");
		expect(out).toContain("add a test");
		expect(out).toContain("enter send");
	});

	test("long messages wrap within width", () => {
		const long = { role: "assistant" as const, text: "word ".repeat(60).trim() };
		const out = chatLines(state([long], { width: 50 }));
		for (const line of out) expect(ansiVisibleWidth(line)).toBeLessThanOrEqual(50);
	});

	test("large histories render only the newest visible tail accurately", () => {
		const msgs: WorkbenchChatMessage[] = Array.from({ length: 2000 }, (_, i) => ({
			role: i % 2 === 0 ? "user" : "assistant",
			text: `message_${i}`,
		}));
		const out = chatLines(state(msgs, { height: 16 })).map(strip).join("\n");
		expect(out).toContain("message_1999");
		expect(out).not.toContain("message_0\n");
	});
});
