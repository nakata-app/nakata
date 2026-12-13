import { describe, expect, test } from "bun:test";
import type { CompletionRequest } from "../types/core.ts";
import { sanitizeToolPairing } from "./message-sanitize.ts";

function malformed(messages: unknown[]): CompletionRequest["messages"] {
	return messages as CompletionRequest["messages"];
}

describe("message sanitizer runtime hardening", () => {
	test("malformed assistant toolCalls cannot wedge replay", () => {
		const result = sanitizeToolPairing(malformed([
			{ type: "assistant", content: "keep this answer", toolCalls: "not-an-array", timestamp: "t1" },
			{ type: "user", content: "next turn", timestamp: "t2" },
		]));

		expect(result).toHaveLength(2);
		expect(result[0]?.type).toBe("assistant");
		if (result[0]?.type === "assistant") {
			expect(result[0].content).toBe("keep this answer");
			expect(result[0].toolCalls).toBeUndefined();
		}
	});

	test("filters malformed tool calls while preserving a valid answered pair", () => {
		const result = sanitizeToolPairing(malformed([
			{
				type: "assistant",
				content: "running tool",
				toolCalls: [
					null,
					{ id: 7, name: "shell", input: {} },
					{ id: "ok", name: "shell", input: { command: "echo ok" } },
				],
				timestamp: "t1",
			},
			{ type: "tool_result", toolCallId: "ok", toolName: "shell", content: "ok", timestamp: "t2" },
		]));

		expect(result).toHaveLength(2);
		expect(result[0]?.type).toBe("assistant");
		if (result[0]?.type === "assistant") {
			expect(result[0].toolCalls?.map((call) => call.id)).toEqual(["ok"]);
		}
		expect(result[1]?.type).toBe("tool_result");
	});

	test("deduplicates repeated tool-call ids before pairing", () => {
		const result = sanitizeToolPairing(malformed([
			{
				type: "assistant",
				content: "running duplicate calls",
				toolCalls: [
					{ id: "dup", name: "shell", input: { command: "echo first" } },
					{ id: "dup", name: "shell", input: { command: "echo second" } },
				],
				timestamp: "t1",
			},
			{ type: "tool_result", toolCallId: "dup", toolName: "shell", content: "first", timestamp: "t2" },
		]));

		expect(result).toHaveLength(2);
		expect(result[0]?.type).toBe("assistant");
		if (result[0]?.type === "assistant") {
			expect(result[0].toolCalls).toHaveLength(1);
			expect(result[0].toolCalls?.[0]?.id).toBe("dup");
			expect(result[0].toolCalls?.[0]?.input).toEqual({ command: "echo first" });
		}
		expect(result[1]?.type).toBe("tool_result");
	});

	test("drops unknown message kinds and malformed tool results", () => {
		const result = sanitizeToolPairing(malformed([
			{ type: "unknown", content: "must not reach provider", timestamp: "t0" },
			{ type: "tool_result", toolCallId: 42, toolName: "shell", content: "bad", timestamp: "t1" },
			{ type: "user", content: "valid", images: "broken", timestamp: "t2" },
		]));

		expect(result).toHaveLength(1);
		expect(result[0]?.type).toBe("user");
		if (result[0]?.type === "user") expect(result[0].images).toBeUndefined();
	});
});
