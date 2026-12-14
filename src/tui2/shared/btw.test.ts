import { describe, expect, test } from "bun:test";
import type { ConversationMessage } from "../../types/core.ts";
import {
	buildBtwContext,
	buildBtwPrompt,
	pickBtwFallbackAnswer,
} from "./btw.ts";
import type { DisplayMessage } from "./types.ts";

describe("pickBtwFallbackAnswer (side-question no-response fix)", () => {
	test("recovers the answer from the final assistant message when streaming text was empty", () => {
		// The engine surfaced the reply only as the consolidated final assistant
		// message (no streaming `text` deltas) — the case that left /btw stuck.
		const messages: ConversationMessage[] = [
			{ type: "user", content: "what is 2+2?" },
			{ type: "assistant", content: "The answer is 4." },
		];
		expect(pickBtwFallbackAnswer(messages)).toBe("The answer is 4.");
	});

	test("returns the LAST non-empty assistant message", () => {
		const messages: ConversationMessage[] = [
			{ type: "user", content: "q1" },
			{ type: "assistant", content: "first" },
			{ type: "user", content: "q2" },
			{ type: "assistant", content: "final answer" },
		];
		expect(pickBtwFallbackAnswer(messages)).toBe("final answer");
	});

	test("skips empty/whitespace assistant messages (thinking-only turn)", () => {
		const messages: ConversationMessage[] = [
			{ type: "user", content: "q" },
			{ type: "assistant", content: "   " },
		];
		// Genuinely no textual answer → empty, so the caller shows an actionable error.
		expect(pickBtwFallbackAnswer(messages)).toBe("");
	});

	test("returns empty for undefined / no assistant messages", () => {
		expect(pickBtwFallbackAnswer(undefined)).toBe("");
		expect(pickBtwFallbackAnswer([{ type: "user", content: "q" }])).toBe("");
	});
});

describe("buildBtwPrompt", () => {
	test("wraps the question with the side-question system reminder and no-tools constraint", () => {
		const p = buildBtwPrompt("how does the reducer work?");
		expect(p).toContain("side question");
		expect(p).toContain("NO tools available");
		expect(p).toContain("how does the reducer work?");
	});
});

describe("buildBtwContext", () => {
	const msg = (kind: DisplayMessage["kind"], text: string): DisplayMessage =>
		({ kind, text }) as DisplayMessage;

	test("maps user/assistant display messages to conversation messages", () => {
		const ctx = buildBtwContext(
			[msg("user", "hi"), msg("assistant", "hello")],
			false,
		);
		expect(ctx).toEqual([
			{ type: "user", content: "hi" },
			{ type: "assistant", content: "hello" },
		]);
	});

	test("omits a currently-streaming assistant tail while busy", () => {
		const ctx = buildBtwContext(
			[msg("user", "hi"), msg("assistant", "streaming…")],
			true,
		);
		expect(ctx).toEqual([{ type: "user", content: "hi" }]);
	});
});
