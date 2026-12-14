import { describe, expect, test } from "bun:test";
import { userRequestText } from "./user-request.ts";

describe("userRequestText", () => {
	test("returns raw prompt when no harness blocks are appended", () => {
		expect(userRequestText("hello world")).toBe("hello world");
		expect(userRequestText("previous session closed unexpectedly")).toBe("previous session closed unexpectedly");
	});

	test("strips [standing user preferences] and trailing harness context", () => {
		const raw =
			"previous session closed unexpectedly, check which runner handled it\n\n" +
			"[standing user preferences, follow in this reply: do not ask what to do after a greeting; continue autonomously]\n\n" +
			"[dynamic task context]\n" +
			"# Current date\n" +
			"Today is Thursday, November 5, 2026\n" +
			"# Procedural Memory\n" +
			"Project rule...";

		expect(userRequestText(raw)).toBe("previous session closed unexpectedly, check which runner handled it");
	});

	test("strips single-newline [standing user preferences] without leading blank line", () => {
		const raw = "question\n[standing user preferences, follow in this reply: xyz]";
		expect(userRequestText(raw)).toBe("question");
	});

	test("strips [dynamic task context] directly", () => {
		const raw = "hello\n[dynamic task context]\n# Current date";
		expect(userRequestText(raw)).toBe("hello");
	});

	test("strips [turn boundary] blocks", () => {
		const raw = "hey\n\n[turn boundary]\nConversational turn";
		expect(userRequestText(raw)).toBe("hey");
	});
});
