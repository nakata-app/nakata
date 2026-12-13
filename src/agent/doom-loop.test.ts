import { describe, expect, test } from "bun:test";
import type { ToolCall } from "../types/core.ts";
import { turnToolSignature } from "./doom-loop.ts";

const call = (id: string, name: string, input: Record<string, unknown>): ToolCall => ({ id, name, input });

describe("turnToolSignature", () => {
	test("is order-independent and ignores call ids", () => {
		const a = turnToolSignature([call("1", "Read", { path: "a" }), call("2", "Grep", { q: "x" })]);
		const b = turnToolSignature([call("9", "Grep", { q: "x" }), call("8", "Read", { path: "a" })]);
		expect(a.turnSignature).toBe(b.turnSignature);
		expect(a.turnSignature).toBe('Grep:{"q":"x"}|Read:{"path":"a"}');
	});

	test("different arguments give different signatures", () => {
		expect(turnToolSignature([call("1", "Read", { path: "a" })]).turnSignature).not.toBe(
			turnToolSignature([call("1", "Read", { path: "b" })]).turnSignature,
		);
	});

	test("no-op Bash calls are excluded, and a pure no-op turn collapses to one constant", () => {
		const mixed = turnToolSignature([call("1", "Bash", { command: "true" }), call("2", "Read", { path: "a" })]);
		expect(mixed.allNoop).toBe(false);
		expect(mixed.effectiveCalls.map((c) => c.id)).toEqual(["2"]);
		expect(mixed.turnSignature).toBe('Read:{"path":"a"}');
		const noop = turnToolSignature([call("1", "Bash", { command: ":" }), call("2", "Bash", { command: "echo" })]);
		expect(noop).toEqual({ effectiveCalls: [], allNoop: true, turnSignature: "__noop__" });
	});

	test("an unserializable input falls back to a key-based token instead of throwing", () => {
		const input: Record<string, unknown> = { b: 1, a: 2 };
		input.self = input;
		expect(turnToolSignature([call("1", "Edit", input)]).turnSignature).toBe("Edit:[unserializable:a,b,self]");
	});

	test("a missing input signs as an empty object", () => {
		expect(turnToolSignature([{ id: "1", name: "Ls" } as unknown as ToolCall]).turnSignature).toBe("Ls:{}");
	});
});
