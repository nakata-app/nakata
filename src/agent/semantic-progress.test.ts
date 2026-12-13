import { describe, expect, test } from "bun:test";
import { observeProgress, updateSemanticStall } from "./semantic-progress.ts";
import type { ToolCall } from "../types/core.ts";
import type { ToolResult } from "./tool-execution.ts";

const call = (name: string, input: unknown): ToolCall => ({ id: `call-${Math.random()}`, name, input }) as ToolCall;
const result = (content: string, isError = false): ToolResult => ({ content, isError });

describe("semantic progress", () => {
	test("ignores volatile ids and numbers when comparing intent", () => {
		const a = observeProgress(1, [{ id: "call-111", name: "Read", input: { path: "/tmp/file", line: 1000 } } as ToolCall], [result("same")]);
		const b = observeProgress(2, [{ id: "call-222", name: "Read", input: { path: "/tmp/file", line: 1000 } } as ToolCall], [result("same")]);
		expect(a.intentDigest).toBe(b.intentDigest);
	});

	test("new evidence breaks a semantic stall", () => {
		const a = observeProgress(1, [call("Read", { path: "/tmp/file" })], [result("old")]);
		const b = observeProgress(2, [call("Read", { path: "/tmp/file" })], [result("old")]);
		const c = observeProgress(3, [call("Read", { path: "/tmp/file" })], [result("new")]);
		expect(updateSemanticStall([a], b, 2).stalled).toBe(true);
		expect(updateSemanticStall([a, b], c, 2).stalled).toBe(false);
	});

	test("failed output does not count as productive evidence", () => {
		const state = observeProgress(1, [call("Test", { command: "bun test" })], [result("permission denied", true)]);
		expect(state.productive).toBe(false);
	});
});
